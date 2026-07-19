@echo off
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed.
  echo Download LTS from https://nodejs.org and run this again.
  pause
  exit /b 1
)

if not exist "node_modules\viem" (
  echo First run — installing dependencies...
  call npm install
  echo.
)

node bin\airdrop.mjs %*
echo.
pause
