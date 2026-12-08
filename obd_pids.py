"""Standard OBD-II Mode 01 PIDs and plain-English normals."""

from __future__ import annotations

# pid: (name, unit, formula_key, normal_hint, chart_color)
PIDS: dict[str, dict] = {
    "0C": {
        "key": "rpm",
        "name": "Engine RPM",
        "unit": "rpm",
        "normal": "Idle is usually 600–900. Above ~4500 under load may be hard driving.",
        "color": "#e85d04",
    },
    "0D": {
        "key": "speed",
        "name": "Vehicle Speed",
        "unit": "km/h",
        "normal": "Matches road speed. 0 when parked; spikes with acceleration.",
        "color": "#0077b6",
    },
    "04": {
        "key": "engine_load",
        "name": "Engine Load",
        "unit": "%",
        "normal": "Idle often 15–30%. High load climbing hills or accelerating is expected.",
        "color": "#9b2226",
    },
    "05": {
        "key": "coolant_temp",
        "name": "Coolant Temp",
        "unit": "°C",
        "normal": "Warm engine typically 85–105°C. Over ~110°C needs attention.",
        "color": "#d00000",
    },
    "11": {
        "key": "throttle",
        "name": "Throttle Position",
        "unit": "%",
        "normal": "Idle near 0–15%. Climbs as you press the pedal.",
        "color": "#2a9d8f",
    },
    "0F": {
        "key": "intake_temp",
        "name": "Intake Air Temp",
        "unit": "°C",
        "normal": "Near outside air temp when cold; higher after heat soak.",
        "color": "#457b9d",
    },
    "10": {
        "key": "maf",
        "name": "Air Flow (MAF)",
        "unit": "g/s",
        "normal": "Rises with RPM and load. Near 0–5 g/s at idle on many cars.",
        "color": "#6a4c93",
    },
    "42": {
        "key": "battery",
        "name": "Battery Voltage",
        "unit": "V",
        "normal": "Running engine usually 13.5–14.7 V. Below ~12.2 V at idle is weak.",
        "color": "#2d6a4f",
    },
    "0B": {
        "key": "map",
        "name": "Manifold Pressure",
        "unit": "kPa",
        "normal": "Vacuum at idle; rises toward atmospheric under load.",
        "color": "#bc6c25",
    },
    "2F": {
        "key": "fuel_level",
        "name": "Fuel Level",
        "unit": "%",
        "normal": "Tank percentage if supported. Many cars hide this behind OEM PIDs.",
        "color": "#1d3557",
    },
}

# Mode 01 supported-PID bitmaps
SUPPORT_PIDS = ("00", "20", "40", "60", "80", "A0")


def decode_pid(pid: str, a: int, b: int = 0) -> float | None:
    pid = pid.upper()
    if pid == "0C":  # RPM
        return ((a * 256) + b) / 4.0
    if pid == "0D":  # Speed
        return float(a)
    if pid == "04":  # Engine load
        return a * 100.0 / 255.0
    if pid == "05":  # Coolant
        return float(a) - 40.0
    if pid == "11":  # Throttle
        return a * 100.0 / 255.0
    if pid == "0F":  # Intake air
        return float(a) - 40.0
    if pid == "10":  # MAF
        return ((a * 256) + b) / 100.0
    if pid == "42":  # Control module voltage
        return ((a * 256) + b) / 1000.0
    if pid == "0B":  # MAP
        return float(a)
    if pid == "2F":  # Fuel level
        return a * 100.0 / 255.0
    return None


def parse_support_bits(data_bytes: list[int]) -> set[str]:
    """Parse 4 support bytes into set of PID hex strings relative to base."""
    supported: set[str] = set()
    for i, byte in enumerate(data_bytes[:4]):
        for bit in range(8):
            if byte & (1 << (7 - bit)):
                supported.add(f"{(i * 8) + bit + 1:02X}")
    return supported


# Common DTC explanations (expandable)
DTC_MEANINGS: dict[str, str] = {
    "P0300": "Random/multiple cylinder misfire. Check plugs, coils, fuel, vacuum leaks.",
    "P0301": "Cylinder 1 misfire. Ignition coil, spark plug, or injector on cyl 1.",
    "P0302": "Cylinder 2 misfire. Ignition coil, spark plug, or injector on cyl 2.",
    "P0303": "Cylinder 3 misfire. Ignition coil, spark plug, or injector on cyl 3.",
    "P0304": "Cylinder 4 misfire. Ignition coil, spark plug, or injector on cyl 4.",
    "P0171": "System too lean (Bank 1). Vacuum leak, MAF, or low fuel pressure.",
    "P0172": "System too rich (Bank 1). Dirty MAF, leaking injector, or fuel pressure.",
    "P0420": "Catalyst efficiency below threshold (Bank 1). Aging cat or O2 sensors.",
    "P0430": "Catalyst efficiency below threshold (Bank 2). Aging cat or O2 sensors.",
    "P0128": "Coolant thermostat below regulating temperature. Stuck-open thermostat.",
    "P0401": "EGR insufficient flow. Clogged EGR passages or faulty EGR valve.",
    "P0442": "EVAP small leak. Check gas cap first, then EVAP hoses.",
    "P0455": "EVAP large leak. Loose/missing gas cap or cracked EVAP hose.",
    "P0507": "Idle control system RPM higher than expected. Vacuum leak or IAC.",
    "P0113": "Intake air temperature sensor circuit high. Bad IAT sensor or wiring.",
    "P0118": "Engine coolant temperature sensor circuit high. Bad ECT or wiring.",
    "P0135": "O2 sensor heater circuit (Bank 1 Sensor 1). Heater or fuse issue.",
    "P0141": "O2 sensor heater circuit (Bank 1 Sensor 2). Heater or fuse issue.",
    "P0325": "Knock sensor circuit. Sensor, wiring, or engine knock.",
    "P0500": "Vehicle speed sensor malfunction. VSS, ABS sensor, or wiring.",
    "P0700": "Transmission control system fault. Check TCM-specific codes next.",
    "P0101": "MAF sensor range/performance. Dirty MAF or intake leak.",
    "P0102": "MAF sensor circuit low. Unplugged/dirty MAF or wiring.",
    "P0122": "Throttle position sensor circuit low. TPS or wiring.",
    "P0335": "Crankshaft position sensor circuit. Sensor or wiring — may cause no-start.",
    "P0340": "Camshaft position sensor circuit. Sensor or timing-related wiring.",
    "U0100": "Lost communication with ECM/PCM. Wiring, module power, or bus fault.",
}


def explain_dtc(code: str) -> str:
    code = code.strip().upper()
    if code in DTC_MEANINGS:
        return DTC_MEANINGS[code]
    prefix = code[:1] if code else ""
    system = {
        "P": "Powertrain (engine/transmission)",
        "C": "Chassis",
        "B": "Body",
        "U": "Network/communication",
    }.get(prefix, "Unknown system")
    return f"{system} code {code}. Treat as a clue — confirm with a mechanic before replacing parts."


def decode_dtc_bytes(a: int, b: int) -> str | None:
    if a == 0 and b == 0:
        return None
    first = (a & 0xC0) >> 6
    letter = "PCBU"[first]
    d1 = (a & 0x30) >> 4
    d2 = a & 0x0F
    d3 = (b & 0xF0) >> 4
    d4 = b & 0x0F
    return f"{letter}{d1:X}{d2:X}{d3:X}{d4:X}"
