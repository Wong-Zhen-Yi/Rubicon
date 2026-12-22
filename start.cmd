@echo off
setlocal
rem Starts Rubicon on Windows. Double-click this file or run it from a terminal.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24 or newer is required. Download it from https://nodejs.org
  set "EXIT_CODE=1"
  goto :maybe_pause
)
node src\main.ts %*
set "EXIT_CODE=%ERRORLEVEL%"
if "%EXIT_CODE%"=="0" exit /b 0
:maybe_pause
if "%RUBICON_NO_PAUSE%"=="1" exit /b %EXIT_CODE%
if /i "%CI%"=="true" exit /b %EXIT_CODE%
echo %CMDCMDLINE% | find /i "/c" >nul
if not errorlevel 1 pause
exit /b %EXIT_CODE%
