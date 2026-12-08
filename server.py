"""Car dashboard API + static UI (local + Vercel HTTPS / TV mirror)."""

from __future__ import annotations

import os
import socket
import threading
import time
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import database as db
import live_store
from obd_pids import (
    PIDS,
    decode_dtc_bytes,
    decode_pid,
    explain_dtc,
    is_valid_dtc,
    parse_support_bits,
    validate_reading,
)
from report_pdf import build_report_pdf
from simulator import SimulatedCar

try:
    import serial
    import serial.tools.list_ports

    HAS_SERIAL = True
except ImportError:  # pragma: no cover
    serial = None  # type: ignore
    HAS_SERIAL = False

app = FastAPI(title="Car Check Dashboard")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)
db.init_db()
# Never keep simulation dummy trips around in Trip overview
try:
    db.purge_simulate_trips()
    db.close_stale_trips(None)
except Exception:
    pass

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "public" / "static" if (ROOT / "public" / "static").exists() else ROOT / "static"
# On Vercel, `public/` is served by the CDN; still mount for local /api-only fallbacks
if not live_store.is_vercel():
    app.mount("/static", StaticFiles(directory=str(STATIC)), name="static")

_sim = SimulatedCar()
_sim_active = False
_active_trip: int | None = None
_serial_lock = threading.Lock()
_serial_port = None
_serial_supported: set[str] = set()
_serial_latest: dict[str, Any] = {}
_serial_faults: dict[str, list] = {"stored": [], "pending": [], "permanent": []}
_serial_thread: threading.Thread | None = None
_serial_stop = threading.Event()


def _publish_live(
    *,
    reading: dict | None = None,
    faults: dict | None = None,
    mode: str | None = None,
    label: str | None = None,
    connected: bool | None = None,
    trip_id: int | None = None,
) -> None:
    live_store.publish(
        reading=reading,
        faults=faults,
        mode=mode,
        label=label,
        connected=connected,
        trip_id=_active_trip if trip_id is None else trip_id,
    )


def _request_public_origin(request: Request | None = None) -> str | None:
    """Build the public site origin from proxy headers (Vercel) or Host."""
    if request is not None:
        proto = (
            request.headers.get("x-forwarded-proto")
            or request.url.scheme
            or "https"
        ).split(",")[0].strip()
        host = (
            request.headers.get("x-forwarded-host")
            or request.headers.get("host")
            or ""
        ).split(",")[0].strip()
        if host:
            return f"{proto}://{host}".rstrip("/")

    vercel_url = os.environ.get("VERCEL_URL")  # e.g. my-app.vercel.app
    if vercel_url:
        if vercel_url.startswith("http"):
            return vercel_url.rstrip("/")
        return f"https://{vercel_url}".rstrip("/")
    return None


def _public_urls(request: Request | None = None, port: int = 8000) -> list[str]:
    """Prefer the real public HTTPS URL (Vercel). LAN IPs only as local fallback."""
    urls: list[str] = []
    seen: set[str] = set()

    def add(url: str) -> None:
        url = url.rstrip("/")
        if url and url not in seen:
            urls.append(url)
            seen.add(url)

    origin = _request_public_origin(request)
    if origin:
        add(origin)

    # Explicit custom domain from env (optional)
    site = os.environ.get("SITE_URL") or os.environ.get("NEXT_PUBLIC_SITE_URL")
    if site:
        add(site)

    if live_store.is_vercel():
        return urls or ["https://localhost"]

    add(f"http://127.0.0.1:{port}")
    add(f"http://localhost:{port}")
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        add(f"http://{ip}:{port}")
    except OSError:
        pass
    return urls


def _tv_urls(request: Request | None = None) -> list[str]:
    return [f"{u}/?tv=1" for u in _public_urls(request)]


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


class ProbeIn(BaseModel):
    """Single-PID probe — key (rpm) or hex PID (0C)."""

    key: str | None = None
    pid: str | None = None


class ReportIn(BaseModel):
    car_label: str = "My car"
    source: str | None = None
    trip_id: int | None = None
    simulated: bool = False
    notes: str = ""
    reading: dict[str, Any] = Field(default_factory=dict)
    faults: dict[str, list] = Field(default_factory=dict)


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


