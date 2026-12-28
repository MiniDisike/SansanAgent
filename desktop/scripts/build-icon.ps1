param(
  [string]$OutDir = (Join-Path $PSScriptRoot '..\assets')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

# 应用图标 = 总调度台左上角 .mark 的 256px 版：
#   圆角方块锥形渐变（起点 210°、顺时针，色标与 src/console/shell.css 一致）+ 暖白内孔。
# 为了不做成「光盘 / 塑料膜」：内孔做凹陷阴影，整体加顶部柔光、底部暗角和细颗粒。
$size = 256
$bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)

$stopPos = [double[]](0.00, 0.22, 0.50, 0.76, 1.00)
$stopR = [int[]](47, 124, 36, 208, 47)
$stopG = [int[]](106, 84, 160, 144, 106)
$stopB = [int[]](224, 220, 112, 32, 224)

# 外框与内孔几何。
$outerL = 8.0; $outerT = 8.0; $outerW = 240.0; $outerH = 240.0; $outerR = 58.0
$holeL = 80.0; $holeT = 80.0; $holeW = 96.0; $holeH = 96.0; $holeR = 24.0

function RoundedDistance([double]$x, [double]$y, [double]$left, [double]$top, [double]$w, [double]$h, [double]$r) {
  $px = [Math]::Abs($x - ($left + $w / 2)) - ($w / 2 - $r)
  $py = [Math]::Abs($y - ($top + $h / 2)) - ($h / 2 - $r)
  $ox = [Math]::Max($px, 0)
  $oy = [Math]::Max($py, 0)
  return [Math]::Sqrt($ox * $ox + $oy * $oy) + [Math]::Min([Math]::Max($px, $py), 0) - $r
}

function Clamp01([double]$v) {
  if ($v -le 0) { return 0 }
  if ($v -ge 1) { return 1 }
  return $v
}

$center = 128.0
for ($y = 0; $y -lt $size; $y++) {
  for ($x = 0; $x -lt $size; $x++) {
    $fx = $x + 0.5
    $fy = $y + 0.5
    $od = RoundedDistance $fx $fy $outerL $outerT $outerW $outerH $outerR
    $cov = Clamp01 (0.5 - $od)
    if ($cov -le 0) { continue }

    # 锥形渐变。
    $dx = $fx - $center
    $dy = $fy - $center
    $deg = ([Math]::Atan2($dx, -$dy) * 180 / [Math]::PI + 360) % 360
    $t = (($deg - 210 + 720) % 360) / 360
    $i = 0
    while ($i -lt 3 -and $t -gt $stopPos[$i + 1]) { $i++ }
    $f = ($t - $stopPos[$i]) / ($stopPos[$i + 1] - $stopPos[$i])
    $r = $stopR[$i] + ($stopR[$i + 1] - $stopR[$i]) * $f
    $g = $stopG[$i] + ($stopG[$i + 1] - $stopG[$i]) * $f
    $b = $stopB[$i] + ($stopB[$i + 1] - $stopB[$i]) * $f

    # 顶部柔光 + 底部暗角：让色环有厚度而不是平涂。
    $hl = (Clamp01 (1 - ([Math]::Sqrt(($fx - 92) * ($fx - 92) + ($fy - 78) * ($fy - 78)) / 210))) * 0.10
    $vg = (Clamp01 (([Math]::Sqrt(($fx - 128) * ($fx - 128) + ($fy - 150) * ($fy - 150)) / 180) - 0.35)) * 0.12
    $r += (255 - $r) * $hl - $r * $vg
    $g += (255 - $g) * $hl - $g * $vg
    $b += (255 - $b) * $hl - $b * $vg

    # 边缘倒角：上沿提亮、下沿压暗。
    $edge = Clamp01 (1 + $od / 2.5)
    $r += (5 * $edge) * (1 - $fy / $size) - (6 * $edge) * ($fy / $size)
    $g += (5 * $edge) * (1 - $fy / $size) - (6 * $edge) * ($fy / $size)
    $b += (5 * $edge) * (1 - $fy / $size) - (6 * $edge) * ($fy / $size)

    # 内孔：暖白 + 上沿阴影、下沿高光（凹陷感）。
    $hd = RoundedDistance $fx $fy $holeL $holeT $holeW $holeH $holeR
    $icov = Clamp01 (0.5 - $hd)
    if ($icov -gt 0) {
      $rel = Clamp01 (($fy - $holeT) / $holeH)
      $shade = 1 - 0.075 * (1 - $rel) * (1 - $rel) + 0.025 * $rel * $rel
      $ir = 253 * $shade
      $ig = 251 * $shade
      $ib = 246 * $shade
      # 孔沿 3px 的过渡阴影，避免白块直接贴上去。
      $lip = Clamp01 (1 + $hd / 3)
      $ir -= 14 * $lip * (1 - $rel)
      $ig -= 14 * $lip * (1 - $rel)
      $ib -= 14 * $lip * (1 - $rel)
      $r = $r * (1 - $icov) + $ir * $icov
      $g = $g * (1 - $icov) + $ig * $icov
      $b = $b * (1 - $icov) + $ib * $icov
    }

    # 细颗粒：打散塑料膜般的平涂。
    $n = (((($x * 73856093) -bxor ($y * 19349663)) % 7) + 7) % 7 - 3
    $r += $n
    $g += $n
    $b += $n

    $ri = [int][Math]::Max(0, [Math]::Min(255, [Math]::Round($r)))
    $gi = [int][Math]::Max(0, [Math]::Min(255, [Math]::Round($g)))
    $bi = [int][Math]::Max(0, [Math]::Min(255, [Math]::Round($b)))
    $a = [int][Math]::Round(255 * $cov)
    $bmp.SetPixel($x, $y, [System.Drawing.Color]::FromArgb($a, $ri, $gi, $bi))
  }
}

$pngPath = Join-Path $OutDir 'icon.png'
$bmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)

# 多尺寸 ICO（16/24/32/48/64/128/256），任务栏、托盘和安装器都能取到清晰尺寸。
$sizes = @(16, 24, 32, 48, 64, 128, 256)
$frames = @()
foreach ($s in $sizes) {
  $small = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $gr = [System.Drawing.Graphics]::FromImage($small)
  $gr.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $gr.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $gr.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $gr.DrawImage($bmp, 0, 0, $s, $s)
  $gr.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $small.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $frames += , $ms.ToArray()
  $ms.Dispose()
  $small.Dispose()
}

$icoPath = Join-Path $OutDir 'icon.ico'
$fs = [System.IO.File]::Create($icoPath)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([UInt16]0)                 # 保留
$bw.Write([UInt16]1)                 # ICO
$bw.Write([UInt16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $s = $sizes[$i]
  $bytes = $frames[$i]
  $bw.Write([Byte]$(if ($s -ge 256) { 0 } else { $s }))
  $bw.Write([Byte]$(if ($s -ge 256) { 0 } else { $s }))
  $bw.Write([Byte]0)                 # 调色板
  $bw.Write([Byte]0)                 # 保留
  $bw.Write([UInt16]1)               # 平面数
  $bw.Write([UInt16]32)              # 位深
  $bw.Write([UInt32]$bytes.Length)
  $bw.Write([UInt32]$offset)
  $offset += $bytes.Length
}
foreach ($bytes in $frames) { $bw.Write($bytes) }
$bw.Flush()
$bw.Dispose()
$fs.Dispose()
$bmp.Dispose()
Write-Output "icon written: $pngPath ($((Get-Item $pngPath).Length) bytes), $icoPath ($((Get-Item $icoPath).Length) bytes)"

