@echo off
chcp 65001 >nul
title Order System Server (keep this window OPEN)
cd /d "%~dp0"

REM ===== 1. Locate Node.js =====
set "NODE=node"
where node >nul 2>nul
if not errorlevel 1 goto run
if exist "E:\Program Files\nodejs\node.exe" (set "NODE=E:\Program Files\nodejs\node.exe" & goto run)
if exist "C:\Program Files\nodejs\node.exe" (set "NODE=C:\Program Files\nodejs\node.exe" & goto run)
echo [ERROR] Node.js not found. Install LTS from: https://nodejs.org/
echo.
pause
exit /b 1

:run
REM ===== 2. Already running? just open the browser =====
netstat -ano -p tcp | findstr ":8080 " | findstr "LISTENING" >nul
if errorlevel 1 goto start
echo System is already running. Opening browser...
start "" "http://localhost:8080/"
ping 127.0.0.1 -n 3 >nul
exit /b 0

:start
REM ===== 3. Start service, then auto open browser after 3s =====
echo Starting service, please wait...
echo Keep this window OPEN while using the system. Closing it stops the server.
echo.
start "" /min powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "Start-Sleep -Seconds 3; Start-Process 'http://localhost:8080/'"
"%NODE%" server.js

echo.
echo Service stopped. If an error is shown above, take a screenshot.
pause