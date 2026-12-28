"""Whole-meeting deletion through the HTTP and Postgres writer boundaries."""
from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest
from httpx import ASGITransport, AsyncClient

from meeting_api import create_app
from meeting_api.bot_spawn.adapters import SqlAlchemyMeetingRepo
from meeting_api.collector.adapters import RedisStreamBus, SqlAlchemyTranscriptStore
from meeting_api.collector.db_writer import PROC_PENDING_KEY, db_writer_tick, finalize_meeting
from meeting_api.collector.ingest import ingest
from meeting_api.recordings.adapters import SqlAlchemyRecordingRepo
from meeting_api.recordings.fakes import InMemoryStorage
from test_attributed_ledger_pg import MEETING_ID, SECRET, SESSION_UID, USER, _meeting_data, _seed_meeting, pg, pytestmark
from test_recording_deletion_pg import DELETE, OWNER, _upload
from test_service_authority import ServiceAuthorityRequest, _decision

ROOM = "/meetings/google_meet/pg-test-90001"
SEGMENT = {"segment_id": "fixture", "start": 0, "end": 1, "text": "orchard"}
STATELESS = {"artifact_deletion": {"scope": "primary_transcript_and_recording_storage"}}


@asynccontextmanager
async def _api(sf, redis=None):
    store = SqlAlchemyTranscriptStore(sf, redis_client=redis)
    storage = InMemoryStorage()
    app = create_app(transcript_store=store, recording_repo=SqlAlchemyRecordingRepo(sf), storage=storage)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://meeting.test") as client:
        yield client, store


@pytest.mark.parametrize("state", ["pending", "completed", "stateless"])
async def test_whole_deletion_refuses_durable_transcript_and_note_writes(pg, fake_redis, monkeypatch, state):
    from sqlalchemy import select, text

    from meeting_api.sessions.models import Transcription

    _, sf = pg
    await _seed_meeting(sf, status="completed", data=STATELESS if state == "stateless" else None)
    delete = fake_redis.delete

    async def delete_cache(*keys):
        async with sf() as db:
            await db.execute(text("SELECT id FROM meetings WHERE id=:id FOR UPDATE NOWAIT"),
                             {"id": MEETING_ID})
        return await delete(*keys)

    monkeypatch.setattr(fake_redis, "delete", delete_cache)
    async with _api(sf, fake_redis) as (client, store):
        if state == "completed":
            await fake_redis.zadd(PROC_PENDING_KEY, {str(MEETING_ID): 1, str(MEETING_ID + 1): 2})
            assert (await client.delete(DELETE, headers=OWNER)).status_code == 204
            assert await fake_redis.zrange(PROC_PENDING_KEY, 0, -1) == [str(MEETING_ID + 1)]
        elif state == "pending":
            await store.prepare_completed_artifact_deletion(USER, MEETING_ID)
        assert await store.artifacts_removed(str(MEETING_ID))
        await store.upsert_segments(str(MEETING_ID), [SEGMENT])
        await store.merge_processed_view(MEETING_ID, view_id="fixture", kind="copilot",
                                         notes=[{"id": "fixture", "text": "fixture"}], source_cursor="1-0")
        bus = RedisStreamBus(fake_redis)
        payload = {"meeting_id": MEETING_ID, "segments": [SEGMENT]}
        assert await ingest(store, bus, {"payload": json.dumps(payload)}) == 1
        await db_writer_tick(fake_redis, store, immutability_threshold=0)
        assert not await fake_redis.exists(f"meeting:{MEETING_ID}:segments", f"tc:meeting:{MEETING_ID}")
        assert not await fake_redis.sismember("active_meetings", str(MEETING_ID))
        await fake_redis.xadd(f"proc:meeting:{MEETING_ID}", {"note": json.dumps({"id": "late"})})
        await fake_redis.zadd(PROC_PENDING_KEY, {str(MEETING_ID): 1})
        await db_writer_tick(fake_redis, store)
        assert not await fake_redis.exists(f"proc:meeting:{MEETING_ID}")
        await finalize_meeting(fake_redis, store, MEETING_ID)
        assert await fake_redis.zscore(PROC_PENDING_KEY, str(MEETING_ID)) is None
    async with sf() as db:
        assert (await db.execute(select(Transcription.text))).scalars().all() == []
    assert "processed" not in await _meeting_data(sf)


