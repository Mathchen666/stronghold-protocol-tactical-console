@echo off
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "try { Invoke-WebRequest -Uri 'http://127.0.0.1:8765/api/quit' -UseBasicParsing -TimeoutSec 3 | Out-Null } catch {}"
echo Stop requested.
ping -n 2 127.0.0.1 >nul
