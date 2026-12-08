"""Local car dashboard API + static UI (LAN + TV mirror)."""

from __future__ import annotations

import socket
import threading
import time
from typing import Any

import serial
import serial.tools.list_ports
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import database as db
from obd_pids import PIDS, decode_dtc_bytes, decode_pid, explain_dtc, parse_support_bits
from simulator import SimulatedCar

app = FastAPI(title="Car Check Dashboard")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)
db.init_db()

STATIC = __file__.replace("server.py", "static")
app.mount("/static", StaticFiles(directory=STATIC), name="static")

_sim = SimulatedCar()
_sim_active = False
_active_trip: int | None = None
_serial_lock = threading.Lock()
_serial_port: serial.Serial | None = None
_serial_supported: set[str] = set()
_serial_latest: dict[str, Any] = {}
_serial_faults: dict[str, list] = {"stored": [], "pending": [], "permanent": []}
_serial_thread: threading.Thread | None = None
_serial_stop = threading.Event()

# Shared live feed so phone/laptop (Bluetooth host) can drive a TV viewer
_live: dict[str, Any] = {
    "connected": False,
    "mode": None,
    "label": "Disconnected",
    "trip_id": None,
    "reading": None,
    "faults": {"stored": [], "pending": [], "permanent": []},
    "updated_at": None,
}


def _publish_live(
    *,
    reading: dict | None = None,
    faults: dict | None = None,
    mode: str | None = None,
    label: str | None = None,
    connected: bool | None = None,
) -> None:
    if reading is not None:
        _live["reading"] = reading
    if faults is not None:
        _live["faults"] = faults
    if mode is not None:
        _live["mode"] = mode
    if label is not None:
        _live["label"] = label
    if connected is not None:
        _live["connected"] = connected
    _live["trip_id"] = _active_trip
    _live["updated_at"] = time.time()


def _lan_urls(port: int = 8000) -> list[str]:
    urls: list[str] = [f"http://127.0.0.1:{port}", f"http://localhost:{port}"]
    seen = set(urls)
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if ip.startswith("127."):
                continue
            url = f"http://{ip}:{port}"
            if url not in seen:
                urls.append(url)
                seen.add(url)
    except OSError:
        pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        url = f"http://{ip}:{port}"
        if url not in seen:
            urls.insert(1, url)
    except OSError:
        pass
    return urls


class TripStart(BaseModel):
    car_label: str = "My car"
    source: str = "ble"


class ReadingIn(BaseModel):
    trip_id: int | None = None
    payload: dict[str, Any]


class FaultsIn(BaseModel):
    trip_id: int | None = None
    stored: list[str] = Field(default_factory=list)
    pending: list[str] = Field(default_factory=list)
    permanent: list[str] = Field(default_factory=list)


class SerialConnect(BaseModel):
    port: str
    baud: int = 38400


class ClearCodesIn(BaseModel):
    confirm: bool = False


def _elm_write_read(ser: serial.Serial, cmd: str, wait: float = 0.25) -> str:
    ser.reset_input_buffer()
    ser.write((cmd + "\r").encode("ascii", errors="ignore"))
    time.sleep(wait)
    raw = ser.read(ser.in_waiting or 1)
    deadline = time.time() + 1.2
    buf = raw
    while time.time() < deadline:
        chunk = ser.read(ser.in_waiting or 1)
        if chunk:
            buf += chunk
            if b">" in buf:
                break
        else:
            time.sleep(0.05)
    return buf.decode("ascii", errors="ignore")


def _parse_mode01(response: str, pid: str) -> float | None:
    clean = (
        response.replace("SEARCHING...", "")
        .replace("\r", " ")
        .replace("\n", " ")
        .replace(">", " ")
    )
    parts = [p for p in clean.split() if all(c in "0123456789ABCDEFabcdef" for c in p)]
    # Expect 41 <pid> <data...>
    for i in range(len(parts) - 2):
        if parts[i].upper() == "41" and parts[i + 1].upper() == pid.upper():
            data = [int(x, 16) for x in parts[i + 2 :]]
            if not data:
                return None
            a = data[0]
            b = data[1] if len(data) > 1 else 0
            return decode_pid(pid, a, b)
    return None