def _elm_failed(response: str) -> bool:
    upper = response.upper()
    return any(
        token in upper
        for token in (
            "NO DATA",
            "UNABLE TO CONNECT",
            "CAN ERROR",
            "BUS INIT",
            "STOPPED",
            "ERROR",
            "?",
            "TIMEOUT",
        )
    )


def _parse_mode01(response: str, pid: str) -> float | None:
    if _elm_failed(response):
        return None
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
    """Only return PIDs the ECU reports as supported — never invent fallbacks."""
    keys: set[str] = set()
    bases = [("00", 0x00), ("20", 0x20), ("40", 0x40)]
    for pid, base in bases:
        resp = _elm_write_read(ser, f"01{pid}", wait=0.4)
        if _elm_failed(resp):
            break
        clean = resp.replace("\r", " ").replace("\n", " ").replace(">", " ")
        parts = [p for p in clean.split() if all(c in "0123456789ABCDEFabcdef" for c in p)]
        matched = False
        for i in range(len(parts) - 5):
            if parts[i].upper() == "41" and parts[i + 1].upper() == pid:
                bits = [int(x, 16) for x in parts[i + 2 : i + 6]]
                for off in parse_support_bits(bits):
                    abs_pid = f"{base + int(off, 16):02X}"
                    if abs_pid in PIDS:
                        keys.add(PIDS[abs_pid]["key"])
                matched = True
                break
        if not matched:
            break
    return keys


def _read_battery(ser: serial.Serial) -> float | None:
    val = _parse_mode01(_elm_write_read(ser, "0142", wait=0.25), "42")
    if val is not None:
        return val
    rv = _elm_write_read(ser, "ATRV", wait=0.25)
    if _elm_failed(rv):
        return None
    digits = "".join(ch if ch.isdigit() or ch == "." else " " for ch in rv)
    try:
        return validate_reading("battery", float(digits.split()[0]))
    except (IndexError, ValueError):
        return None


def _read_dtcs(ser: serial.Serial, mode: str) -> list[str]:
    # 03 stored, 07 pending, 0A permanent
    resp = _elm_write_read(ser, mode, wait=0.5)
    if _elm_failed(resp) and "NO DATA" not in resp.upper():
        # NO DATA usually means zero codes — treat as empty
        if "NO DATA" in resp.upper():
            return []
        return []
    if "NO DATA" in resp.upper():
        return []
    clean = resp.replace("\r", " ").replace("\n", " ").replace(">", " ")
    parts = [p for p in clean.split() if all(c in "0123456789ABCDEFabcdef" for c in p)]
    codes: list[str] = []
    i = 0
    while i < len(parts):
        hdr = parts[i].upper()
        if hdr in ("43", "47", "4A") and i + 1 < len(parts):
            j = i + 1
            # Optional count byte when response is short hex tokens
            if j < len(parts) and len(parts[j]) <= 2 and int(parts[j], 16) <= 16:
                j += 1
            while j + 1 < len(parts):
                try:
                    a = int(parts[j], 16)
                    b = int(parts[j + 1], 16)
                except ValueError:
                    break
                code = decode_dtc_bytes(a, b)
                if code and is_valid_dtc(code) and code not in codes:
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
        # Probe battery once; only list it if ECU/adapter actually returns a voltage
        batt0 = _read_battery(ser)
        if batt0 is not None:
            _serial_supported.add("battery")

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
                "simulated": False,
                "ts": time.time(),
            }
            live_keys: set[str] = set()
            for key in list(_serial_supported):
                if key == "battery":
                    val = _read_battery(ser)
                    if val is not None:
                        reading["battery"] = round(val, 2)
                        live_keys.add("battery")
                    continue
                pid = pid_by_key.get(key)
                if not pid:
                    continue
                val = _parse_mode01(_elm_write_read(ser, f"01{pid}", wait=0.18), pid)
                val = validate_reading(key, val)
                if val is not None:
                    reading[key] = round(val, 2 if key in ("maf", "battery") else (0 if key == "rpm" else 1))
                    live_keys.add(key)
            # Drop PIDs that never returned a valid sample this session after a few tries
            reading["live"] = sorted(live_keys)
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


