@echo off
setlocal
cd /d "%~dp0"
call :node_ready
if errorlevel 1 (
  where winget >nul 2>nul
  if errorlevel 1 goto missing_node
  echo Installing or updating Node.js LTS with winget...
  winget upgrade --id OpenJS.NodeJS.LTS --exact --silent --accept-package-agreements --accept-source-agreements
  call :node_ready
  if errorlevel 1 winget install --id OpenJS.NodeJS.LTS --exact --silent --accept-package-agreements --accept-source-agreements
  set "PATH=%ProgramFiles%\nodejs;%LOCALAPPDATA%\Programs\nodejs;%PATH%"
  call :node_ready
  if errorlevel 1 goto missing_node
)
set "skip_app="
for %%A in (%*) do (
  if /I "%%~A"=="--check" set "skip_app=1"
  if /I "%%~A"=="--configure-only" set "skip_app=1"
  if /I "%%~A"=="--help" set "skip_app=1"
)
if not defined skip_app (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-paseo.ps1"
  if errorlevel 1 (
    echo Paseo installation failed. No agent settings were changed.
    pause
    exit /b 1
  )
)
node "%~dp0committee-plugin\setup.mjs" %*
set "setup_exit=%errorlevel%"
if not "%setup_exit%"=="0" goto finish
node "%~dp0memory-plugin\setup.mjs" %*
set "setup_exit=%errorlevel%"
:finish
echo.
if "%~1"=="" pause
exit /b %setup_exit%

:node_ready
for /f "tokens=1 delims=." %%V in ('node -p "process.versions.node" 2^>nul') do if %%V GEQ 24 exit /b 0
exit /b 1

:missing_node
echo Node.js 24 or newer is required. Install it from https://nodejs.org/en/download, then run setup.cmd again.
pause
exit /b 1
