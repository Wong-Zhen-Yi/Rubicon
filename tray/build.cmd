@echo off
rem Builds OpenVideoStream.exe (the Windows tray app). Double-click this file or run it from a terminal.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build.ps1"
if errorlevel 1 (
  pause
  exit /b 1
)
