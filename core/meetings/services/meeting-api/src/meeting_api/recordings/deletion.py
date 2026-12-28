"""Owner-scoped recording-object deletion primitives.

Object storage is erased before JSONB metadata is removed.  That ordering is deliberate: if an
S3/MinIO delete fails, the persisted paths remain addressable and the same request can be retried.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from .ports import RecordingRepo, Storage
from .ledger import materialize_manifest


class MeetingNotTerminal(Exception):
    """The recording exists, but its meeting lifecycle may still produce more artifacts."""


class RecordingRemoved(Exception):
    """The meeting's recordings are no longer writable."""


def whole_deletion(mark) -> bool:
    return (isinstance(mark, dict) and bool(mark)
            and mark.get("state", "completed") in ("pending", "completed")
            and (mark.get("intent") == "meeting" or "legacy_recording" not in mark))


def meeting_artifacts_removed(data: dict) -> bool:
    return whole_deletion(data.get("artifact_deletion"))


def whole_deletion_mark(state: str, prior: dict, *, cleanup_version: Optional[int] = None) -> dict:
    mark = _artifact_deletion(state, prior, cleanup_version=cleanup_version)
    mark["intent"] = "meeting"
    if state == "pending" and prior.get("object_keys"):
        mark["object_keys"] = prior["object_keys"]
    return mark


def recording_snapshot_covers(data: dict, plan: dict) -> bool:
    # A recording deletion can mark or remove its own entry during the meeting's cleanup.
    planned = {r.get("id"): r for r in plan.get("recordings") or []}
    return all(
        (prior := planned.get(r.get("id"))) is not None
        and (r == prior or r == {**prior, "deletion_pending": True})
        for r in data.get("recordings") or []
    )


async def delete_object_keys(storage: Storage, keys: list[str]) -> list[str]:
    for key in keys:
        await storage.delete(key)
    return keys


async def discard_late_object(repo: RecordingRepo, storage: Storage, meeting_id: int, key: str) -> None:
    try:
        await storage.delete(key)
    except Exception:
        async def retain(data: dict):
            prior = data.get("artifact_deletion") or {}
            pending = whole_deletion_mark("pending", prior, cleanup_version=int(prior.get("cleanup_version") or 0) + 1)
            pending["object_keys"] = sorted({*pending.get("object_keys", ()), key})
            return {**data, "artifact_deletion": pending}, None

        await repo.mutate_meeting_data(meeting_id, retain)


def _artifact_deletion(state: str, prior: Optional[dict] = None, *, cleanup_version: Optional[int] = None) -> dict:
    """The shared tombstone/fence shape used by every completed-artifact delete path."""
    value = {
        "state": state,
        "scope": "primary_transcript_and_recording_storage",
        "backup_residuals": "expire_under_deployment_retention_policy",
    }
    now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    if state == "pending":
        value["requested_at"] = (prior or {}).get("requested_at") or now
    else:
        value["completed_at"] = now
    value["cleanup_version"] = cleanup_version if cleanup_version is not None else int((prior or {}).get("cleanup_version") or 0)
    return value


def _recording_prefix(recording: dict) -> Optional[str]:
    """Return the canonical key prefix for every chunk/master belonging to ``recording``."""
    user_id = recording.get("user_id")
    recording_id = recording.get("id")
    session_uid = recording.get("session_uid")
    if user_id is None or recording_id is None or not session_uid:
        return None
    return f"recordings/{user_id}/{recording_id}/{session_uid}/"


def _owner_prefix(recording: dict) -> Optional[str]:
    """The owner's whole object namespace — the boundary a deletion may never reach past."""
    user_id = recording.get("user_id")
    return f"recordings/{user_id}/" if user_id is not None else None


async def recording_object_keys(storage: Storage, recording: dict) -> list[str]:
    """Discover every current object plus any explicitly persisted legacy/master path."""
    keys: set[str] = set()
    prefix = _recording_prefix(recording)
    if prefix:
        keys.update(await storage.list(prefix))
    owner_prefix = _owner_prefix(recording)
    for media_file in recording.get("media_files") or []:
        path = media_file.get("storage_path") if isinstance(media_file, dict) else None
        # A persisted path is data, not authority. Every writer derives it from
        # ``chunk_storage_key(user_id=owner, ...)``, so it already lies inside the owner's namespace
        # and this rejects nothing today. It is what keeps the blast radius owner-bounded if a
        # ``storage_path`` ever becomes writable from a request, or a backend normalises ``..``:
        # the worst such a path could then do is name another object of the SAME owner.
        if path and owner_prefix and path.startswith(owner_prefix):
            keys.add(path)
    return sorted(keys)


async def delete_recording_objects(storage: Storage, recording: dict) -> list[str]:
    """Delete all discoverable objects idempotently and return the keys attempted."""
    keys = await recording_object_keys(storage, recording)
    for key in keys:
        await storage.delete(key)
    return keys


