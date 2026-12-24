@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js 20 or newer is required: https://nodejs.org/
  echo.
  pause
  exit /b 1
)

title YuanPian - Douyin Downloader
node "%~dp0src\server.js" --open
if errorlevel 1 (
  echo.
  echo Failed to start. See the error above.
  pause
)
