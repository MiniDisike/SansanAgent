@echo off
rem sansan CLI: prefer the bundled Node runtime; fall back to system node in dev.
setlocal
set "SANSAN_BIN=%~dp0"
if exist "%SANSAN_BIN%..\resources\node\node.exe" (
  "%SANSAN_BIN%..\resources\node\node.exe" "%SANSAN_BIN%sansan-cli.js" %*
) else (
  node "%SANSAN_BIN%sansan-cli.js" %*
)
endlocal & exit /b %ERRORLEVEL%
