@echo off
cd /d "%~dp0"
echo Starting Car Check on http://0.0.0.0:8000 (LAN + TV ready)
py -3 -m uvicorn server:app --host 0.0.0.0 --port 8000
pause
