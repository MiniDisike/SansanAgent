# 验证标准安装器（release\installer\Sansan-Setup-<version>.exe）：
#   静默安装到临时目录 -> 隔离启动（独立 SANSAN_USER_DATA、端口 19790、无 Gateway）
#   -> CLI（endpoint/status/doctor）-> 结束界面进程后后台仍响应 -> CLI stop
#   -> 静默卸载 -> 程序目录删除、PATH 段与自启项移除、用户数据保留。
# 用法： powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify-installer.ps1 [-SetupPath <exe>] [-KeepTemp]
# 注意：安装/卸载会临时修改 HKCU 的 PATH 与 Run 键，脚本结束会恢复 PATH 快照。

param(
  [string]$SetupPath = '',
  [switch]$KeepTemp
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$pkg = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
if (-not $SetupPath) { $SetupPath = Join-Path $root ("release\installer\Sansan-Setup-" + $pkg.version + ".exe") }
$SetupPath = (Resolve-Path -LiteralPath $SetupPath).Path

$base = Join-Path $env:TEMP 'sansan-verify'
Remove-Item -Recurse -Force $base -ErrorAction SilentlyContinue
$install = Join-Path $base 'app'
$userdata = Join-Path $base 'userdata'
New-Item -ItemType Directory -Force $base | Out-Null

$savedPath = (Get-ItemProperty -Path 'HKCU:\Environment' -Name Path -ErrorAction SilentlyContinue).Path
$results = @()
function Check($name, $ok, $detail = '') {
  $script:results += [pscustomobject]@{ Name = $name; Ok = [bool]$ok }
  $mark = if ($ok) { 'PASS' } else { 'FAIL' }
  Write-Output ("$mark  $name" + $(if ($detail) { "  -> $detail" } else { '' }))
}

$uiProc = $null
try {
  Write-Output ("安装器：" + $SetupPath)

  # 1. 静默安装（显式带上桌面快捷方式与开机自启任务，验证注册表写入）
  # 解压 900MB 时防病毒扫描会短暂锁文件，失败多为瞬时；最多重试 3 次。
  $installLog = Join-Path $base 'install.log'
  $installArgs = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', ("/DIR=" + $install), '/TASKS=desktopicon,autostart', ("/LOG=" + $installLog))
  $p = $null
  foreach ($attempt in 1..3) {
    $p = Start-Process -FilePath $SetupPath -ArgumentList $installArgs -Wait -PassThru
    if ($p.ExitCode -eq 0) { break }
    Write-Output ("第 " + $attempt + " 次安装退出码 " + $p.ExitCode + "，清理后重试")
    if (Test-Path $install) { Remove-Item -Recurse -Force $install -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 3
  }
  if ($p.ExitCode -ne 0 -and (Test-Path $installLog)) {
    Write-Output '---- 安装日志错误行 ----'
    Select-String -Path $installLog -Pattern 'Error|error|Unable|failed|Message box' | Select-Object -First 10 | ForEach-Object { Write-Output $_.Line }
    Write-Output '---- 日志结束 ----'
  }
  Check '静默安装退出码 0' ($p.ExitCode -eq 0) ("exit=" + $p.ExitCode)
  Check 'Sansan.exe 已安装' (Test-Path (Join-Path $install 'Sansan.exe'))
  Check 'CLI 已安装（bin\sansan.cmd）' (Test-Path (Join-Path $install 'bin\sansan.cmd'))
  Check 'daemon 已解包（app.asar.unpacked）' (Test-Path (Join-Path $install 'resources\app.asar.unpacked\daemon\sansan-daemon.js'))
  $pathAfter = (Get-ItemProperty -Path 'HKCU:\Environment' -Name Path).Path
  Check 'bin 已加入用户 PATH' (($pathAfter -split ';') -contains (Join-Path $install 'bin'))
  $runAfter = (Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name Sansan -ErrorAction SilentlyContinue).Sansan
  Check '开机自启已注册（HKCU Run）' ($runAfter -like "*$install*") $runAfter

  # 2. 隔离启动：独立用户数据、独立端口、不启动 Gateway
  $env:SANSAN_USER_DATA = $userdata
  $env:SANSAN_OTHER_AI_PORT = '19790'
  $env:SANSAN_NO_GATEWAY = '1'
  $uiProc = Start-Process -FilePath (Join-Path $install 'Sansan.exe') -ArgumentList '--tray' -PassThru
  $rtFile = Join-Path $userdata 'runtime.json'
  $deadline = (Get-Date).AddSeconds(90)
  while (-not (Test-Path $rtFile) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  Check 'runtime.json 已写出' (Test-Path $rtFile)
  $rt = Get-Content $rtFile -Raw | ConvertFrom-Json
  Check 'Hub 使用隔离端口 19790' ($rt.hubUrl -eq 'http://127.0.0.1:19790') $rt.hubUrl

  # 3. CLI
  $cli = Join-Path $install 'bin\sansan.cmd'
  $ep = ((& $cli endpoint --json) | Out-String) | ConvertFrom-Json
  Check 'CLI endpoint --json' ($ep.ok -eq $true -and $ep.hubUrl -eq 'http://127.0.0.1:19790') $ep.hubUrl
  & $cli status | Out-Null
  Check 'CLI status 退出码 0' ($LASTEXITCODE -eq 0)
  & $cli doctor | Out-Null
  Check 'CLI doctor 退出码 0' ($LASTEXITCODE -eq 0)

  # 4. 只结束界面进程（不连带后台），后台仍响应
  Stop-Process -Id $uiProc.Id -Force
  $uiProc = $null
  Start-Sleep -Seconds 2
  & $cli status | Out-Null
  Check '结束界面进程后后台仍响应' ($LASTEXITCODE -eq 0)

  # 5. 停止后台服务
  & $cli stop | Out-Null
  Check 'CLI stop 退出码 0' ($LASTEXITCODE -eq 0)

  # 6. 静默卸载：程序目录删除，用户数据保留
  $unins = Join-Path $install 'unins000.exe'
  $u = Start-Process -FilePath $unins -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -Wait -PassThru
  Check '静默卸载退出码 0' ($u.ExitCode -eq 0) ("exit=" + $u.ExitCode)
  Start-Sleep -Seconds 2
  Check '程序目录已删除' (-not (Test-Path $install))
  Check '用户数据保留（%APPDATA% 等价目录）' (Test-Path $rtFile)
  $pathFinal = (Get-ItemProperty -Path 'HKCU:\Environment' -Name Path).Path
  Check 'PATH 已移除 bin 段' (-not (($pathFinal -split ';') -contains (Join-Path $install 'bin')))
  $runFinal = (Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name Sansan -ErrorAction SilentlyContinue).Sansan
  Check '自启项已删除' (-not $runFinal)
} finally {
  if ($uiProc -and -not $uiProc.HasExited) { Stop-Process -Id $uiProc.Id -Force -ErrorAction SilentlyContinue }
  $rtFile = Join-Path $userdata 'runtime.json'
  if (Test-Path $rtFile) {
    try {
      $rt = Get-Content $rtFile -Raw | ConvertFrom-Json
      if ($rt.pid -and (Get-Process -Id $rt.pid -ErrorAction SilentlyContinue)) { Stop-Process -Id $rt.pid -Force -ErrorAction SilentlyContinue }
    } catch { }
  }
  $nowPath = (Get-ItemProperty -Path 'HKCU:\Environment' -Name Path -ErrorAction SilentlyContinue).Path
  if ($nowPath -ne $savedPath) {
    Set-ItemProperty -Path 'HKCU:\Environment' -Name Path -Value $savedPath
    Write-Output 'PATH 已恢复到验证前快照'
  }
  if ($KeepTemp) { Write-Output ("保留临时目录：" + $base) } else { Remove-Item -Recurse -Force $base -ErrorAction SilentlyContinue }
}

$failed = @($results | Where-Object { -not $_.Ok })
Write-Output ("{0}/{1} passed" -f ($results.Count - $failed.Count), $results.Count)
if ($failed.Count) { exit 1 }
