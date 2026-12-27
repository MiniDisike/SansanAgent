param(
  [string]$OutDir = (Join-Path $PSScriptRoot '..\assets')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$size = 256
$bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)

function New-RoundPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

# 纸面：呼应界面浅色主题 --paper #fffdfb 与 --line #e4dfd6
$paper = New-RoundPath 10 10 236 236 46
$paperBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#fffdfb'))
$g.FillPath($paperBrush, $paper)
$linePen = New-Object System.Drawing.Pen([System.Drawing.ColorTranslator]::FromHtml('#d9d2c7'), 6)
$g.DrawPath($linePen, $paper)

# 三条错开的竖色条：对应左侧窗口列表里的竖色条与组员错位（PALETTE 琥珀 / 绿 / 青）
function Draw-Strip([int]$x, [int]$y, [int]$w, [int]$h, [string]$hex) {
  $path = New-RoundPath $x $y $w $h 6
  $brush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml($hex))
  $g.FillPath($brush, $path)
}

Draw-Strip 58 70 34 82 '#d97706'
Draw-Strip 111 54 34 128 '#1f8a4c'
Draw-Strip 164 92 34 96 '#0f766e'

$g.Dispose()

$pngPath = Join-Path $OutDir 'icon.png'
$bmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)

# 单条目 256x256 PNG 负载的 ICO（Windows Vista+ 支持）
$pngBytes = [System.IO.File]::ReadAllBytes($pngPath)
$icoPath = Join-Path $OutDir 'icon.ico'
$fs = [System.IO.File]::Create($icoPath)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]1)
$bw.Write([Byte]0)          # 256 宽
$bw.Write([Byte]0)          # 256 高
$bw.Write([Byte]0)          # 调色板
$bw.Write([Byte]0)          # 保留
$bw.Write([UInt16]1)        # 平面数
$bw.Write([UInt16]32)       # 位深
$bw.Write([UInt32]$pngBytes.Length)
$bw.Write([UInt32]22)       # 头 6 + 条目 16
$bw.Write($pngBytes)
$bw.Flush()
$bw.Dispose()
$fs.Dispose()
$bmp.Dispose()
Write-Output "icon written: $pngPath ($((Get-Item $pngPath).Length) bytes), $icoPath ($((Get-Item $icoPath).Length) bytes)"
