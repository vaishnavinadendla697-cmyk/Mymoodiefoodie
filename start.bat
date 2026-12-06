@echo off
cd /d "%~dp0"
if not exist node_modules call npm install
echo Starting MoodieFoodie (login + OTP + payments)...
start "" http://localhost:3000
node verify-server.js
pause
