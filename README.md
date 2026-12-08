# car_check_by_caps

Live OBD-II car dashboard for ELM327 Bluetooth scanners.

- Dark theme card dashboard (speed, RPM, load, temps, throttle, MAF, battery, DTCs)
- Easy Bluetooth connect from Chrome/Edge
- TV mode: connect scanner on phone/laptop, mirror live cards on a TV over the same Wi‑Fi
- Trips saved to SQLite
- Optional read-only MCP server (`mcp_server.py`)

## Run

```bash
py -3 -m pip install -r requirements.txt
py -3 -m uvicorn server:app --host 0.0.0.0 --port 8000
```

Or double-click `run.bat` on Windows.

Open:

- Host (Bluetooth): `http://127.0.0.1:8000`
- TV mirror: `http://<your-lan-ip>:8000/?tv=1` (QR shown on the host page)

## Flow

1. Ignition ON, plug ELM327, close other OBD apps
2. On phone/laptop Chrome → **Connect scanner**
3. On TV browser → open the TV link (same Wi‑Fi)
4. Analyze live cards on the big screen while Bluetooth stays on the host device