def _home_index() -> FileResponse:
    # Local: serve the SPA. On Vercel, `public/index.html` is served by the CDN.
    index_path = ROOT / "public" / "index.html"
    if not index_path.exists():
        index_path = ROOT / "static" / "index.html"
    return FileResponse(str(index_path))


@app.get("/")
def index():
    """Main dashboard home page."""
    return _home_index()


@app.get("/index.html")
@app.get("/home")
@app.get("/dashboard")
def index_aliases():
    """Aliases that always load the main home dashboard."""
    return _home_index()


@app.get("/favicon.ico")
@app.get("/favicon.svg")
@app.get("/favicon.png")
def favicon(request: Request):
    """Browsers often request /favicon.ico at the site root."""
    name = request.url.path.rsplit("/", 1)[-1]
    for folder in (STATIC, ROOT / "static", ROOT / "public" / "static"):
        # Prefer matching file; fall back to svg then png
        candidates = [folder / name, folder / "favicon.svg", folder / "favicon.png"]
        for path in candidates:
            if path.exists():
                media = "image/svg+xml" if path.suffix == ".svg" else "image/png"
                return FileResponse(str(path), media_type=media)
    raise HTTPException(404, "Favicon not found")


@app.get("/api/health")
def health():
    return {
        "ok": True,
        "vercel": live_store.is_vercel(),
        "live_store": live_store.store_backend(),
        "serial": HAS_SERIAL and not live_store.is_vercel(),
    }


@app.get("/api/meta")
def meta(request: Request):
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
    urls = _public_urls(request)
    tv = _tv_urls(request)
    return {
        "cards": cards,
        "active_trip": _active_trip,
        "sim_active": _sim_active,
        "public_origin": _request_public_origin(request),
        "lan_urls": urls,
        "tv_urls": tv,
        "vercel": live_store.is_vercel(),
        "live_store": live_store.store_backend(),
        "serial_available": HAS_SERIAL and not live_store.is_vercel(),
        "bluetooth_note": (
            "Web Bluetooth needs HTTPS (Vercel provides this) or localhost, plus Chrome/Edge."
        ),
    }


@app.get("/api/network")
def network_info(request: Request):
    urls = _public_urls(request)
    tv = _tv_urls(request)
    backend = live_store.store_backend()
    hint = (
        "Open the TV link (same public HTTPS site). Connect the scanner on a phone/laptop in Chrome."
        if live_store.is_vercel()
        else "Open a TV URL on the same Wi‑Fi. Connect the scanner on a phone/laptop in Chrome."
    )
    if live_store.is_vercel() and backend == "memory":
        hint += (
            " Warning: set UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN on Vercel "
            "so TV and phone share live readings across serverless instances."
        )
    return {
        "urls": urls,
        "tv_urls": tv,
        "public_origin": _request_public_origin(request),
        "live_store": backend,
        "hint": hint,
    }


@app.get("/api/live")
def live_feed():
    """TV / second-screen mirror of whatever the Bluetooth host is publishing.

    Locally, a simulate session keeps ticking here so http://127.0.0.1:8000/?tv=1
    stays live even if the host tab is only publishing intermittently.
    """
    live = live_store.get_live()
    if _sim_active or live.get("mode") == "simulate":
        reading = _sim.tick()
        _publish_live(
            reading=reading,
            faults=_sim.faults,
            mode="simulate",
            label="Simulation (not a vehicle)",
            connected=True,
            trip_id=None,
        )
        # Simulation readings are never persisted as trip rows
    elif (
        HAS_SERIAL
        and _serial_latest
        and _serial_port
        and getattr(_serial_port, "is_open", False)
    ):
        _publish_live(
            reading=_serial_latest,
            faults=_serial_faults,
            mode="serial",
            label="Serial OBD",
            connected=True,
        )
    return live_store.get_live()


