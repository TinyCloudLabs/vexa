"""Recording upload and deletion ordering through the HTTP routes and real Postgres."""
from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager

import pytest
from httpx import ASGITransport, AsyncClient

from meeting_api import create_app
from meeting_api.collector.adapters import SqlAlchemyTranscriptStore
from meeting_api.recordings.adapters import SqlAlchemyRecordingRepo
from meeting_api.recordings.fakes import InMemoryStorage
from test_attributed_ledger_pg import MEETING_ID, SECRET, SESSION_UID, USER, _meeting_data, _seed_meeting, pg, pytestmark
from test_recordings import _counting_wav

OWNER = {"x-user-id": str(USER)}
DELETE = f"/meetings/{MEETING_ID}"
OTHER = f"signal/{USER}/{MEETING_ID + 1}/other/captured-signal.jsonl"


@asynccontextmanager
async def _api(sf, storage):
    store = SqlAlchemyTranscriptStore(sf)
    app = create_app(transcript_store=store, recording_repo=SqlAlchemyRecordingRepo(sf), storage=storage)
    async with AsyncClient(transport=ASGITransport(app=app, raise_app_exceptions=False),
                           base_url="http://meeting.test") as client:
        yield client, store


async def _upload(client, kind="chunk", *, seq=0, final=False, session_uid=SESSION_UID):
    meta = {"session_uid": session_uid, "chunk_seq": seq, "is_final": final}
    data = _counting_wav(seq)
    if kind == "tape":
        meta.update(media_type="signal", media_format="jsonl", part="captured-signal")
        data = b'{"fixture":true}\n'
    return await client.post("/internal/recordings/upload", data={"metadata": json.dumps(meta)},
                             files={"file": ("fixture", data)}, headers={"Authorization": f"Bearer {SECRET}"})


@pytest.fixture(autouse=True)
def _internal_auth(monkeypatch):
    monkeypatch.setenv("INTERNAL_API_SECRET", SECRET)


@pytest.mark.parametrize("kind", ["chunk", "tape"])
@pytest.mark.parametrize("state", ["pending", "completed"])
async def test_removed_recording_ignores_upload_without_put(pg, kind, state):
    _, sf = pg
    await _seed_meeting(sf, status="completed")
    storage = InMemoryStorage()
    async with _api(sf, storage) as (client, store):
        if state == "pending":
            await store.prepare_completed_artifact_deletion(USER, MEETING_ID)
        else:
            assert (await client.delete(DELETE, headers=OWNER)).status_code == 204
        response = await _upload(client, kind)
    assert (response.status_code, response.content) == (204, b"")
    assert storage.blobs == {} and storage.deleted == []
    assert not (await _meeting_data(sf)).get("recordings")


class OrderedStorage(InMemoryStorage):
    """Change deletion order at the PUT boundary, without sleeps or a mock repository."""

    at_put = None
    write_first = False
    fail_remove = False
    lose_ack = False
    late_key = None

    async def upload(self, key, data, *, content_type):
        if self.at_put is None:
            return await super().upload(key, data, content_type=content_type)
        at_put, self.at_put = self.at_put, None
        self.late_key = key
        if self.write_first:
            await super().upload(key, data, content_type=content_type)
        await at_put()
        if not self.write_first:
            await super().upload(key, data, content_type=content_type)
        if self.lose_ack:
            raise OSError("fixture PUT acknowledgement lost")

    async def delete(self, key):
        if self.fail_remove and key == self.late_key:
            raise OSError("fixture object deletion failed")
        await super().delete(key)


