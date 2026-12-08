"""Simple, accurate OBD-II diagnostic PDF report."""

from __future__ import annotations

import io
from datetime import datetime, timezone
from typing import Any

from fpdf import FPDF

from obd_pids import PIDS, validate_reading

SENSOR_ORDER = [
    "rpm",
    "speed",
    "engine_load",
    "coolant_temp",
    "throttle",
    "intake_temp",
    "maf",
    "battery",
    "map",
    "fuel_level",
]

PID_BY_KEY = {meta["key"]: {**meta, "pid": pid} for pid, meta in PIDS.items()}

SOURCE_LABELS = {
    "ble": "Bluetooth OBD scanner",
    "serial": "Serial / COM OBD scanner",
    "simulate": "Built-in simulation (not a vehicle)",
    "tv": "TV mirror snapshot",
}


def _pdf_text(value: Any) -> str:
    """Helvetica core fonts are Latin-1 - normalize common Unicode punctuation."""
    text = str(value or "")
    replacements = {
        "\u2013": "-",  # en dash
        "\u2014": "-",  # em dash
        "\u2018": "'",
        "\u2019": "'",
        "\u201c": '"',
        "\u201d": '"',
        "\u2022": "-",
        "\u00a0": " ",
        "\u2026": "...",
        "\u2192": "->",
        "\u00b0": " deg",
    }
    for src, dst in replacements.items():
        text = text.replace(src, dst)
    return text.encode("latin-1", errors="replace").decode("latin-1")


class DiagnosticReport(FPDF):
    def __init__(self, meta: dict[str, Any]):
        super().__init__(orientation="P", unit="mm", format="A4")
        self.meta = meta
        self.set_auto_page_break(auto=True, margin=18)
        self.set_margins(16, 16, 16)

    def header(self) -> None:
        self.set_fill_color(37, 99, 235)
        self.rect(0, 0, 210, 2.5, "F")

        self.set_xy(16, 10)
        self.set_font("Helvetica", "B", 15)
        self.set_text_color(15, 23, 42)
        self.cell(100, 7, "Car Check", ln=False)

        self.set_xy(120, 10)
        self.set_font("Helvetica", "B", 9)
        if self.meta.get("simulated"):
            self.set_text_color(180, 83, 9)
            stamp = "SIMULATED - NOT A VEHICLE"
        else:
            self.set_text_color(37, 99, 235)
            stamp = "VEHICLE SCAN"
        self.cell(74, 6, stamp, align="R", ln=True)

        self.set_xy(16, 17)
        self.set_font("Helvetica", "", 9)
        self.set_text_color(100, 116, 139)
        self.cell(100, 5, "OBD-II diagnostic summary", ln=False)
        self.set_xy(120, 17)
        self.cell(74, 5, self.meta.get("generated_at", ""), align="R", ln=True)

        self.set_draw_color(226, 232, 240)
        self.set_line_width(0.3)
        self.line(16, 26, 194, 26)
        self.set_y(30)

    def footer(self) -> None:
        self.set_y(-15)
        self.set_draw_color(226, 232, 240)
        self.line(16, self.get_y(), 194, self.get_y())
        self.set_y(-12)
        self.set_font("Helvetica", "", 7)
        self.set_text_color(148, 163, 184)
        self.cell(
            0,
            5,
            "Guidance only - not a repair order. Confirm with a qualified technician.  Page "
            + str(self.page_no()),
            align="C",
        )


def _fmt(key: str, value: float) -> str:
    if key == "rpm":
        return f"{value:.0f}"
    if key in ("battery", "maf"):
        return f"{value:.2f}"
    return f"{value:.1f}"


def _source_label(source: str | None, simulated: bool) -> str:
    if simulated:
        return SOURCE_LABELS["simulate"]
    key = (source or "unknown").lower().strip()
    return SOURCE_LABELS.get(key, key.upper() if key != "unknown" else "Unknown source")


def _section_title(pdf: FPDF, title: str) -> None:
    pdf.ln(1)
    pdf.set_font("Helvetica", "B", 11)
    pdf.set_text_color(15, 23, 42)
    pdf.cell(0, 7, title, ln=True)
    pdf.set_fill_color(37, 99, 235)
    y = pdf.get_y()
    pdf.rect(16, y, 14, 0.6, "F")
    pdf.ln(3)