@app.post("/api/trips/start")
def trips_start(body: TripStart):
    global _active_trip
    # Simulation must never create Trip overview rows
    if body.source == "simulate" or body.car_label == "Simulated car":
        raise HTTPException(400, "Simulation is not saved as a trip")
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
def trips_list(limit: int = 20, include_simulate: bool = False):
    # Close abandoned sessions so overview never shows fake "Live / Recording…"
    try:
        db.close_stale_trips(_active_trip)
    except Exception:
        pass
    return db.list_trips(limit, include_simulate=include_simulate)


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
    # Keep only validated numeric sensor fields from the host
    clean: dict[str, Any] = {
        k: body.payload[k]
        for k in ("supported", "live", "source", "simulated", "ts")
        if k in body.payload
    }
    for key in PIDS.values():
        k = key["key"]
        if k in body.payload:
            val = validate_reading(k, body.payload.get(k))
            if val is not None:
                clean[k] = round(val, 2 if k in ("maf", "battery") else (0 if k == "rpm" else 1))
    if "live" not in clean:
        clean["live"] = sorted(k for k in clean if k in {m["key"] for m in PIDS.values()})
    is_sim = bool(
        clean.get("simulated")
        or clean.get("source") == "simulate"
        or _sim_active
    )
    prev = live_store.get_live()
    _publish_live(
        reading=clean,
        mode="simulate" if is_sim else (clean.get("source") or prev.get("mode") or "ble"),
        label="Simulation (not a vehicle)" if is_sim else (prev.get("label") or "Bluetooth OBD"),
        connected=True,
        trip_id=None if is_sim else trip_id,
    )
    # Never persist simulation samples into Trip overview
    if is_sim:
        return {"ok": True, "trip_id": None, "reading": clean, "persisted": False}
    if trip_id is not None:
        db.add_reading(trip_id, clean)
    return {"ok": True, "trip_id": trip_id, "reading": clean}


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
        "stored": pack([c for c in body.stored if is_valid_dtc(c)]),
        "pending": pack([c for c in body.pending if is_valid_dtc(c)]),
        "permanent": pack([c for c in body.permanent if is_valid_dtc(c)]),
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
    """Begin (or resume) a simulated session. Idempotent.

    Simulation is UI-only — it is NOT saved into Trip overview (no dummy trips).
    """
    global _sim_active, _active_trip
    _sim_active = True
    # Keep any real active trip untouched; sim uses no durable trip row
    _publish_live(
        faults=_sim.faults,
        mode="simulate",
        label="Simulation (not a vehicle)",
        connected=True,
        trip_id=None,
    )
    return {"ok": True, "trip_id": None, "faults": _sim.faults, "persisted": False}


@app.post("/api/simulate/stop")
def sim_stop():
    global _sim_active
    _sim_active = False
    _publish_live(connected=False, mode=None, label="Disconnected", reading=None)
    return {"ok": True}


@app.get("/api/simulate/reading")
def sim_reading():
    """Return the next simulated sample (not written to Trip overview)."""
    global _sim_active
    live = live_store.get_live()
    if not _sim_active and live.get("mode") != "simulate":
        _sim_active = True
        _publish_live(
            faults=_sim.faults,
            mode="simulate",
            label="Simulation (not a vehicle)",
            connected=True,
            trip_id=None,
        )
    else:
        _sim_active = True

    reading = _sim.tick()
    _publish_live(
        reading=reading,
        faults=_sim.faults,
        mode="simulate",
        label="Simulation (not a vehicle)",
        connected=True,
        trip_id=None,
    )
    return {"reading": reading, "faults": _sim.faults, "trip_id": None, "persisted": False}


@app.get("/api/serial/ports")
def serial_ports():
    if not HAS_SERIAL or live_store.is_vercel():
        return []
    ports = [
        {"device": p.device, "description": p.description, "hwid": p.hwid}
        for p in serial.tools.list_ports.comports()
    ]
    return ports


@app.post("/api/serial/connect")
def serial_connect(body: SerialConnect):
    global _serial_thread, _active_trip
    if not HAS_SERIAL or live_store.is_vercel():
        raise HTTPException(
            400,
            "Serial/COM is only available when running the app locally — not on Vercel. Use Bluetooth in Chrome.",
        )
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