def _discover_supported(ser: serial.Serial) -> set[str]:
    keys: set[str] = set()
    bases = [("00", 0x00), ("20", 0x20), ("40", 0x40)]
    for pid, base in bases:
        resp = _elm_write_read(ser, f"01{pid}", wait=0.4)
        clean = resp.replace("\r", " ").replace("\n", " ").replace(">", " ")
        parts = [p for p in clean.split() if all(c in "0123456789ABCDEFabcdef" for c in p)]
        for i in range(len(parts) - 5):
            if parts[i].upper() == "41" and parts[i + 1].upper() == pid:
                bits = [int(x, 16) for x in parts[i + 2 : i + 6]]
                for off in parse_support_bits(bits):
                    abs_pid = f"{base + int(off, 16):02X}"
                    if abs_pid in PIDS:
                        keys.add(PIDS[abs_pid]["key"])
                break
        else:
            break
    # Battery voltage via AT RV often works even if PID 42 missing
    keys.add("battery")
    return keys or {PIDS[p]["key"] for p in ("0C", "0D", "05", "11")}


def _read_dtcs(ser: serial.Serial, mode: str) -> list[str]:
    # 03 stored, 07 pending, 0A permanent
    resp = _elm_write_read(ser, mode, wait=0.5)
    clean = resp.replace("\r", " ").replace("\n", " ").replace(">", " ")
    parts = [p for p in clean.split() if all(c in "0123456789ABCDEFabcdef" for c in p)]
    codes: list[str] = []
    # Responses like 43 NN AABB CCDD...
    i = 0
    while i < len(parts):
        hdr = parts[i].upper()
        if hdr in ("43", "47", "4A") and i + 1 < len(parts):
            # skip count if present, then pairs
            j = i + 1
            # Some ECUs include a count byte
            if len(parts[j]) <= 2:
                j += 1
            while j + 1 < len(parts):
                try:
                    a = int(parts[j], 16)
                    b = int(parts[j + 1], 16)
                except ValueError:
                    break
                code = decode_dtc_bytes(a, b)
                if code:
                    codes.append(code)
                j += 2
            i = j
        else:
            i += 1
    return codes


def _serial_loop(port: str, baud: int) -> None:
    global _serial_port, _serial_supported, _serial_latest, _serial_faults
    try:
        ser = serial.Serial(port, baudrate=baud, timeout=1)
        _serial_port = ser
        for cmd, wait in [
            ("ATZ", 1.0),
            ("ATE0", 0.2),
            ("ATL0", 0.2),
            ("ATS0", 0.2),
            ("ATH0", 0.2),
            ("ATSP0", 0.5),
        ]:
            _elm_write_read(ser, cmd, wait=wait)
        _serial_supported = _discover_supported(ser)
        stored = _read_dtcs(ser, "03")
        pending = _read_dtcs(ser, "07")
        permanent = _read_dtcs(ser, "0A")
        _serial_faults = {
            "stored": [{"code": c, "meaning": explain_dtc(c)} for c in stored],
            "pending": [{"code": c, "meaning": explain_dtc(c)} for c in pending],
            "permanent": [{"code": c, "meaning": explain_dtc(c)} for c in permanent],
        }

        pid_by_key = {meta["key"]: pid for pid, meta in PIDS.items()}
        while not _serial_stop.is_set():
            reading: dict[str, Any] = {
                "supported": sorted(_serial_supported),
                "source": "serial",
                "ts": time.time(),
            }
            for key in list(_serial_supported):
                if key == "battery" and "42" not in {p for p, m in PIDS.items() if m["key"] == key}:
                    pass
                pid = pid_by_key.get(key)
                if not pid:
                    continue
                if key == "battery":
                    # Prefer PID 42; fallback AT RV
                    val = _parse_mode01(_elm_write_read(ser, "0142", wait=0.2), "42")
                    if val is None:
                        rv = _elm_write_read(ser, "ATRV", wait=0.2)
                        digits = "".join(ch if ch.isdigit() or ch == "." else " " for ch in rv)
                        try:
                            val = float(digits.split()[0])
                        except (IndexError, ValueError):
                            val = None
                    if val is not None:
                        reading["battery"] = round(val, 2)
                    continue
                val = _parse_mode01(_elm_write_read(ser, f"01{pid}", wait=0.18), pid)
                if val is not None:
                    reading[key] = round(val, 2 if key in ("maf", "battery") else 1)
            _serial_latest = reading
            _publish_live(
                reading=reading,
                faults=_serial_faults,
                mode="serial",
                label="Serial OBD",
                connected=True,
            )
            if _active_trip is not None:
                db.add_reading(_active_trip, reading)
            time.sleep(0.15)
    except Exception as exc:
        _serial_latest = {"error": str(exc), "source": "serial", "ts": time.time()}
        _publish_live(reading=_serial_latest, connected=False, label="Serial error")
    finally:
        with _serial_lock:
            if _serial_port and _serial_port.is_open:
                _serial_port.close()
            _serial_port = None