def _kv_row(pdf: FPDF, label: str, value: str, zebra: bool = False) -> None:
    if zebra:
        pdf.set_fill_color(248, 250, 252)
        pdf.rect(16, pdf.get_y(), 178, 7.5, "F")
    pdf.set_font("Helvetica", "", 9)
    pdf.set_text_color(100, 116, 139)
    pdf.cell(48, 7.5, _pdf_text(label), ln=False)
    pdf.set_text_color(15, 23, 42)
    pdf.set_font("Helvetica", "", 9)
    pdf.cell(0, 7.5, _pdf_text(value), ln=True)


def _note_box(pdf: FPDF, text: str, *, warn: bool = False) -> None:
    pdf.set_x(16)
    pdf.ln(1)
    fill = (255, 251, 235) if warn else (241, 245, 249)
    border = (251, 191, 36) if warn else (203, 213, 225)
    text_color = (146, 64, 14) if warn else (51, 65, 85)
    pdf.set_fill_color(*fill)
    pdf.set_draw_color(*border)
    pdf.set_line_width(0.35)
    y0 = pdf.get_y()
    pdf.set_xy(20, y0 + 3)
    pdf.set_font("Helvetica", "", 8)
    pdf.set_text_color(*text_color)
    pdf.multi_cell(170, 4.2, _pdf_text(text))
    y1 = pdf.get_y() + 2
    pdf.rect(16, y0, 178, max(12, y1 - y0), "D")
    pdf.set_xy(16, y1 + 2)


def _clean_sensors(reading: dict[str, Any]) -> list[tuple[str, float, dict]]:
    """Keep only validated numeric samples for known PIDs."""
    out: list[tuple[str, float, dict]] = []
    seen: set[str] = set()
    for key in SENSOR_ORDER:
        val = validate_reading(key, reading.get(key))
        if val is None:
            continue
        info = PID_BY_KEY.get(key)
        if not info:
            continue
        out.append((key, val, info))
        seen.add(key)
    # Any other known PID keys that slipped order
    for key, info in PID_BY_KEY.items():
        if key in seen:
            continue
        val = validate_reading(key, reading.get(key))
        if val is None:
            continue
        out.append((key, val, info))
    return out


def _clean_faults(faults: dict[str, Any] | None) -> dict[str, list[dict[str, str]]]:
    cleaned: dict[str, list[dict[str, str]]] = {
        "stored": [],
        "pending": [],
        "permanent": [],
    }
    if not faults:
        return cleaned
    for kind in cleaned:
        for item in faults.get(kind) or []:
            if isinstance(item, dict):
                code = str(item.get("code") or "").strip().upper()
                meaning = str(item.get("meaning") or "").strip()
            else:
                code = str(item).strip().upper()
                meaning = ""
            if not code or code in {"P0000", "C0000", "B0000", "U0000"}:
                continue
            if len(code) != 5 or code[0] not in "PCBU":
                continue
            cleaned[kind].append(
                {
                    "code": code,
                    "meaning": meaning or "ECU reported this code (plain-English meaning unavailable).",
                }
            )
    return cleaned


def _range_note(key: str, value: float) -> str:
    """Short, honest note - never invents a diagnosis."""
    info = PID_BY_KEY.get(key) or {}
    normal = str(info.get("normal") or "").strip()
    flags: list[str] = []
    if key == "coolant_temp" and value >= 110:
        flags.append("Higher than a typical warm range - check cooling system.")
    elif key == "coolant_temp" and value < 60:
        flags.append("Still cold / warming up, or short trip.")
    elif key == "battery" and value < 12.2:
        flags.append("Low for a healthy idle/running reading.")
    elif key == "battery" and 13.2 <= value <= 14.8:
        flags.append("Typical charging range while running.")
    elif key == "rpm" and value == 0:
        flags.append("Engine appears off or RPM not reported.")
    if flags:
        return " ".join(flags)
    # Keep the canned normal text short for the table
    if len(normal) > 78:
        return normal[:75] + "..."
    return normal or "Recorded sample"