async def test_durable_writers_observe_a_deletion_that_commits_while_they_wait(pg):
    from sqlalchemy import event, select, update

    from meeting_api.sessions.models import Meeting, Transcription

    engine, sf = pg
    store = SqlAlchemyTranscriptStore(sf)
    await _seed_meeting(sf, status="completed")
    entered = asyncio.Event()
    started = 0

    def before_cursor_execute(conn, cursor, statement, params, context, executemany):
        nonlocal started
        if "FOR UPDATE" in statement.upper() or statement.startswith("INSERT INTO transcriptions"):
            started += 1
            if started == 2:
                entered.set()

    async with sf() as db, asyncio.TaskGroup() as writers:
        await db.execute(select(Meeting.id).where(Meeting.id == MEETING_ID).with_for_update())
        await db.execute(update(Meeting).where(Meeting.id == MEETING_ID).values(data={
            "artifact_deletion": {"intent": "meeting", "state": "pending"},
        }))
        event.listen(engine.sync_engine, "before_cursor_execute", before_cursor_execute)
        try:
            writers.create_task(store.upsert_segments(MEETING_ID, [SEGMENT]))
            writers.create_task(store.merge_processed_view(
                MEETING_ID, view_id="fixture", kind="copilot", notes=[{"id": "fixture"}], source_cursor="1-0",
            ))
            await asyncio.wait_for(entered.wait(), timeout=5)
            await db.commit()
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", before_cursor_execute)
    async with sf() as db:
        assert (await db.execute(select(Transcription.text))).scalars().all() == []
    assert "processed" not in await _meeting_data(sf)


async def test_search_does_not_index_artifacts_of_removed_meetings(pg):
    from meeting_api.sessions.models import Meeting, Transcription

    _, sf = pg
    marked = [MEETING_ID + n for n in range(1, 4)]
    mixed = MEETING_ID + 4
    async with sf() as db:
        for mid, data in zip([MEETING_ID, *marked], [{}, STATELESS,
                {"artifact_deletion": {"intent": "meeting", "state": "pending"}},
                {"artifact_deletion": {"intent": "meeting", "state": "completed"}}]):
            db.add(Meeting(id=mid, user_id=USER, platform="google_meet", status="completed", data=data))
        db.add(Meeting(id=mixed, user_id=USER, platform="google_meet", status="completed", data={
            "artifact_deletion": {"state": "completed", "legacy_recording": {"id": 41}},
            "recordings": [{"id": 42}],
        }))
        await db.flush()
        for mid in [MEETING_ID, *marked]:
            db.add(Transcription(meeting_id=mid, text=SEGMENT["text"], start_time=0, end_time=1))
        db.add(Transcription(meeting_id=mixed, text="tamarind", start_time=0, end_time=1))
        await db.commit()
    async with _api(sf) as (client, _):
        response = await client.get("/transcripts/search", params={"q": "orchard", "limit": 1}, headers=OWNER)
        assert response.status_code == 200
        assert [hit["meeting_db_id"] for hit in response.json()["hits"]] == [MEETING_ID]
        response = await client.get("/transcripts/search", params={"q": "orchard", "offset": 1}, headers=OWNER)
        assert response.json()["hits"] == []
        response = await client.get("/transcripts/search", params={"q": "tamarind"}, headers=OWNER)
        assert [hit["meeting_db_id"] for hit in response.json()["hits"]] == [mixed]


@pytest.mark.parametrize("state", ["pending", "completed", "stateless"])
async def test_removed_meeting_has_no_mutable_owner_surface(pg, monkeypatch, state):
    from sqlalchemy import update

    from meeting_api.sessions.models import Meeting

    monkeypatch.setenv("INTERNAL_API_SECRET", SECRET)
    _, sf = pg
    await _seed_meeting(sf, status="completed")
    async with _api(sf) as (client, store):
        control = await client.post(f"{DELETE}/share", headers=OWNER)
        assert control.status_code == 200
        token = control.json()["token"]
        if state == "completed":
            assert (await client.delete(DELETE, headers=OWNER)).status_code == 204
        elif state == "pending":
            await store.prepare_completed_artifact_deletion(USER, MEETING_ID)
        else:
            data = {**(await _meeting_data(sf)), **STATELESS}
            async with sf() as db:
                await db.execute(update(Meeting).where(Meeting.id == MEETING_ID).values(data=data))
                await db.commit()
        before = await _meeting_data(sf)
        writes = [
            ("POST", f"{DELETE}/annotate", {"title": "fixture"}),
            ("POST", f"{DELETE}/share", {}), ("POST", f"{ROOM}/share", {}),
            ("POST", "/transcripts/share/accept", {"token": token}),
            ("POST", f"{ROOM}/workspace", {"workspace_id": "fixture"}),
            ("POST", f"{ROOM}/docs", {"workspace": "fixture", "path": "test"}),
            ("DELETE", f"{ROOM}/docs?path=test", None),
            ("PUT", f"{ROOM}/intent", {"intent": "idle"}),
        ]
        statuses = []
        for method, path, body in writes:
            response = await client.request(method, path, json=body, headers=OWNER)
            statuses.append(response.status_code)
        assert statuses == [404] * len(writes)
        assert (await _upload(client)).status_code == 204
        assert (await _upload(client, "tape")).status_code == 204
        attributed = await client.post("/internal/attributed-audio/close", data={"session_uid": SESSION_UID},
                                       headers={"Authorization": f"Bearer {SECRET}"})
        assert attributed.status_code == 409
        assert (await client.get(DELETE, headers=OWNER)).json()["status"] == "completed"
    assert await _meeting_data(sf) == before


