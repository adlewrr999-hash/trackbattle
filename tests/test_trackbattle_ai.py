"""Public catalog fixtures, synthetic ML experiments, and the real moderator dependency."""

import json
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import music_store
import music_sources
import storage
from accounts import origin
from music_metadata import classify
from trackbattle_ai import lab
from trackbattle_ai.classifier import analyze, packed, validate
from trackbattle_ai.search import intent
from trackbattle_ai.store import example
from trackbattle_ai.training import clean, split, train


@pytest.fixture
def local(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "DATABASE_URL", "")
    monkeypatch.setattr(music_store, "DATABASE_URL", "")
    monkeypatch.setattr(storage, "DB", tmp_path / "ai.sqlite3")
    storage.initialize()
    storage.initialize()


def recording(title, artist="artist-id", source="MusicBrainz"):
    key = str(uuid4())
    t = {
        "id": key,
        "title": title,
        "source": source,
        "url": "https://musicbrainz.org/recording/" + key,
        "artistIds": [artist],
        "artist": "Test fixture",
        "sourceArtists": [artist],
        "isrcs": [],
        "date": "2000",
    }
    t["classification"] = classify(t)
    return t


@pytest.mark.parametrize(
    "q,axis,value",
    [
        ("GONE.Fludd неизданное", "status", "unreleased"),
        ("Kanye West OG version", "version", "alternate"),
        ("Playboi Carti демо", "version", "demo"),
        ("SALUKI фиты", "role", "joint"),
        ("2hollis remix", "version", "remix"),
        ("Песня альтернативные версии", "version", "alternate"),
    ],
)
def test_intent(q, axis, value):
    assert intent(q)["filters"] == {axis: [value]}
    assert intent("Live Forever")["filters"] == {}


def test_graph_cache_search_and_manual_override(local):
    rows = [
        recording("Fixture"),
        recording("Fixture (demo)"),
        recording("Fixture", "other"),
    ]
    for t in rows:
        t["creditNames"] = {t["artistIds"][0]: "Test fixture"}
    music_store.remember_discovery(rows)
    with storage.connect() as db:
        edges = db.execute("SELECT * FROM ai_relations").fetchall()
        assert len(edges) == 1 and "demo" in edges[0]["kind"]
        from trackbattle_ai.store import refresh

        with patch("trackbattle_ai.store.analyze", side_effect=AssertionError):
            refresh(db, [t["id"] for t in rows])
    result = music_sources.songs(
        "Test fixture демо", artist="", key="", source="musicbrainz", external=False
    )
    assert result["tracks"]==[] and len(result["artists"])==2
    result = music_sources.songs("Test fixture демо",artist="",key="artist-id",source="musicbrainz",external=False)
    assert [t["id"] for t in result["tracks"]] == [rows[1]["id"]]
    assert rows[1]["analysis"]["state"] == "unknown"
    assert classify({"title": "Song", "evidence": "not a remix", "source": "Genius"})[
        "version"
    ] == ["original"]


def test_lab_auth_preview_revision_and_rollback(local, monkeypatch):
    app = FastAPI()
    app.include_router(lab.router)
    app.include_router(lab.public)
    api = TestClient(app)
    record = recording("Fixture (demo)")
    music_store.remember_discovery([record])
    monkeypatch.setenv("CATALOG_MODERATOR_IDS", "admin")
    monkeypatch.setattr(
        music_sources, "user", lambda req: {"id": req.headers.get("x-user", "guest")}
    )
    for path in ("/api/ai/lab", "/api/ai/lab?state=all"):
        assert api.get(path).status_code == 403
    h = {"x-user": "admin", "Origin": origin()}
    row = api.get("/api/ai/lab", headers=h).json()["queue"][0]
    body = {
        "items": [{k: row[k] for k in ("id", "fingerprint", "revision")}],
        "labels": {"version": ["demo"]},
        "decision": "confirmed",
        "evidence": "Reviewed fixture",
    }
    assert (
        api.post(
            "/api/ai/lab/labels", json=body, headers={"x-user": "admin"}
        ).status_code
        == 403
    )
    token = api.post("/api/ai/lab/labels", json=body, headers=h).json()["preview"]
    assert api.get("/api/ai/lab", headers=h).json()["labels"] == {}
    assert api.post(
        "/api/ai/lab/labels", json={**body, "preview": token}, headers=h
    ).is_success
    assert (
        api.post(
            "/api/ai/lab/labels", json={**body, "preview": token}, headers=h
        ).status_code
        == 409
    )
    assert api.get("/api/ai/lab", headers=h).json()["labels"] == {"confirmed": 1}
    assert (
        api.post(
            "/api/ai/lab/models", json={"version": "unknown"}, headers=h
        ).status_code
        == 422
    )
    assert api.post(
        "/api/ai/lab/models", json={"version": "rules"}, headers=h
    ).is_success
    assert (
        api.post(
            "/api/ai/lab/backfill", json={}, headers={"Origin": origin()}
        ).status_code
        == 403
    )


def annotated_fixtures():
    rows = []
    for i in range(160):
        # Invented training fixtures only. No public catalog entry or actual artist is asserted.
        t = recording("Practice take" if i % 2 else "Studio master", str(i))
        t["id"] = "fixture-" + str(i)
        rows.append(
            example(
                t,
                {"version": ["demo" if i % 2 else "original"]},
                "confirmed",
                1,
                "metadata-2",
                "Offline synthetic fixture",
            )
        )
    return rows


