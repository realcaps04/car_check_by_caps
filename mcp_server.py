"""Read-only MCP server for asking about saved car trips and fault history."""

from __future__ import annotations

import json
from typing import Any

import database as db
from mcp.server.fastmcp import FastMCP
from obd_pids import explain_dtc

mcp = FastMCP(
    "car-check",
    instructions=(
        "Read-only access to Car Check OBD trip history and fault code snapshots. "
        "Never clear codes or modify vehicle data through this server."
    ),
)


@mcp.tool()
def list_recent_trips(limit: int = 10) -> list[dict[str, Any]]:
    """List recent recorded drives with summary fields when available."""
    trips = db.list_trips(min(max(limit, 1), 50))
    out = []
    for t in trips:
        summary = {}
        if t.get("summary_json"):
            try:
                summary = json.loads(t["summary_json"])
            except json.JSONDecodeError:
                summary = {}
        out.append(
            {
                "id": t["id"],
                "started_at": t["started_at"],
                "ended_at": t["ended_at"],
                "car_label": t["car_label"],
                "source": t["source"],
                **summary,
            }
        )
    return out


@mcp.tool()
def get_trip_detail(trip_id: int) -> dict[str, Any]:
    """Fetch one trip including readings and fault snapshots."""
    trip = db.get_trip(trip_id)
    if not trip:
        return {"error": f"Trip {trip_id} not found"}
    # Cap readings for context size
    readings = trip.get("readings") or []
    if len(readings) > 200:
        trip = {**trip, "readings": readings[:: max(1, len(readings) // 200)][:200]}
        trip["readings_note"] = f"Downsampled from {len(readings)} samples"
    return trip


@mcp.tool()
def compare_last_trips(limit: int = 5) -> dict[str, Any]:
    """Compare recent trips — idle share, speeds, RPM averages."""
    rows = db.compare_trips(min(max(limit, 1), 20))
    if not rows:
        return {"message": "No trips saved yet.", "trips": []}
    idle_sorted = sorted(
        [r for r in rows if r.get("idle_sample_share") is not None],
        key=lambda r: r["idle_sample_share"],
        reverse=True,
    )
    note = None
    if idle_sorted:
        top = idle_sorted[0]
        note = (
            f"Highest idle share: trip #{top['id']} "
            f"({round(100 * top['idle_sample_share'])}% of samples)."
        )
    return {"trips": rows, "idle_insight": note}


@mcp.tool()
def explain_fault_code(code: str) -> dict[str, str]:
    """Explain a single OBD-II DTC in plain English."""
    return {"code": code.upper(), "meaning": explain_dtc(code)}


@mcp.tool()
def latest_faults(limit_trips: int = 5) -> list[dict[str, Any]]:
    """Return fault snapshots attached to the most recent trips."""
    trips = db.list_trips(min(max(limit_trips, 1), 20))
    out = []
    for t in trips:
        detail = db.get_trip(t["id"])
        if not detail:
            continue
        faults = detail.get("faults") or []
        if faults:
            out.append(
                {
                    "trip_id": t["id"],
                    "started_at": t["started_at"],
                    "car_label": t["car_label"],
                    "faults": faults,
                }
            )
    return out


if __name__ == "__main__":
    db.init_db()
    mcp.run()