@pytest.mark.parametrize("kind", ["chunk", "tape", "master", "raw"])
@pytest.mark.parametrize("write_first", [False, True])
async def test_delete_while_object_is_being_written_removes_only_that_object(pg, kind, write_first):
    _, sf = pg
    await _seed_meeting(sf, status="completed")
    storage = OrderedStorage()
    storage.blobs[OTHER] = b"other meeting"
    async with _api(sf, storage) as (client, _):
        if kind in ("master", "raw"):
            receipt = (await _upload(client)).json()
            path = f"/recordings/{receipt['recording_id']}"
            path += "/master" if kind == "master" else f"/media/{receipt['media_file_id']}/raw"

        async def delete_during_put():
            assert (await client.delete(DELETE, headers=OWNER)).status_code == 204
            storage.deleted.clear()

        storage.at_put = delete_during_put
        storage.write_first = write_first
        if kind in ("master", "raw"):
            response = await client.get(path, headers=OWNER)
            assert response.status_code == 404
        else:
            response = await _upload(client, kind)
            assert (response.status_code, response.content) == (204, b"")
    assert not (await _meeting_data(sf)).get("recordings")
    assert storage.blobs == {OTHER: b"other meeting"}
    assert storage.deleted == [storage.late_key]


@pytest.mark.parametrize("kind", ["chunk", "tape", "master"])
async def test_failed_compensation_renews_pending_delete_snapshot(pg, kind):
    _, sf = pg
    await _seed_meeting(sf, status="completed")
    storage = OrderedStorage()
    async with _api(sf, storage) as (client, store):
        if kind == "master":
            receipt = (await _upload(client)).json()
        plan = None

        async def prepare_during_put():
            nonlocal plan
            plan = await store.prepare_completed_artifact_deletion(USER, MEETING_ID)

        storage.at_put = prepare_during_put
        storage.fail_remove = True
        if kind == "master":
            response = await client.get(f"/recordings/{receipt['recording_id']}/master", headers=OWNER)
            assert response.status_code == 404
        else:
            assert (await _upload(client, kind)).status_code == 204
        before_retry = await _meeting_data(sf)
        assert (before_retry.get("recordings") or []) == plan["recordings"]
        assert await store.finalize_completed_artifact_deletion(USER, MEETING_ID, plan) is False
        assert storage.late_key in storage.blobs
        storage.fail_remove = False
        assert (await client.delete(DELETE, headers=OWNER)).status_code == 204
    assert storage.blobs == {}
    assert not (await _meeting_data(sf)).get("recordings")


async def test_failed_compensation_after_completed_delete_is_found_on_retry(pg):
    _, sf = pg
    await _seed_meeting(sf, status="completed")
    storage = OrderedStorage()
    async with _api(sf, storage) as (client, _):
        assert (await _upload(client)).status_code == 200

        async def delete_during_put():
            assert (await client.delete(DELETE, headers=OWNER)).status_code == 204

        storage.at_put = delete_during_put
        storage.fail_remove = True
        storage.lose_ack = True
        assert (await _upload(client, "tape")).status_code == 204
        data = await _meeting_data(sf)
        assert data["artifact_deletion"]["state"] == "pending"
        assert not data.get("recordings")
        assert list(storage.blobs) == [storage.late_key]
        storage.fail_remove = False
        assert (await client.delete(DELETE, headers=OWNER)).status_code == 204
    assert storage.blobs == {}
    assert not (await _meeting_data(sf)).get("recordings")


SIBLING = "fixture-second-session"


async def _seed_sessions(sf):
    from meeting_api.sessions.models import MeetingSession

    await _seed_meeting(sf, status="completed")
    async with sf() as db:
        db.add(MeetingSession(meeting_id=MEETING_ID, session_uid=SIBLING))
        await db.commit()


async def _two_recordings(client):
    target = (await _upload(client)).json()
    sibling = (await _upload(client, seq=1, session_uid=SIBLING)).json()
    return f"/recordings/{target['recording_id']}", sibling


def _raw_path(receipt):
    return f"/recordings/{receipt['recording_id']}/media/{receipt['media_file_id']}/raw"


async def test_legacy_recording_mark_does_not_fence_other_writes(pg):
    _, sf = pg
    legacy = {"state": "completed", "legacy_recording": {"id": 41}}
    await _seed_meeting(sf, status="completed", data={"artifact_deletion": legacy})
    async with _api(sf, InMemoryStorage()) as (client, _):
        result = await _upload(client)
        assert result.status_code == 200
        assert (await client.get(_raw_path(result.json()), headers=OWNER)).status_code == 200
        assert (await client.post(f"{DELETE}/annotate", json={"title": "fixture"}, headers=OWNER)).status_code == 200
    assert (await _meeting_data(sf))["artifact_deletion"] == legacy


