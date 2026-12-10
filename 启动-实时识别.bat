@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "PY="
where py >nul 2>nul
if not errorlevel 1 (
  py -3 -c "import PIL" >nul 2>nul
  if not errorlevel 1 set "PY=py"
)
if not defined PY (
  where python >nul 2>nul
  if not errorlevel 1 (
    python -c "import PIL" >nul 2>nul
    if not errorlevel 1 set "PY=python"
  )
)
if not defined PY (
  echo.
  echo Python 3 + Pillow was not found.
  echo Install Python 3, then run: pip install -r requirements.txt
  echo You can still use the manual mode via 启动-Edge.bat.
  pause
  exit /b 1
)

echo Starting local OCR helper...
if /i "%PY%"=="py" (
  start "" /min py -3 "%~dp0ocr-bridge.py" --no-browser
) else (
  start "" /min python "%~dp0ocr-bridge.py" --no-browser
)
ping -n 3 127.0.0.1 >nul

set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if exist "%EDGE%" (
  start "" "%EDGE%" "%~dp0index.html"
) else (
  start "" "%~dp0index.html"
)
exit /b 0
