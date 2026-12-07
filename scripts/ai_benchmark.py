"""Reproducible local runtime benchmark. Synthetic data, no network and no production writes."""

import json
import resource
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import os

with tempfile.TemporaryDirectory() as work:
    os.environ["DATABASE_URL"] = ""
    os.environ["TRACKBATTLE_DB"] = str(Path(work) / "bench.sqlite")
    from server import app
    assert app.routes
    import music_store as store
    from music_metadata import classify
    from trackbattle_ai.classifier import analyze, features, packed, scores
    from trackbattle_ai.store import refresh

    rss = lambda: round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 2)
    result = {"rows": 1024, "start_peak_MiB": rss()}
    rows = [
        {
            "id": str(i),
            "title": "Fixture " + str(i) + (" (demo)" if i % 2 else ""),
            "source": "MusicBrainz",
            "artistIds": ["a"],
            "sourceArtists": ["a"],
            "artist": "Fixture",
            "date": "2016",
            "url": "",
        }
        for i in range(1024)
    ]

    def measure(name, fn):
        t = time.perf_counter()
        fn()
        result[name] = round((time.perf_counter() - t) * 1000, 2)

    measure("rules_ms", lambda: [r.update(classification=classify(r)) for r in rows])
    measure("analysis_ms", lambda: [analyze(r) for r in rows])
    if len(sys.argv) > 1:
        from trackbattle_ai.classifier import MAX_BYTES, validate
        from trackbattle_ai.training import read_file

        model = validate(json.loads(read_file(sys.argv[1], MAX_BYTES)))
        result["model_bytes"] = len(packed(model).encode())
        measure("linear_predict_ms", lambda: [scores(features(r), model) for r in rows])
        measure("hybrid_ms", lambda: [analyze(r, model) for r in rows])
    with store.connect() as db:
        measure(
            "initial_catalog_write_ms",
            lambda: store.persist(db, "a", "discography", rows),
        )
    with store.connect() as db:
        measure("unchanged_batch_ms", lambda: refresh(db, [r["id"] for r in rows]))
    result["end_peak_MiB"] = rss()
    result["sklearn_loaded_by_web"] = "sklearn" in sys.modules
    print(json.dumps(result))
