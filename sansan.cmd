@echo off
setlocal
set "SANSAN_HOME=%~dp0"
if "%SANSAN_HOME:~-1%"=="\" set "SANSAN_HOME=%SANSAN_HOME:~0,-1%"
set "OPENCLAW_STATE_DIR=%SANSAN_HOME%\state"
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
  echo Install Node 26 from https://nodejs.org and run sansan.cmd again.
  pause
  exit /b 1
)
where node >nul 2>&1
if errorlevel 1 (
  echo SansanCodeAgent needs Node.js 26 ^(https://nodejs.org^).
  pause
  exit /b 1
)
if not exist "%SANSAN_HOME%\runtime\node_modules\" (
  echo First run: installing SansanCodeAgent runtime dependencies...
  call "%SANSAN_HOME%\setup.cmd"
  if errorlevel 1 exit /b 1
)
echo Opening SansanCodeAgent ^(not a separate 龙虾 install^).
echo UI: http://127.0.0.1:18789/sansan
node "%SANSAN_HOME%\scripts\start.mjs" %*
if errorlevel 1 (
  echo.
  echo SansanCodeAgent exited with an error ^(details above^).
  pause
)