@pytest.mark.parametrize("operation", ["decision", "claim", "confirm", "merge", "fail"])
async def test_removed_meeting_refuses_pending_authority_writes(pg, operation):
    _, sf = pg
    repo = SqlAlchemyMeetingRepo(sf)
    now = datetime.now(timezone.utc)
    request = ServiceAuthorityRequest.continuation(
        user_id=USER, request_id="fixture", service_identity="fixture-service",
        transcription_provider="none", active_concurrency=1, admitted_at=now - timedelta(minutes=1),
        boundary_at=now,
    )
    decision = replace(_decision(allow=False, action="continue", stop_scope="billable_service"),
                       request_id=request.request_id, enforced=True)
    metadata = {**decision.to_record(), "mode": "enforce"}
    if operation == "confirm":
        metadata["teardown_claim_id"] = "fixture"
    await _seed_meeting(sf, status="completed", data={"service_authority": metadata})
    async with _api(sf) as (client, _):
        assert (await client.delete(DELETE, headers=OWNER)).status_code == 204
        before = await _meeting_data(sf)
        if operation == "decision":
            assert not await repo.record_service_authority_decision(
                meeting_id=MEETING_ID, request=request, decision=decision,
            )
        elif operation == "claim":
            assert await repo.claim_service_authority_teardown(
                meeting_id=MEETING_ID, claim_id="fixture", claimed_at=now, lease_seconds=60,
            ) is None
        elif operation == "confirm":
            assert not await repo.confirm_service_authority_teardown(
                meeting_id=MEETING_ID, claim_id="fixture", decision_id=decision.decision_id,
            )
        elif operation == "merge":
            await repo.merge_meeting_data(MEETING_ID, {"stop_requested": True})
        else:
            assert await repo.fail_meeting(meeting_id=MEETING_ID, reason="fixture") is None
        assert (await client.get(DELETE, headers=OWNER)).json()["status"] == "completed"
    assert await _meeting_data(sf) == before


@pytest.mark.parametrize("during", ["finalizer", "provenance", "annotation"])
async def test_terminal_callback_merges_only_current_meeting_data(pg, during):
    _, sf = pg
    store = SqlAlchemyTranscriptStore(sf)
    before = None
    crossed = False
    await _seed_meeting(sf, data={"transcription_provider": "none", "notes": ["fixture"], "title": "first"})

    class ObservedMeetingRepo(SqlAlchemyMeetingRepo):
        async def update_meeting_status(self, **kwargs):
            row = await super().update_meeting_status(**kwargs)
            nonlocal before, crossed
            if not crossed and "segments_captured" in (kwargs.get("data") or {}):
                crossed = True
                if during == "provenance":
                    assert (await client.delete(DELETE, headers=OWNER)).status_code == 204
                    before = await _meeting_data(sf)
                elif during == "annotation":
                    assert (await client.post(f"{DELETE}/annotate", json={"title": "second"},
                                              headers=OWNER)).status_code == 200
            return row

    async def finalize(_meeting_id):
        nonlocal before
        if during == "finalizer":
            assert (await client.delete(DELETE, headers=OWNER)).status_code == 204
            before = await _meeting_data(sf)
        return 0

    app = create_app(meeting_repo=ObservedMeetingRepo(sf), transcript_store=store,
                     recording_repo=SqlAlchemyRecordingRepo(sf), storage=InMemoryStorage(),
                     transcript_finalizer=finalize)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://meeting.test") as client:
        response = await client.post("/bots/internal/callback/lifecycle", json={
            "connection_id": SESSION_UID, "status": "completed", "exit_code": 0,
            "completion_reason": "stopped",
        })
        assert response.status_code == 200, response.text
    data = await _meeting_data(sf)
    if during == "annotation":
        assert data["service_provenance"]["transcription_provider"] == "none"
        assert data["title"] == "second"
    else:
        assert before is not None
        assert data == before