async def delete_attributed_objects(storage: Storage, manifest: Optional[dict], *, user_id: int, meeting_id: int) -> list[str]:
    """Delete only the attributed keys the owner-scoped durable ledger names."""
    prefix = f"attributed-audio/{user_id}/{meeting_id}/"
    keys = sorted({row.get("storage_path") for row in (manifest or {}).get("ranges", [])
                   if isinstance(row, dict) and isinstance(row.get("storage_path"), str)
                   and row["storage_path"].startswith(prefix)})
    for key in keys:
        await storage.delete(key)
    return keys


async def delete_owned_recording(
    repo: RecordingRepo, storage: Storage, *, user_id: int, recording_id: int
) -> Optional[dict]:
    """Delete one caller-owned recording; unknown and unowned ids are indistinguishable.

    Storage deletion completes before the atomic JSONB mutation.  A storage exception therefore
    leaves the recording metadata intact for a safe retry.
    """
    recording = await repo.prepare_recording_deletion(user_id, recording_id)
    if recording is None:
        return None
    if recording.get("error") == "conflict":
        raise MeetingNotTerminal

    meeting_id = int(recording["meeting_id"])
    # This legacy endpoint deletes the same meeting artifacts as the newer completed-artifact
    # path. Publish the durable write fence before touching storage so an old bot token cannot
    # reserve, upload, or recreate attributed PCM while this delete is in flight.
    async def _prepare_artifact(data: dict):
        next_data = dict(data)
        prior = next_data.get("artifact_deletion")
        if whole_deletion(prior):
            return data, {"manifest": None}
        version = int((prior or {}).get("cleanup_version") or 0) + 1
        next_data["artifact_deletion"] = _artifact_deletion(
            "pending", prior if isinstance(prior, dict) else None, cleanup_version=version,
        )
        # The legacy route is addressed by recording id.  Keep that retry handle inside the
        # tombstone until its snapshot is known complete, so a late rejected PUT can restore the
        # cleanup owner even after the first pass removed the public recording row.
        next_data["artifact_deletion"]["legacy_recording"] = dict(recording)
        return next_data, {
            # Materialize the ledger view: the snapshot must be a plain manifest dict — it leaves
            # this transaction's scope and is compared byte-for-byte by the completer.
            "manifest": await materialize_manifest(next_data.get("attributed_audio_manifest")),
            "cleanup_version": version,
        }

    cleanup_plan = await repo.mutate_meeting_data(meeting_id, _prepare_artifact)
    manifest = cleanup_plan["manifest"]
    deleted_keys = await delete_recording_objects(storage, recording)
    # Attributed PCM belongs to the same completed meeting artifact. Delete objects first so a
    # storage fault leaves its manifest available for retry rather than lying about cleanup.
    attributed_keys = await delete_attributed_objects(storage, manifest, user_id=user_id, meeting_id=meeting_id)

    # Complete only after every primary object was removed, and atomically remove the durable
    # cleanup ledger with the recording metadata. A failed delete leaves pending + storage paths
    # intact for the same endpoint to retry.
    async def _complete_artifact(data: dict):
        next_data = dict(data)
        deletion = next_data.get("artifact_deletion") or {}
        if whole_deletion(deletion):
            if "recordings" in next_data:
                next_data["recordings"] = [r for r in next_data["recordings"] if r.get("id") != recording_id]
            return next_data, True
        # Storage was deleted from the plan above.  If a rejected late PUT restored a deterministic
        # key after that snapshot, retain both its ledger and this pending tombstone for retry.
        # Otherwise an object can outlive every durable cleanup owner.
        current_manifest = await materialize_manifest(next_data.get("attributed_audio_manifest"))
        if (deletion.get("state") != "pending"
                or deletion.get("cleanup_version") != cleanup_plan["cleanup_version"]
                or current_manifest != cleanup_plan["manifest"]):
            return next_data, False
        next_data["recordings"] = [r for r in next_data.get("recordings", []) if r.get("id") != recording_id]
        next_data.pop("attributed_audio_manifest", None)
        completed_deletion = _artifact_deletion(
            "completed", deletion, cleanup_version=cleanup_plan["cleanup_version"],
        )
        completed_deletion["legacy_recording"] = dict(recording)
        next_data["artifact_deletion"] = completed_deletion
        return next_data, True

    completed = await repo.mutate_meeting_data(meeting_id, _complete_artifact)
    if not completed:
        raise RuntimeError("recording artifact cleanup changed after its storage snapshot; retry required")
    return {
        "status": "deleted",
        "recording_id": recording_id,
        "meeting_id": meeting_id,
        "objects_deleted": len(deleted_keys) + len(attributed_keys),
        "scope": "primary_object_storage",
    }
