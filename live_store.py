"""Shared live session store for TV mirror.

Local: in-memory.
Vercel / multi-instance: Upstash Redis REST (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN).
"""

from __future__ import annotations

import json
import os
import time
from typing import Any

import httpx

LIVE_KEY = os.environ.get("CARCHECK_LIVE_KEY", "carcheck:live")
_memory: dict[str, Any] = {
    "connected": False,
    "mode": None,
    "label": "Disconnected",
    "trip_id": None,
    "reading": None,
    "faults": {"stored": [], "pending": [], "permanent": []},
    "updated_at": None,
}


def is_vercel() -> bool:
    return os.environ.get("VERCEL") == "1" or bool(os.environ.get("VERCEL_URL"))


def store_backend() -> str:
    if os.environ.get("UPSTASH_REDIS_REST_URL") and os.environ.get("UPSTASH_REDIS_REST_TOKEN"):
        return "upstash"
    return "memory"


def _upstash_headers() -> dict[str, str]:
    return {
        "Authorization": f"Bearer {os.environ['UPSTASH_REDIS_REST_TOKEN']}",
        "Content-Type": "application/json",
    }


def get_live() -> dict[str, Any]:
    if store_backend() != "upstash":
        return dict(_memory)
    base = os.environ["UPSTASH_REDIS_REST_URL"].rstrip("/")
    try:
        with httpx.Client(timeout=4.0) as client:
            res = client.post(base, headers=_upstash_headers(), json=["GET", LIVE_KEY])
            res.raise_for_status()
            payload = res.json().get("result")
            if not payload:
                return {
                    "connected": False,
                    "mode": None,
                    "label": "Disconnected",
                    "trip_id": None,
                    "reading": None,
                    "faults": {"stored": [], "pending": [], "permanent": []},
                    "updated_at": None,
                }
            data = json.loads(payload)
            return data if isinstance(data, dict) else dict(_memory)
    except Exception:
        return dict(_memory)


def set_live(data: dict[str, Any]) -> dict[str, Any]:
    data = {**data, "updated_at": time.time()}
    _memory.clear()
    _memory.update(data)

    if store_backend() != "upstash":
        return dict(_memory)

    base = os.environ["UPSTASH_REDIS_REST_URL"].rstrip("/")
    try:
        with httpx.Client(timeout=4.0) as client:
            client.post(
                base,
                headers=_upstash_headers(),
                json=["SET", LIVE_KEY, json.dumps(data), "EX", "7200"],
            )
    except Exception:
        pass
    return dict(_memory)


def publish(
    *,
    reading: Any = None,
    faults: Any = None,
    mode: Any = None,
    label: Any = None,
    connected: Any = None,
    trip_id: Any = None,
) -> dict[str, Any]:
    current = get_live()
    if reading is not None:
        current["reading"] = reading
    if faults is not None:
        current["faults"] = faults
    if mode is not None:
        current["mode"] = mode
    if label is not None:
        current["label"] = label
    if connected is not None:
        current["connected"] = connected
    if trip_id is not None:
        current["trip_id"] = trip_id
    return set_live(current)