def test_training_whitelist_holdout_and_safe_export():
    pytest.importorskip("sklearn")
    rows = annotated_fixtures()
    linked = {**rows[1], "id": "linked", "artists": ["0", "1"]}
    sets = split([*rows, linked])
    artists = [{a for e in s for a in e["artists"]} for s in sets]
    assert (
        not artists[0] & artists[1]
        and not artists[0] & artists[2]
        and not artists[1] & artists[2]
    )
    assert clean([{**rows[0], "review": "automatic"}]) == []
    with pytest.raises(ValueError):
        clean([{**rows[0], "source": "spotify"}])
    model, report = train(rows)
    assert "demo" in model["heads"] and sum(report["sizes"]) == len(rows)
    decoded = validate(json.loads(packed(model)))
    assert "demo" in analyze(recording("Practice take"), decoded)["suggestions"]
    assert (
        report["test"]["demo"]["hybrid"]["f1"] > report["test"]["demo"]["rules"]["f1"]
    )
    with pytest.raises(ValueError):
        validate({"schema": 1, "heads": {"run": {}}})
    with pytest.raises(ValueError):
        validate(
            {
                **model,
                "heads": {
                    "demo": {"bias": float("inf"), "weights": {}, "threshold": 1}
                },
            }
        )


def test_offline_registry_lifecycle_and_fallback(local, tmp_path, monkeypatch):
    pytest.importorskip("sklearn")
    import sys
    from scripts.ai import cli
    from trackbattle_ai.classifier import digest
    from trackbattle_ai.store import model_for

    samples = annotated_fixtures()
    tracks = [recording(ex["features"]["title"], ex["artists"][0]) for ex in samples]
    for t, ex in zip(tracks, samples):
        t["id"] = ex["id"]
    with storage.connect() as db:
        music_store.persist(db, "owner", "discography", tracks)
        fp = {
            r["recording"]: r["fingerprint"]
            for r in db.execute(
                "SELECT recording,fingerprint FROM ai_analysis"
            ).fetchall()
        }
        db.executemany(
            "INSERT INTO ai_labels VALUES(?,1,?,?,?)",
            [(e["id"], fp[e["id"]], "confirmed", packed(e)) for e in samples],
        )
    ds, model, report = (str(tmp_path / f) for f in ("dataset", "model", "report"))

    def command(*args):
        monkeypatch.setattr(sys, "argv", ["ai.py", *args])
        cli()

    command("prepare", ds)
    command("train", ds, model, report)
    command("register", model)
    version = digest(json.loads(Path(model).read_text()))
    assert json.loads(Path(report).read_text())["eligible"]
    command("activate", version)
    command("reclassify")
    with storage.connect() as db:
        assert model_for(db)[0] == version
        assert (
            db.execute(
                "SELECT COUNT(*) AS n FROM ai_analysis WHERE algorithm=?", (version,)
            ).fetchone()["n"]
            == 160
        )
    command("rollback", "rules")
    command("reclassify")
    with storage.connect() as db:
        assert model_for(db)[0] == "metadata-2"
        db.execute("UPDATE ai_config SET value='missing' WHERE name='model'")
        assert model_for(db) == ("metadata-2", None)


def test_confirmed_relation_reversal_without_changing_recordings(local, monkeypatch):
    app = FastAPI()
    app.include_router(lab.router)
    app.include_router(lab.public)
    client = TestClient(app)
    a, b = recording("Fixture"), recording("Fixture")
    for t in (a, b):
        t.update(length=190000, isrcs=["FAKE-TEST"])
    music_store.remember_discovery([a, b])
    monkeypatch.setattr(music_sources, "user", lambda req: {"id": "mod"})
    monkeypatch.setenv("CATALOG_MODERATOR_IDS", "mod")
    h = {"Origin": origin()}
    left, right = sorted([a["id"], b["id"]])

    def vote(v):
        assert client.post(
            "/api/ai/lab/relations",
            json={"left": left, "right": right, "kind": "duplicate", "decision": v},
            headers=h,
        ).is_success

    vote("confirmed")
    found = music_store.local_search("track", "Fixture")
    assert all(t["analysis"]["confirmed"] for t in found) and len(found) == 2
    vote("rejected")
    assert all(
        t["analysis"]["rejected"] for t in music_store.local_search("track", "Fixture")
    )


def test_genres_need_explicit_source_tags():
    from trackbattle_ai.genres import hints

    assert hints([]) == []
    assert hints(["trap rap", "drill", "unclassified"]) == [
        {"genre": "Хип-хоп", "tags": ["trap rap", "drill"], "source": "MusicBrainz"}
    ]


def test_different_titles_link_on_late_arrival_and_secondary_credit_is_searchable(local):
    first,second=recording("Original"),recording("New name")
    first['recordingRelations']=[{'id':second['id'],'type':'remix'}]
    first.update(artistIds=['artist-id','guest'],sourceArtists=['artist-id'],isCollaboration=True,
                 guestIds=['guest'],creditNames={'artist-id':'A','guest':'B'})
    first['classification']=classify(first)
    music_store.remember_discovery([first])
    music_store.remember_discovery([second])
    with storage.connect() as db:
        edge=db.execute('SELECT * FROM ai_relations').fetchone()
        assert {edge['left_id'],edge['right_id']}=={first['id'],second['id']}
        assert edge['kind']=='mb:remix' and edge['decision']=='pending'
    found=music_sources.discovery('B guest appearances','musicbrainz','guest','local','0',False,'')
    assert [t['id'] for t in found['tracks']]==[first['id']]
