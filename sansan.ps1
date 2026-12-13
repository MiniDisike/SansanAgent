$ErrorActionPreference = "Stop"
$env:SANSAN_HOME = Split-Path -Parent $MyInvocation.MyCommand.Path
$env:OPENCLAW_STATE_DIR = Join-Path $env:SANSAN_HOME "state"
Set-Location $env:SANSAN_HOME
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "SansanCodeAgent needs Node.js 24.16+ (24.x) or 26.1+ (https://nodejs.org)."
}
if (-not (Test-Path (Join-Path $env:SANSAN_HOME "runtime\node_modules"))) {
  Write-Host "First run: installing SansanCodeAgent runtime dependencies..."
  & (Join-Path $env:SANSAN_HOME "setup.cmd")
}
Write-Host "Opening SansanCodeAgent (not a separate 龙虾 install)."
Write-Host "UI: http://127.0.0.1:18789/sansan"
& node (Join-Path $env:SANSAN_HOME "scripts\start.mjs") @args
