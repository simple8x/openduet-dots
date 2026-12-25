@echo off
title OpenDuet Dots v3
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [LOI] Chua cai Node.js LTS (>=18). Tai tai https://nodejs.org
  pause
  exit /b 1
)
node server.js
pause