async def test_single_delete_preserves_an_existing_whole_meeting_mark(pg):
    from sqlalchemy import update

    from meeting_api.sessions.models import Meeting

    _, sf = pg
    await _seed_sessions(sf)
    async with _api(sf, InMemoryStorage()) as (client, _):
        target, _ = await _two_recordings(client)
        mark = {"state": "pending", "cleanup_version": 1}
        data = await _meeting_data(sf)
        async with sf() as db:
            await db.execute(update(Meeting).where(Meeting.id == MEETING_ID)
                             .values(data={**data, "artifact_deletion": mark}))
            await db.commit()
        assert (await client.delete(target, headers=OWNER)).status_code == 200
        assert (await _meeting_data(sf))["artifact_deletion"] == mark
        late = await _upload(client, session_uid=SIBLING)
        assert (late.status_code, late.content) == (204, b"")
        assert (await client.delete(DELETE, headers=OWNER)).status_code == 204


@pytest.mark.parametrize("whole_first", [False, True])
async def test_overlapping_deletions_preserve_whole_meeting_intent(pg, whole_first):
    from sqlalchemy import text

    _, sf = pg
    await _seed_sessions(sf)

    class InterleavedStorage(InMemoryStorage):
        after_plan = None

        async def delete(self, key):
            if self.after_plan is not None:
                callback, self.after_plan = self.after_plan, None
                await callback()
            await super().delete(key)

    storage = InterleavedStorage()
    async with _api(sf, storage) as (client, _):
        target, _ = await _two_recordings(client)
        nested = None

        async def finish_other():
            nonlocal nested
            async with sf() as db:
                await db.execute(text("SELECT id FROM meetings WHERE id=:id FOR UPDATE NOWAIT"),
                                 {"id": MEETING_ID})
            nested = await client.delete(target if whole_first else DELETE, headers=OWNER)
            assert (await _meeting_data(sf))["artifact_deletion"]["intent"] == "meeting"

        storage.after_plan = finish_other
        first = await client.delete(DELETE if whole_first else target, headers=OWNER)
        assert first.status_code == (204 if whole_first else 200)
        assert nested.status_code == (200 if whole_first else 204)
        data = await _meeting_data(sf)
        assert data["artifact_deletion"]["intent"] == "meeting"
        assert not data.get("recordings")
        assert (await _upload(client)).status_code == 204
    assert not storage.blobs


async def test_finished_meeting_keeps_parallel_repeated_and_late_final_chunks(pg):
    _, sf = pg
    await _seed_meeting(sf, status="completed")

    class ParallelStorage(InMemoryStorage):
        barrier = asyncio.Barrier(2)

        async def upload(self, key, data, *, content_type):
            if key.endswith(("000001.wav", "000002.wav")) and not self.barrier.broken:
                await asyncio.wait_for(self.barrier.wait(), timeout=5)
            await super().upload(key, data, content_type=content_type)

    storage = ParallelStorage()
    async with _api(sf, storage) as (client, _):
        first = (await _upload(client)).json()
        parallel = await asyncio.gather(_upload(client, seq=1), _upload(client, seq=2))
        await storage.barrier.abort()
        repeated = await _upload(client, seq=1)
        final = await _upload(client, seq=3, final=True)
        for response in (*parallel, repeated, final):
            assert response.status_code == 200
            assert response.json()["recording_id"] == first["recording_id"]
        assert repeated.json()["storage_path"] == parallel[0].json()["storage_path"]
        assert final.json()["status"] == "completed"
        raw = await client.get(
            f"/recordings/{first['recording_id']}/media/{first['media_file_id']}/raw", headers=OWNER,
        )
        assert raw.status_code == 200
        assert raw.content[44:] == b"".join(_counting_wav(seq)[44:] for seq in range(4))
        assert (await client.delete(DELETE, headers=OWNER)).status_code == 204
    assert storage.blobs == {}
    assert not (await _meeting_data(sf)).get("recordings")