@app.get("/")
def index():
    return FileResponse(f"{STATIC}/index.html")


@app.get("/api/meta")
def meta():
    cards = []
    for pid, meta in PIDS.items():
        cards.append(
            {
                "pid": pid,
                "key": meta["key"],
                "name": meta["name"],
                "unit": meta["unit"],
                "normal": meta["normal"],
                "color": meta["color"],
            }
        )
    return {
        "cards": cards,
        "active_trip": _active_trip,
        "sim_active": _sim_active,
        "lan_urls": _lan_urls(),
        "tv_urls": [f"{u}/?tv=1" for u in _lan_urls()],
    }


@app.get("/api/network")
def network_info():
    urls = _lan_urls()
    return {
        "urls": urls,
        "tv_urls": [f"{u}/?tv=1" for u in urls],
        "hint": "Open a TV URL on the same Wi‑Fi. Connect the scanner on a phone/laptop in Chrome.",
    }


@app.get("/api/live")
def live_feed():
    """TV / second-screen mirror of whatever the Bluetooth host is publishing."""
    if _sim_active:
        reading = _sim.tick()
        _publish_live(
            reading=reading,
            faults=_sim.faults,
            mode="simulate",
            label="Simulation",
            connected=True,
        )
        if _active_trip is not None:
            db.add_reading(_active_trip, reading)
    elif _serial_latest and (_serial_port and _serial_port.is_open):
        _publish_live(
            reading=_serial_latest,
            faults=_serial_faults,
            mode="serial",
            label="Serial OBD",
            connected=True,
        )
    return dict(_live)


@app.post("/api/trips/start")
def trips_start(body: TripStart):
    global _active_trip
    _active_trip = db.start_trip(body.car_label, body.source)
    return {"trip_id": _active_trip}


@app.post("/api/trips/{trip_id}/end")
def trips_end(trip_id: int):
    global _active_trip
    trip = db.end_trip(trip_id)
    if _active_trip == trip_id:
        _active_trip = None
    return trip


@app.get("/api/trips")
def trips_list(limit: int = 20):
    return db.list_trips(limit)


@app.get("/api/trips/compare")
def trips_compare(limit: int = 5):
    return db.compare_trips(limit)


@app.get("/api/trips/{trip_id}")
def trips_get(trip_id: int):
    trip = db.get_trip(trip_id)
    if not trip:
        raise HTTPException(404, "Trip not found")
    return trip


@app.post("/api/readings")
def readings_post(body: ReadingIn):
    trip_id = body.trip_id if body.trip_id is not None else _active_trip
    _publish_live(
        reading=body.payload,
        mode=body.payload.get("source") or _live.get("mode") or "ble",
        label=_live.get("label") or "Bluetooth OBD",
        connected=True,
    )
    if trip_id is not None:
        db.add_reading(trip_id, body.payload)
    return {"ok": True, "trip_id": trip_id}


@app.post("/api/live/status")
def live_status(body: dict[str, Any]):
    """Host browser announces connection state for TV viewers."""
    _publish_live(
        mode=body.get("mode"),
        label=body.get("label"),
        connected=bool(body.get("connected", True)),
        faults=body.get("faults"),
        reading=body.get("reading"),
    )
    return {"ok": True}


