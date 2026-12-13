@echo off
setlocal
set "SANSAN_HOME=%~dp0"
if "%SANSAN_HOME:~-1%"=="\" set "SANSAN_HOME=%SANSAN_HOME:~0,-1%"
cd /d "%SANSAN_HOME%"
rem This embedded runtime supports Node 24.16+ (24.x) or 26.1+; Node 22/25 will not start.
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit((a===24&&b>=16)||(a===26&&b>=1)||a>26?0:1)" >nul 2>&1
if errorlevel 1 if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit((a===24&&b>=16)||(a===26&&b>=1)||a>26?0:1)" >nul 2>&1
if errorlevel 1 (
  echo.
  echo SansanCodeAgent needs Node.js 24.16+ or 26.1+ ^(Node 22 is too old for this runtime^).
  echo Current node:
  node -v
  echo Install Node 26 from https://nodejs.org and run setup.cmd again.
  pause
  exit /b 1
)
where npm >nul 2>&1
if errorlevel 1 (
  echo SansanCodeAgent setup needs Node.js / npm.
  pause
  exit /b 1
)
echo Installing embedded Gateway runtime dependencies...
cd /d "%SANSAN_HOME%\runtime"
call npm.cmd install --omit=dev --legacy-peer-deps --no-audit --no-fund
if errorlevel 1 (
  echo.
  echo Runtime dependency install failed ^(npm error is shown above^).
  pause
  exit /b 1
)
echo Installing product modules ^(typebox^)...
cd /d "%SANSAN_HOME%\product\occupancy"
call npm.cmd install --omit=dev --no-audit --no-fund
if errorlevel 1 (
  echo.
  echo Installing product\occupancy failed ^(npm error is shown above^).
  pause
  exit /b 1
)
cd /d "%SANSAN_HOME%\product\task-warden"
call npm.cmd install --omit=dev --no-audit --no-fund
if errorlevel 1 (
  echo.
  echo Installing product\task-warden failed ^(npm error is shown above^).
  pause
  exit /b 1
)
cd /d "%SANSAN_HOME%\product\roles"
call npm.cmd install --omit=dev --no-audit --no-fund
if errorlevel 1 (
  echo.
  echo Installing product\roles failed ^(npm error is shown above^).
  pause
  exit /b 1
)
cd /d "%SANSAN_HOME%"
echo Setup done. Run sansan.cmd to start SansanCodeAgent.
