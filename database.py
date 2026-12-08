"""SQLite trip logging."""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

import os


def _db_path() -> Path:
    # Vercel only allows writes under /tmp
    if os.environ.get("VERCEL") == "1" or os.environ.get("VERCEL_URL"):
        return Path("/tmp") / "carcheck_trips.db"
    return Path(__file__).resolve().parent / "data" / "trips.db"


DB_PATH = _db_path()


def _connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


@contextmanager
def get_db():
    conn = _connect()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    with get_db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS trips (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                car_label TEXT,
                source TEXT,
                notes TEXT,
                summary_json TEXT
            );
            CREATE TABLE IF NOT EXISTS readings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                trip_id INTEGER NOT NULL,
                ts TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                FOREIGN KEY(trip_id) REFERENCES trips(id)
            );
            CREATE TABLE IF NOT EXISTS fault_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                trip_id INTEGER,
                ts TEXT NOT NULL,
                kind TEXT NOT NULL,
                codes_json TEXT NOT NULL,
                FOREIGN KEY(trip_id) REFERENCES trips(id)
            );
            """
        )


def start_trip(car_label: str = "Unknown car", source: str = "ble") -> int:
    now = datetime.now(timezone.utc).isoformat()
    with get_db() as conn:
        cur = conn.execute(
            "INSERT INTO trips (started_at, car_label, source) VALUES (?, ?, ?)",
            (now, car_label, source),
        )
        return int(cur.lastrowid)


def end_trip(trip_id: int) -> dict:
    now = datetime.now(timezone.utc).isoformat()
    with get_db() as conn:
        rows = conn.execute(
            "SELECT payload_json FROM readings WHERE trip_id = ? ORDER BY id",
            (trip_id,),
        ).fetchall()
        summary = _summarize([json.loads(r["payload_json"]) for r in rows])
        conn.execute(
            "UPDATE trips SET ended_at = ?, summary_json = ? WHERE id = ?",
            (now, json.dumps(summary), trip_id),
        )
        trip = conn.execute("SELECT * FROM trips WHERE id = ?", (trip_id,)).fetchone()
        return dict(trip)


def add_reading(trip_id: int, payload: dict) -> None:
    now = datetime.now(timezone.utc).isoformat()
    with get_db() as conn:
        conn.execute(
            "INSERT INTO readings (trip_id, ts, payload_json) VALUES (?, ?, ?)",
            (trip_id, now, json.dumps(payload)),
        )


def add_faults(trip_id: int | None, kind: str, codes: list[dict]) -> None:
    now = datetime.now(timezone.utc).isoformat()
    with get_db() as conn:
        conn.execute(
            "INSERT INTO fault_snapshots (trip_id, ts, kind, codes_json) VALUES (?, ?, ?, ?)",
            (trip_id, now, kind, json.dumps(codes)),
        )


def list_trips(limit: int = 20, *, include_simulate: bool = False) -> list[dict]:
    """List real vehicle trips only by default (no simulation dummy rows)."""
    with get_db() as conn:
        if include_simulate:
            rows = conn.execute(
                "SELECT * FROM trips ORDER BY id DESC LIMIT ?",
                (limit,),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT * FROM trips
                WHERE IFNULL(source, '') != 'simulate'
                  AND IFNULL(car_label, '') != 'Simulated car'
                ORDER BY id DESC LIMIT ?
                """,
                (limit,),
            ).fetchall()
        return [dict(r) for r in rows]


def close_stale_trips(active_trip_id: int | None = None) -> int:
    """Mark abandoned open trips as ended so they don't stay 'Live' forever."""
    now = datetime.now(timezone.utc).isoformat()
    with get_db() as conn:
        if active_trip_id is None:
            cur = conn.execute(
                "UPDATE trips SET ended_at = ? WHERE ended_at IS NULL",
                (now,),
            )
        else:
            cur = conn.execute(
                "UPDATE trips SET ended_at = ? WHERE ended_at IS NULL AND id != ?",
                (now, active_trip_id),
            )
        return int(cur.rowcount or 0)


def purge_simulate_trips() -> int:
    """Delete all simulation / dummy trips and their readings."""
    with get_db() as conn:
        ids = [
            r["id"]
            for r in conn.execute(
                """
                SELECT id FROM trips
                WHERE IFNULL(source, '') = 'simulate'
                   OR IFNULL(car_label, '') = 'Simulated car'
                """
            ).fetchall()
        ]
        if not ids:
            return 0
        qmarks = ",".join("?" * len(ids))
        conn.execute(f"DELETE FROM readings WHERE trip_id IN ({qmarks})", ids)
        conn.execute(f"DELETE FROM fault_snapshots WHERE trip_id IN ({qmarks})", ids)
        conn.execute(f"DELETE FROM trips WHERE id IN ({qmarks})", ids)
        return len(ids)


def get_trip(trip_id: int) -> dict | None:
    with get_db() as conn:
        trip = conn.execute("SELECT * FROM trips WHERE id = ?", (trip_id,)).fetchone()
        if not trip:
            return None
        readings = conn.execute(
            "SELECT ts, payload_json FROM readings WHERE trip_id = ? ORDER BY id",
            (trip_id,),
        ).fetchall()
        faults = conn.execute(
            "SELECT ts, kind, codes_json FROM fault_snapshots WHERE trip_id = ? ORDER BY id",
            (trip_id,),
        ).fetchall()
        return {
            **dict(trip),
            "readings": [
                {"ts": r["ts"], **json.loads(r["payload_json"])} for r in readings
            ],
            "faults": [
                {
                    "ts": f["ts"],
                    "kind": f["kind"],
                    "codes": json.loads(f["codes_json"]),
                }
                for f in faults
            ],
        }


def compare_trips(limit: int = 5) -> list[dict]:
    trips = list_trips(limit)
    out = []
    for t in trips:
        summary = json.loads(t["summary_json"] or "{}")
        out.append(
            {
                "id": t["id"],
                "started_at": t["started_at"],
                "ended_at": t["ended_at"],
                "car_label": t["car_label"],
                **summary,
            }
        )
    return out


def _summarize(payloads: list[dict]) -> dict:
    if not payloads:
        return {"samples": 0}

    def avg(key: str) -> float | None:
        vals = [p[key] for p in payloads if isinstance(p.get(key), (int, float))]
        return round(sum(vals) / len(vals), 2) if vals else None

    def mx(key: str) -> float | None:
        vals = [p[key] for p in payloads if isinstance(p.get(key), (int, float))]
        return round(max(vals), 2) if vals else None

    idle_samples = sum(
        1
        for p in payloads
        if isinstance(p.get("speed"), (int, float))
        and p["speed"] < 2
        and isinstance(p.get("rpm"), (int, float))
        and p["rpm"] > 400
    )
    return {
        "samples": len(payloads),
        "avg_speed": avg("speed"),
        "max_speed": mx("speed"),
        "avg_rpm": avg("rpm"),
        "max_rpm": mx("rpm"),
        "avg_coolant": avg("coolant_temp"),
        "idle_sample_share": round(idle_samples / len(payloads), 3),
        "idle_note": (
            f"Idle about {round(100 * idle_samples / len(payloads))}% of samples"
            if payloads
            else "No samples"
        ),
    }