@app.post("/api/faults")
def faults_post(body: FaultsIn):
    trip_id = body.trip_id if body.trip_id is not None else _active_trip

    def pack(codes: list[str]) -> list[dict]:
        return [{"code": c, "meaning": explain_dtc(c)} for c in codes]

    packed = {
        "stored": pack(body.stored),
        "pending": pack(body.pending),
        "permanent": pack(body.permanent),
    }
    _publish_live(faults=packed, connected=True)
    for kind, codes in packed.items():
        if codes:
            db.add_faults(trip_id, kind, codes)
    return packed


@app.get("/api/dtc/{code}")
def dtc_explain(code: str):
    return {"code": code.upper(), "meaning": explain_dtc(code)}


@app.post("/api/simulate/start")
def sim_start():
    global _sim_active, _active_trip
    _sim_active = True
    if _active_trip is None:
        _active_trip = db.start_trip("Simulated car", "simulate")
    _publish_live(
        faults=_sim.faults,
        mode="simulate",
        label="Simulation",
        connected=True,
    )
    return {"ok": True, "trip_id": _active_trip, "faults": _sim.faults}


@app.post("/api/simulate/stop")
def sim_stop():
    global _sim_active
    _sim_active = False
    _publish_live(connected=False, mode=None, label="Disconnected", reading=None)
    return {"ok": True}


@app.get("/api/simulate/reading")
def sim_reading():
    if not _sim_active:
        raise HTTPException(400, "Simulation not started")
    reading = _sim.tick()
    _publish_live(
        reading=reading,
        faults=_sim.faults,
        mode="simulate",
        label="Simulation",
        connected=True,
    )
    if _active_trip is not None:
        db.add_reading(_active_trip, reading)
    return {"reading": reading, "faults": _sim.faults}


@app.get("/api/serial/ports")
def serial_ports():
    ports = [
        {"device": p.device, "description": p.description, "hwid": p.hwid}
        for p in serial.tools.list_ports.comports()
    ]
    return ports


@app.post("/api/serial/connect")
def serial_connect(body: SerialConnect):
    global _serial_thread, _active_trip
    if _serial_port and _serial_port.is_open:
        raise HTTPException(400, "Serial already connected")
    _serial_stop.clear()
    _serial_thread = threading.Thread(
        target=_serial_loop, args=(body.port, body.baud), daemon=True
    )
    _serial_thread.start()
    if _active_trip is None:
        _active_trip = db.start_trip("Serial OBD car", "serial")
    # Give adapter a moment to init
    time.sleep(1.5)
    return {
        "ok": True,
        "trip_id": _active_trip,
        "supported": sorted(_serial_supported),
        "faults": _serial_faults,
        "latest": _serial_latest,
    }


@app.post("/api/serial/disconnect")
def serial_disconnect():
    _serial_stop.set()
    time.sleep(0.3)
    with _serial_lock:
        if _serial_port and _serial_port.is_open:
            _serial_port.close()
    _publish_live(connected=False, mode=None, label="Disconnected", reading=None)
    return {"ok": True}


@app.get("/api/serial/reading")
def serial_reading():
    if not _serial_latest:
        raise HTTPException(400, "No serial data yet — connect first")
    return {"reading": _serial_latest, "faults": _serial_faults}


@app.post("/api/codes/clear")
def clear_codes(body: ClearCodesIn):
    """Never clears without explicit confirm=true."""
    if not body.confirm:
        raise HTTPException(
            400,
            "Refusing to clear codes. Resend with confirm=true only if you really want this.",
        )
    if _serial_port and _serial_port.is_open:
        _elm_write_read(_serial_port, "04", wait=1.0)
        return {"ok": True, "message": "Clear command (Mode 04) sent to ECU via serial."}
    return {
        "ok": False,
        "message": "No serial session. For BLE, clear must be sent from the browser after your confirm.",
    }


if __name__ == "__main__":
    import uvicorn

    # 0.0.0.0 so TV / phone on same Wi‑Fi can open the dashboard
    uvicorn.run("server:app", host="0.0.0.0", port=8000, reload=False)
