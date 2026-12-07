"""TrackBattle AI offline operator commands. Run with --help."""

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from storage import connect, initialize
from trackbattle_ai.classifier import MAX_BYTES, digest, packed, validate
from trackbattle_ai.store import audit, refresh
from trackbattle_ai.training import LIMIT, clean, read_file, train


def approved(db):
    return [
        json.loads(r["example"])
        for r in db.execute("""SELECT l.example FROM ai_labels l
        JOIN ai_analysis a ON a.recording=l.recording AND a.fingerprint=l.fingerprint
        WHERE l.decision='confirmed' ORDER BY l.recording""").fetchall()
    ]


def cli():
    p = argparse.ArgumentParser(description=__doc__)
    cmd = p.add_subparsers(dest="command", required=True)
    for name, args in {
        "candidates": ["dataset"],
        "prepare": ["dataset"],
        "clean": ["dataset", "output"],
        "features": ["dataset", "output"],
        "train": ["dataset", "model", "report"],
        "compare": ["report", "other"],
        "register": ["model"],
        "activate": ["version"],
        "rollback": ["version"],
        "reclassify": [],
    }.items():
        sub = cmd.add_parser(name)
        for arg in args:
            sub.add_argument(arg)
    args = p.parse_args()
    action = args.command
    if action == "compare":
        print(
            packed(
                [
                    json.loads(read_file(path, MAX_BYTES))
                    for path in (args.report, args.other)
                ]
            )
        )
        return
    if action in ("train", "clean", "features"):
        rows = clean(
            json.loads(line)
            for line in read_file(args.dataset, LIMIT).splitlines()
            if line.strip()
        )
        if action == "train":
            model, report = train(rows)
            Path(args.model).write_text(packed(model))
            Path(args.report).write_text(packed(report))
            print("Model", digest(model), "eligible", report["eligible"])
        else:
            from trackbattle_ai.classifier import vector

            with open(args.output, "w") as f:
                for e in rows:
                    f.write(
                        packed(
                            e
                            if action == "clean"
                            else {"id": e["id"], "features": vector(e["features"])}
                        )
                        + "\n"
                    )
        return
    initialize()
    if action == "reclassify":
        after = ""
        while True:
            with connect() as db:
                rows = db.execute(
                    "SELECT id FROM music_recordings WHERE id>? ORDER BY id LIMIT 100",
                    (after,),
                ).fetchall()
                if not rows:
                    break
                refresh(db, [r["id"] for r in rows])
                after = rows[-1]["id"]
        return
    if action == "register":
        imported = validate(json.loads(read_file(args.model, MAX_BYTES)))
        with connect() as db:
            examples = approved(db)
        # Reproduce against trusted current labels. Never accept quality claims from an uploaded JSON.
        rebuilt, report = train(examples)
        if digest(rebuilt) != digest(imported):
            raise ValueError(
                "Модель не воспроизводится на проверенной разметке этой базы."
            )
        with connect() as db:
            db.execute(
                "INSERT INTO ai_models VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
                (digest(imported), int(time.time()), packed(imported), packed(report)),
            )
            audit(
                db,
                "offline",
                "register",
                digest(imported),
                {"eligible": report["eligible"]},
            )
        return
    with connect() as db:
        if action == "candidates":
            with open(args.dataset, "w") as f:
                cursor = ""
                while True:
                    rows = db.execute(
                        "SELECT id,data FROM music_recordings WHERE id>? ORDER BY id LIMIT 100",
                        (cursor,),
                    ).fetchall()
                    if not rows:
                        break
                    for row in rows:
                        from trackbattle_ai.store import example
                        from trackbattle_ai.classifier import RULES

                        t = json.loads(row["data"])
                        evidence = t["classification"]["evidence"]
                        for review, confidence in [
                            ("structured", "high"),
                            ("automatic", "medium"),
                            ("hypothesis", "low"),
                        ]:
                            labels = {}
                            for e in evidence:
                                if e["confidence"] == confidence:
                                    labels.setdefault(e["axis"], []).append(e["value"])
                            if labels:
                                f.write(
                                    packed(
                                        example(
                                            t,
                                            labels,
                                            review,
                                            0,
                                            RULES,
                                            "MusicBrainz · " + confidence,
                                        )
                                    )
                                    + "\n"
                                )
                    cursor = rows[-1]["id"]
        elif action == "prepare":
            with open(args.dataset, "w") as f:
                for e in approved(db):
                    f.write(packed(e) + "\n")
        else:
            from trackbattle_ai.lab import activate

            activate(db, args.version, "offline")


if __name__ == "__main__":
    try:
        cli()
    except (ValueError, TypeError, KeyError) as err:
        sys.exit(str(err))