@app.post("/api/serial/probe")
def serial_probe(body: ProbeIn):
    """Read one OBD PID from the open serial session."""
    if not HAS_SERIAL or live_store.is_vercel():
        raise HTTPException(400, "Serial probe is only available on the local host")
    if not (_serial_port and getattr(_serial_port, "is_open", False)):
        raise HTTPException(400, "Connect Serial first")

    pid = (body.pid or "").upper().strip()
    key = (body.key or "").strip()
    meta = None
    if pid and pid in PIDS:
        meta = PIDS[pid]
        key = meta["key"]
    elif key:
        for p, m in PIDS.items():
            if m["key"] == key:
                pid = p
                meta = m
                break
    if not meta or not pid:
        raise HTTPException(400, "Unknown sensor — pass a valid key or PID")

    with _serial_lock:
        if key == "battery":
            val = _read_battery(_serial_port)
            raw = None
        else:
            raw = _elm_write_read(_serial_port, f"01{pid}", wait=0.45)
            val = validate_reading(key, _parse_mode01(raw, pid))

    ok = val is not None
    return {
        "ok": ok,
        "key": key,
        "pid": pid,
        "name": meta["name"],
        "unit": meta["unit"],
        "normal": meta["normal"],
        "value": None if val is None else round(val, 2 if key in ("maf", "battery") else (0 if key == "rpm" else 1)),
        "raw": raw,
        "message": "OK" if ok else "No valid response from ECU for this PID",
    }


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


@app.post("/api/report/pdf")
def report_pdf(body: ReportIn):
    """Build a simple, validated diagnostic PDF from the current scan snapshot."""
    reading = dict(body.reading or {})
    # Prefer shared live snapshot when client sends an empty reading
    if not any(k in reading for k in {m["key"] for m in PIDS.values()}):
        live = live_store.get_live()
        if live.get("reading"):
            reading = dict(live["reading"])
        if not body.faults:
            body.faults = live.get("faults") or {}

    # Keep only validated numeric fields — never invent values for the PDF
    clean: dict[str, Any] = {}
    for meta in PIDS.values():
        key = meta["key"]
        val = validate_reading(key, reading.get(key))
        if val is not None:
            clean[key] = round(val, 2 if key in ("maf", "battery") else (0 if key == "rpm" else 1))
    for keep in ("supported", "live", "source", "simulated", "ts"):
        if keep in reading:
            clean[keep] = reading[keep]

    simulated = bool(
        body.simulated
        or clean.get("simulated")
        or clean.get("source") == "simulate"
        or body.source == "simulate"
    )
    has_sensors = any(k in clean for k in {m["key"] for m in PIDS.values()})
    has_faults = any(body.faults.get(k) for k in ("stored", "pending", "permanent"))
    if not has_sensors and not has_faults:
        raise HTTPException(400, "No scan data to export. Connect a scanner or run a session first.")

    pdf_bytes = build_report_pdf(
        {
            "car_label": body.car_label,
            "source": body.source or clean.get("source"),
            "trip_id": body.trip_id if body.trip_id is not None else _active_trip,
            "simulated": simulated,
            "notes": body.notes,
            "reading": clean,
            "faults": body.faults,
        }
    )
    stamp = datetime_stamp()
    filename = f"car-check-report-{stamp}.pdf"
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/trips/{trip_id}/report.pdf")
def trip_report_pdf(trip_id: int):
    trip = db.get_trip(trip_id)
    if not trip:
        raise HTTPException(404, "Trip not found")
    readings = trip.get("readings") or []
    latest = readings[-1] if readings else {}
    # Merge max/latest useful snapshot: use last reading payload
    reading = {k: v for k, v in latest.items() if k != "ts"}
    faults_map: dict[str, list] = {"stored": [], "pending": [], "permanent": []}
    for snap in trip.get("faults") or []:
        kind = snap.get("kind")
        if kind in faults_map:
            faults_map[kind] = snap.get("codes") or faults_map[kind]

    pdf_bytes = build_report_pdf(
        {
            "car_label": trip.get("car_label") or "My car",
            "source": trip.get("source"),
            "trip_id": trip_id,
            "simulated": trip.get("source") == "simulate",
            "reading": reading,
            "faults": faults_map,
            "notes": f"Trip started {trip.get('started_at') or '—'}. Samples: {len(readings)}.",
        }
    )
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="car-check-trip-{trip_id}.pdf"'
        },
    )


def datetime_stamp() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")


if __name__ == "__main__":
    import uvicorn

    # 0.0.0.0 so TV / phone on same Wi‑Fi can open the dashboard
    uvicorn.run("server:app", host="0.0.0.0", port=8000, reload=False)
