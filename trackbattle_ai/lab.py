"""Authenticated review interface. Training and artifact imports are offline operations."""

import json
from typing import Literal
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from accounts import require_origin
from music_sources import moderator
from storage import connect
from .classifier import recording_facets, AXES, RULES, digest, packed
from .store import audit, example, refresh, model_for
from music_metadata import fold


def authorized(request: Request, response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    if request.method != "GET":
        require_origin(request)
    return moderator(request)


router = APIRouter(prefix="/api/ai/lab", dependencies=[Depends(authorized)])


@router.get("")
def overview(
    q: str = Query("", max_length=150),
    state: Literal["pending", "confirmed", "insufficient", "all"] = "pending",
    category: str = Query("", max_length=32),
    after: int = Query(0, ge=0, le=50000),
):
    with connect() as db:
        total = db.execute("SELECT COUNT(*) AS n FROM music_recordings").fetchone()["n"]
        analyzed = db.execute("SELECT COUNT(*) AS n FROM ai_analysis").fetchone()["n"]
        states = {
            r["decision"]: r["n"]
            for r in db.execute(
                "SELECT decision,COUNT(*) AS n FROM ai_labels GROUP BY decision"
            ).fetchall()
        }
        where = []
        args = []
        if state == "pending":
            where.append("(l.recording IS NULL OR a.fingerprint<>l.fingerprint)")
        elif state != "all":
            where.append("l.decision=?")
            args.append(state)
        if q:
            where.append("r.search_name LIKE ?")
            args.append("%" + fold(q) + "%")
        if category:
            where.append(
                "EXISTS (SELECT 1 FROM ai_label_values v WHERE v.recording=a.recording AND v.label=?)"
            )
            args.append(category)
        sql = """SELECT a.*,r.data,l.revision,l.decision FROM ai_analysis a JOIN music_recordings r ON r.id=a.recording
            LEFT JOIN ai_labels l ON l.recording=a.recording"""
        rows = db.execute(
            sql
            + (" WHERE " + " AND ".join(where) if where else "")
            + " ORDER BY a.priority DESC,a.recording LIMIT 26 OFFSET ?",
            (*args, after),
        ).fetchall()
        queue = []
        for r in rows[:25]:
            t = json.loads(r["data"])
            queue.append(
                {
                    "id": t["id"],
                    "title": t["title"],
                    "artist": t.get("artist", ""),
                    "url": t.get("url", ""),
                    "metadata": {
                        k: t.get(k)
                        for k in (
                            "album",
                            "date",
                            "length",
                            "isrcs",
                            "artistIds",
                            "source",
                        )
                    },
                    "facets": recording_facets(t),
                    "analysis": json.loads(r["payload"]),
                    "fingerprint": r["fingerprint"],
                    "algorithm": r["algorithm"],
                    "revision": r["revision"] or 0,
                    "decision": r["decision"],
                }
            )
        models = [
            {"id": r["id"], "created": r["created"], "report": json.loads(r["report"])}
            for r in db.execute(
                "SELECT id,created,report FROM ai_models ORDER BY created DESC LIMIT 20"
            ).fetchall()
        ]
        return {
            "total": total,
            "analyzed": analyzed,
            "labels": states,
            "coverage": dict(db.execute("""SELECT COUNT(*) AS started,
                COUNT(CASE WHEN cursor='' AND completed>0 THEN 1 END) AS completed,
                COUNT(CASE WHEN cursor<>'' THEN 1 END) AS interrupted
                FROM music_runs WHERE section='discography'""").fetchone()),
            "queue": queue,
            "more": len(rows) > 25,
            "models": models,
            "active": db.execute(
                "SELECT value FROM ai_config WHERE name='model'"
            ).fetchone()["value"],
            "rules": RULES,
            "distribution": [
                dict(r)
                for r in db.execute(
                    "SELECT axis,label,COUNT(*) AS n FROM ai_label_values GROUP BY axis,label ORDER BY axis,label"
                ).fetchall()
            ],
            "proposals": [
                dict(r)
                for r in db.execute(
                    "SELECT id,left_id,right_id,action,reason FROM ai_proposals WHERE status='pending' ORDER BY created LIMIT 25"
                ).fetchall()
            ],
            "identity": [
                dict(r)
                for r in db.execute("""SELECT a.artist AS left_id,b.artist AS right_id,a.url
                FROM music_profile_links a JOIN music_profile_links b ON a.url=b.url AND a.artist<b.artist
                WHERE a.url LIKE 'https://genius.com/artists/%' OR a.url LIKE 'https://open.spotify.com/artist/%' LIMIT 25""").fetchall()
            ],
            "moderation": [
                dict(r)
                for r in db.execute(
                    "SELECT recording,status,patch FROM music_corrections ORDER BY created DESC LIMIT 20"
                ).fetchall()
            ],
            "relations": [
                dict(r)
                for r in db.execute("""SELECT p.*,a.search_name AS name_a,b.search_name AS name_b
                FROM ai_relations p JOIN music_recordings a ON a.id=p.left_id JOIN music_recordings b ON b.id=p.right_id
                ORDER BY CASE WHEN p.decision='pending' THEN 0 ELSE 1 END,p.left_id,p.right_id LIMIT 50""").fetchall()
            ],
            "audit": [
                dict(r)
                for r in db.execute(
                    "SELECT created,kind,item,details FROM ai_audit ORDER BY created DESC,id DESC LIMIT 25"
                ).fetchall()
            ],
        }


class Ref(BaseModel):
    id: str = Field(max_length=100)
    fingerprint: str = Field(min_length=64, max_length=64)
    revision: int = Field(ge=0)


class Annotation(BaseModel):
    items: list[Ref] = Field(min_length=1, max_length=10)
    decision: Literal["confirmed", "insufficient"]
    labels: dict[str, list[str]] = Field(max_length=4)
    evidence: str = Field(min_length=3, max_length=500)
    preview: str = Field("", max_length=64)


@router.post("/labels")
def labels(body: Annotation, actor: str = Depends(authorized)):
    if body.decision == "confirmed" and not body.labels:
        raise HTTPException(422, "Выбери проверенную характеристику.")
    if body.decision == "insufficient" and body.labels:
        raise HTTPException(422, "Оставь метки пустыми.")
    if any(
        k not in AXES or not v or len(v) > 16 or not set(v) <= AXES[k]
        for k, v in body.labels.items()
    ):
        raise HTTPException(422, "Неизвестная характеристика.")
    if not body.evidence.strip() or any(
        len(set(vals)) != len(vals) for vals in body.labels.values()
    ):
        raise HTTPException(422, "Укажи основание и уникальные метки.")
    if len({r.id for r in body.items}) != len(body.items):
        raise HTTPException(422, "Повтор записи.")
    with connect() as db:
        if body.preview:
            db.execute("UPDATE ai_config SET value=value WHERE name='model'")
        examples = []
        for ref in sorted(body.items, key=lambda x: x.id):
            row = db.execute(
                """SELECT r.data,a.fingerprint,a.algorithm,l.revision FROM ai_analysis a JOIN music_recordings r ON r.id=a.recording
                LEFT JOIN ai_labels l ON l.recording=a.recording WHERE a.recording=?""",
                (ref.id,),
            ).fetchone()
            if (
                not row
                or row["fingerprint"] != ref.fingerprint
                or (row["revision"] or 0) != ref.revision
            ):
                raise HTTPException(409, "Запись изменилась. Обнови очередь.")
            t = json.loads(row["data"])
            merged = {}
            if body.decision == "confirmed" and ref.revision:
                old = db.execute(
                    "SELECT example,fingerprint FROM ai_labels WHERE recording=?",
                    (ref.id,),
                ).fetchone()
                if old["fingerprint"] == ref.fingerprint:
                    merged.update(json.loads(old["example"])["labels"])
            merged.update(body.labels)
            ex = example(
                t,
                merged,
                body.decision,
                ref.revision + 1,
                row["algorithm"],
                body.evidence.strip(),
            )
            examples.append((ref, ex))
        if len(examples) > 1 and (
            not body.labels
            or len(
                {
                    packed({k: e["baseline"][k] for k in body.labels})
                    for _, e in examples
                }
            )
            > 1
        ):
            raise HTTPException(422, "Для пакетной проверки выбери однородные записи.")
        token = digest(
            [
                actor,
                body.model_dump(exclude={"preview"}),
                [e["algorithm"] for _, e in examples],
            ]
        )
        if not body.preview:
            return {
                "preview": token,
                "titles": [e["features"]["title"] for _, e in examples],
            }
        if body.preview != token:
            raise HTTPException(409, "Повтори предварительный просмотр.")
        for ref, ex in examples:
            if not db.execute(
                "UPDATE ai_analysis SET analyzed=analyzed WHERE recording=? AND fingerprint=?",
                (ref.id, ref.fingerprint),
            ).rowcount:
                raise HTTPException(409, "Изменились метаданные.")
            db.execute(
                """INSERT INTO ai_labels VALUES(?,?,?,?,?) ON CONFLICT(recording) DO UPDATE SET revision=excluded.revision,
                fingerprint=excluded.fingerprint,decision=excluded.decision,example=excluded.example""",
                (ref.id, ex["revision"], ref.fingerprint, body.decision, packed(ex)),
            )
            db.execute("DELETE FROM ai_label_values WHERE recording=?", (ref.id,))
            db.executemany(
                "INSERT INTO ai_label_values VALUES(?,?,?)",
                [(ref.id, k, v) for k, vs in ex["labels"].items() for v in set(vs)],
            )
            audit(db, actor, "label", ref.id, ex)
    return {"saved": len(examples)}


class RelationReview(BaseModel):
    left: str = Field(max_length=100)
    right: str = Field(max_length=100)
    kind: str = Field(max_length=80)
    decision: Literal["confirmed", "rejected", "pending"]


@router.post("/relations")
def review_relation(body: RelationReview, actor: str = Depends(authorized)):
    with connect() as db:
        if not db.execute(
            "UPDATE ai_relations SET decision=? WHERE left_id=? AND right_id=? AND kind=?",
            (body.decision, body.left, body.right, body.kind),
        ).rowcount:
            raise HTTPException(404, "Связь отсутствует.")
        audit(db, actor, "relation", body.left, body.model_dump())
    return {"ok": True}


class ModelChoice(BaseModel):
    version: str = Field(max_length=64)


def activate(db, version, actor):
    if version != "rules":
        row = db.execute(
            "SELECT report,artifact FROM ai_models WHERE id=?", (version,)
        ).fetchone()
        if not row or not json.loads(row["report"]).get("eligible"):
            raise ValueError("Модель не прошла проверку качества.")
        from .store import decoded

        decoded(version, row["artifact"])
    db.execute("UPDATE ai_config SET value=? WHERE name='model'", (version,))
    audit(db, actor, "activate", version, {})


@router.post("/models")
def choose(body: ModelChoice, actor: str = Depends(authorized)):
    with connect() as db:
        try:
            activate(db, body.version, actor)
        except ValueError as e:
            raise HTTPException(422, str(e))
    return {"ok": True}


@router.post("/backfill")
def backfill(actor: str = Depends(authorized)):
    with connect() as db:
        version, _ = model_for(db)
        rows = db.execute(
            """SELECT r.id FROM music_recordings r LEFT JOIN ai_analysis a ON a.recording=r.id
            WHERE a.recording IS NULL OR a.algorithm<>? ORDER BY r.id LIMIT 75""",
            (version,),
        ).fetchall()
        refresh(db, [r["id"] for r in rows])
    return {"processed": len(rows)}


public = APIRouter(prefix="/api/ai")


@public.get("/recordings/{key}/relations")
def graph(key: str):
    with connect() as db:
        return [
            dict(r)
            for r in db.execute(
                """SELECT p.kind,p.decision,p.evidence,r.id,r.search_name AS title
            FROM ai_relations p JOIN music_recordings r ON r.id=CASE WHEN p.left_id=? THEN p.right_id ELSE p.left_id END
            WHERE (p.left_id=? OR p.right_id=?) AND p.decision<>'rejected' ORDER BY p.kind,r.id LIMIT 40""",
                (key, key, key),
            ).fetchall()
        ]


class Proposal(BaseModel):
    left: str = Field(max_length=100)
    right: str = Field(max_length=100)
    action: Literal["merge", "split"]
    reason: str = Field(min_length=3, max_length=500)


@public.post("/relations/propose")
def propose_relation(body: Proposal, request: Request):
    from accounts import user
    from uuid import uuid4
    import time

    require_origin(request)
    actor = user(request)["id"]
    left, right = sorted([body.left, body.right])
    if left == right:
        raise HTTPException(422, "Выбери две разные записи.")
    with connect() as db:
        if (
            len(
                db.execute(
                    "SELECT id FROM music_recordings WHERE id IN (?,?)", (left, right)
                ).fetchall()
            )
            != 2
        ):
            raise HTTPException(404, "Обе записи должны быть в каталоге.")
        if (
            db.execute(
                "SELECT COUNT(*) AS n FROM ai_proposals WHERE actor=? AND status='pending'",
                (actor,),
            ).fetchone()["n"]
            >= 10
        ):
            raise HTTPException(429, "Дождись модерации.")
        db.execute(
            "INSERT INTO ai_proposals VALUES(?,?,?,?,?,?,'pending',?)",
            (
                uuid4().hex,
                actor,
                left,
                right,
                body.action,
                body.reason,
                int(time.time()),
            ),
        )
    return {"ok": True}


class Verdict(BaseModel):
    approve: bool


@router.post("/proposals/{key}")
def proposal_decision(key: str, body: Verdict, actor: str = Depends(authorized)):
    with connect() as db:
        status = "approved" if body.approve else "rejected"
        if not db.execute(
            "UPDATE ai_proposals SET status=? WHERE id=? AND status='pending'",
            (status, key),
        ).rowcount:
            raise HTTPException(409, "Предложение уже рассмотрено.")
        row = db.execute("SELECT * FROM ai_proposals WHERE id=?", (key,)).fetchone()
        if body.approve:
            decision = "confirmed" if row["action"] == "merge" else "rejected"
            db.execute(
                """INSERT INTO ai_relations VALUES(?,?,'duplicate',?,?) ON CONFLICT(left_id,right_id,kind) DO UPDATE SET
                evidence=excluded.evidence,decision=excluded.decision""",
                (
                    row["left_id"],
                    row["right_id"],
                    packed({"reason": row["reason"], "confidence": "reviewed"}),
                    decision,
                ),
            )
        audit(db, actor, "proposal", key, {"action": row["action"], "decision": status})
    return {"ok": True}
