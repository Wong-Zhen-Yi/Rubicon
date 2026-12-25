@echo off
setlocal
cd /d "%~dp0"
if errorlevel 1 goto failed

rem IDEs can set this variable; the desktop app needs normal Electron mode.
set "ELECTRON_RUN_AS_NODE="

rem Open the current desktop package from its own folder.
if exist "%~dp0release\gpu\win-unpacked\OpenCutStudio.exe" (
    start "" /d "%~dp0release\gpu\win-unpacked" "%~dp0release\gpu\win-unpacked\OpenCutStudio.exe"
    if errorlevel 1 goto failed
    exit /b 0
)

rem The packaged app opens immediately and does not require Node.js.
if exist "%~dp0release\win-unpacked\OpenCutStudio.exe" (
    start "" /d "%~dp0release\win-unpacked" "%~dp0release\win-unpacked\OpenCutStudio.exe"
    if errorlevel 1 goto failed
    exit /b 0
)

where npm.cmd >nul 2>&1
if errorlevel 1 (
    echo Node.js 22.12 or newer is required to build OpenCutStudio.
    echo Install Node.js, then double-click this launcher again.
    pause
    exit /b 1
)

if not exist "node_modules\electron\package.json" (
    echo Installing OpenCutStudio dependencies...
    call npm.cmd install
    if errorlevel 1 goto failed
)

echo Building and opening OpenCutStudio...
call npm.cmd run electron
if errorlevel 1 goto failed
exit /b 0

:failed
echo.
echo OpenCutStudio could not be opened. See the error above for details.
pause
exit /b 1
