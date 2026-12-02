@echo off
cd /d "%~dp0"
where py >nul 2>nul
if errorlevel 1 (
  echo Install Python 3.11 or newer from https://www.python.org/downloads/ and try again.
  pause
  exit /b 1
)
if not exist .venv\Scripts\python.exe py -3 -m venv .venv
if errorlevel 1 goto failed
.venv\Scripts\python.exe -m pip install -r requirements.txt
if errorlevel 1 goto failed
echo.
echo Open http://127.0.0.1:8000 in your browser.
echo Keep this window open while using TrackBattle.
.venv\Scripts\python.exe -m uvicorn server:app --host 127.0.0.1 --port 8000
pause
exit /b
:failed
echo Installation failed. Check Python and your internet connection.
pause