def build_report_pdf(payload: dict[str, Any]) -> bytes:
    reading = dict(payload.get("reading") or {})
    simulated = bool(
        payload.get("simulated")
        or reading.get("simulated")
        or reading.get("source") == "simulate"
    )
    generated = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    source = payload.get("source") or reading.get("source") or "unknown"
    sensors = _clean_sensors(reading)
    faults = _clean_faults(payload.get("faults"))
    fault_total = sum(len(v) for v in faults.values())

    supported = reading.get("supported") or reading.get("live") or []
    if isinstance(supported, str):
        supported = [supported]
    supported_keys = [str(k) for k in supported if str(k) in PID_BY_KEY]

    meta = {
        "generated_at": generated,
        "simulated": simulated,
        "car_label": str(payload.get("car_label") or "My car").strip() or "My car",
        "source": source,
        "trip_id": payload.get("trip_id"),
        "notes": (payload.get("notes") or "").strip(),
    }

    pdf = DiagnosticReport(meta)
    pdf.add_page()

    if simulated:
        _note_box(
            pdf,
            "SIMULATED DATA: Values on this page came from the built-in demo, not an ELM327 "
            "connected to a real vehicle. Do not use this report for repairs or inspections.",
            warn=True,
        )

    # ---- Overview ----
    _section_title(pdf, "1. Session overview")
    overview = [
        ("Vehicle label", meta["car_label"]),
        ("Data source", _source_label(str(source), simulated)),
        ("Report type", "Simulated session" if simulated else "Live vehicle scan"),
        ("Trip ID", str(meta["trip_id"]) if meta["trip_id"] is not None else "Not saved as a trip"),
        ("Generated", generated),
        ("Sensors in this snapshot", str(len(sensors))),
        ("Check-engine codes", str(fault_total)),
    ]
    for i, (label, value) in enumerate(overview):
        _kv_row(pdf, label, value, zebra=i % 2 == 0)

    # ---- Sensors ----
    _section_title(pdf, "2. Sensor readings (validated only)")
    if not sensors:
        pdf.set_font("Helvetica", "I", 9)
        pdf.set_text_color(148, 163, 184)
        pdf.multi_cell(
            0,
            5,
            "No validated sensor samples were available. Only values inside realistic OBD ranges are printed.",
        )
    else:
        pdf.set_font("Helvetica", "", 8)
        pdf.set_text_color(100, 116, 139)
        pdf.multi_cell(
            0,
            4,
            "Only PIDs that returned a numeric sample inside a plausible physical range are listed. "
            "Missing sensors were not invented or guessed.",
        )
        pdf.ln(1)

        # Header
        pdf.set_fill_color(15, 23, 42)
        pdf.set_text_color(255, 255, 255)
        pdf.set_font("Helvetica", "B", 8)
        pdf.cell(52, 7, "Sensor", fill=True)
        pdf.cell(16, 7, "PID", fill=True, align="C")
        pdf.cell(28, 7, "Value", fill=True, align="R")
        pdf.cell(82, 7, "Note", fill=True, ln=True)

        for i, (key, val, info) in enumerate(sensors):
            if pdf.get_y() > 260:
                pdf.add_page()
            zebra = i % 2 == 0
            pdf.set_fill_color(248, 250, 252) if zebra else pdf.set_fill_color(255, 255, 255)
            name = f"{info.get('name', key)} ({info.get('unit', '')})".strip()
            note = _range_note(key, val)
            # Measure note height
            pdf.set_font("Helvetica", "", 8)
            # Use fixed row height with truncated note for simplicity/accuracy
            pdf.set_text_color(15, 23, 42)
            pdf.cell(52, 8, _pdf_text(str(info.get("name", key))[:28]), fill=True)
            pdf.set_text_color(100, 116, 139)
            pdf.cell(16, 8, _pdf_text(str(info.get("pid", "-"))), fill=True, align="C")
            pdf.set_text_color(30, 64, 175)
            pdf.set_font("Helvetica", "B", 9)
            unit = _pdf_text(str(info.get("unit", "")).replace(" deg", " deg"))
            pdf.cell(28, 8, _pdf_text(f"{_fmt(key, val)} {unit}".strip()), fill=True, align="R")
            pdf.set_font("Helvetica", "", 7)
            pdf.set_text_color(71, 85, 105)
            pdf.cell(82, 8, _pdf_text(note[:56]), fill=True, ln=True)

        pdf.ln(1)
        pdf.set_font("Helvetica", "I", 7)
        pdf.set_text_color(148, 163, 184)
        pdf.multi_cell(
            0,
            3.8,
            "Notes are typical passenger-car hints from public OBD ranges, not manufacturer specs "
            "and not a pass/fail inspection result.",
        )

        # Full normal hints for each included sensor
        pdf.ln(2)
        pdf.set_font("Helvetica", "B", 8)
        pdf.set_text_color(15, 23, 42)
        pdf.cell(0, 5, "What each reading usually means", ln=True)
        for key, _val, info in sensors:
            pdf.set_font("Helvetica", "B", 8)
            pdf.set_text_color(51, 65, 85)
            pdf.cell(0, 4.5, _pdf_text(f"- {info.get('name')} (PID {info.get('pid')})"), ln=True)
            pdf.set_font("Helvetica", "", 8)
            pdf.set_text_color(100, 116, 139)
            pdf.multi_cell(0, 4, _pdf_text(info.get("normal") or "No additional note."))
            pdf.ln(0.5)

    if supported_keys and not simulated:
        reported = ", ".join(
            PID_BY_KEY[k]["name"] for k in SENSOR_ORDER if k in supported_keys
        )
        if reported:
            pdf.ln(1)
            pdf.set_font("Helvetica", "", 8)
            pdf.set_text_color(100, 116, 139)
            pdf.multi_cell(
                0,
                4,
                "ECU reported support for: " + reported + ". "
                "Support bits only mean the PID may exist - a blank table row means no valid sample was captured.",
            )

    # ---- Faults ----
    _section_title(pdf, "3. Check-engine codes")
    pdf.set_font("Helvetica", "", 8)
    pdf.set_text_color(100, 116, 139)
    pdf.multi_cell(
        0,
        4,
        "Codes are clues from the ECU. They do not name the exact failed part. "
        "Clearing codes does not repair the fault.",
    )
    pdf.ln(1)

    for kind in ("stored", "pending", "permanent"):
        items = faults[kind]
        pdf.set_font("Helvetica", "B", 9)
        pdf.set_text_color(15, 23, 42)
        label = {
            "stored": "Stored (confirmed / freeze-frame related)",
            "pending": "Pending (maturing / intermittent)",
            "permanent": "Permanent (harder to clear on some vehicles)",
        }[kind]
        pdf.cell(0, 6, label, ln=True)
        if not items:
            pdf.set_font("Helvetica", "I", 8)
            pdf.set_text_color(148, 163, 184)
            pdf.cell(0, 5, "None reported by ECU in this snapshot.", ln=True)
            pdf.ln(1)
            continue
        for item in items:
            pdf.set_x(16)
            pdf.set_fill_color(248, 250, 252)
            pdf.set_font("Helvetica", "B", 9)
            pdf.set_text_color(37, 99, 235)
            y_row = pdf.get_y()
            pdf.cell(26, 6.5, _pdf_text(item["code"]), fill=True)
            pdf.set_font("Helvetica", "", 8)
            pdf.set_text_color(51, 65, 85)
            pdf.multi_cell(152, 6.5, _pdf_text(item["meaning"]), fill=True)
            pdf.set_xy(16, max(pdf.get_y(), y_row + 6.5) + 0.8)

    if fault_total == 0:
        pdf.set_font("Helvetica", "", 8)
        pdf.set_text_color(22, 163, 74)
        pdf.cell(0, 5, "No diagnostic trouble codes in this snapshot.", ln=True)

    # ---- Accuracy / notes ----
    pdf.set_x(16)
    _section_title(pdf, "4. Accuracy notes")
    accuracy_lines = [
        "This report only includes values that passed range validation after an OBD response.",
        "It does not invent sensors, averages, or codes that the ECU did not return.",
        "Bluetooth/Serial quality, ignition state, and adapter fit all affect what appears.",
        "TV mirror pages show the host session - generate the PDF from the host for the best snapshot.",
    ]
    if simulated:
        accuracy_lines.insert(
            0,
            "Simulation mode was active: every sensor value is synthetic demo data.",
        )
    for line in accuracy_lines:
        pdf.set_x(16)
        pdf.set_font("Helvetica", "", 8)
        pdf.set_text_color(71, 85, 105)
        pdf.multi_cell(0, 4.2, _pdf_text(f"- {line}"))

    user_note = meta["notes"]
    if user_note:
        pdf.ln(2)
        pdf.set_font("Helvetica", "B", 9)
        pdf.set_text_color(15, 23, 42)
        pdf.cell(0, 5, "Operator notes", ln=True)
        pdf.set_font("Helvetica", "", 8)
        pdf.set_text_color(71, 85, 105)
        pdf.multi_cell(0, 4.5, _pdf_text(user_note))
    else:
        _note_box(
            pdf,
            "No operator notes were added. Re-check live gauges, freeze-frame data, and "
            "a workshop scan tool before replacing parts.",
        )

    _note_box(
        pdf,
        "DISCLAIMER: Car Check is a convenience scan summary for education and screening. "
        "It is not a certified inspection, emissions certificate, or professional diagnosis.",
        warn=True,
    )

    buf = io.BytesIO()
    pdf.output(buf)
    return buf.getvalue()
