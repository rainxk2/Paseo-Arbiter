@echo off
setlocal
cd /d "%~dp0"
node --version >nul 2>nul
if errorlevel 1 goto missing_node
node "%~dp0machinery\setup.mjs" %*
set "setup_exit=%errorlevel%"
echo.
if "%~1"=="" pause
exit /b %setup_exit%

:missing_node
echo Node.js 24 or newer is required. Install Node.js, then run setup.cmd again.
pause
exit /b 1
