# 生成应用图标 app/assets/causeway.ico（深色圆角底 + 强调色 ">_" 字形），
# 同时导出 128px 的 appicon.png 供 make-icons.py 缩放成 Tauri 所需的多档 PNG。
# 用法：powershell -ExecutionPolicy Bypass -File app\tools\make-icon.ps1 -Out app\assets\causeway.ico
param(
    [string]$Out = (Join-Path (Split-Path -Parent $PSScriptRoot) "assets\causeway.ico")
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

$sizes = @(16, 24, 32, 48, 64, 128, 256)
$background = [System.Drawing.Color]::FromArgb(255, 0x1c, 0x1f, 0x26)
$accent = [System.Drawing.Color]::FromArgb(255, 0x5a, 0xa0, 0xff)

function New-RoundedPath([System.Drawing.RectangleF]$rect, [float]$radius) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $radius * 2
    $path.AddArc($rect.X, $rect.Y, $d, $d, 180, 90)
    $path.AddArc($rect.Right - $d, $rect.Y, $d, $d, 270, 90)
    $path.AddArc($rect.Right - $d, $rect.Bottom - $d, $d, $d, 0, 90)
    $path.AddArc($rect.X, $rect.Bottom - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function New-IconBitmap([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.Clear([System.Drawing.Color]::Transparent)

    $inset = [float]($size * 0.03)
    $rect = New-Object System.Drawing.RectangleF $inset, $inset, ($size - 2 * $inset), ($size - 2 * $inset)
    $path = New-RoundedPath $rect ([float]($size * 0.22))

    $fill = New-Object System.Drawing.SolidBrush $background
    $g.FillPath($fill, $path)
    $fill.Dispose()

    if ($size -ge 32) {
        $edge = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(90, 0x5a, 0xa0, 0xff)), ([float][Math]::Max(1, $size * 0.02))
        $g.DrawPath($edge, $path)
        $edge.Dispose()
    }

    $text = ">_"
    $family = "Consolas"
    $style = [System.Drawing.FontStyle]::Bold
    $emSize = [float]($size * 0.42)
    $font = New-Object System.Drawing.Font $family, $emSize, $style, ([System.Drawing.GraphicsUnit]::Pixel)
    $format = New-Object System.Drawing.StringFormat
    $format.Alignment = [System.Drawing.StringAlignment]::Center
    $format.LineAlignment = [System.Drawing.StringAlignment]::Center
    $brush = New-Object System.Drawing.SolidBrush $accent
    $textRect = New-Object System.Drawing.RectangleF 0, ([float]($size * 0.02)), $size, $size
    $g.DrawString($text, $font, $brush, $textRect, $format)
    $brush.Dispose()
    $font.Dispose()
    $format.Dispose()
    $g.Dispose()

    return $bmp
}

$blobs = New-Object System.Collections.Generic.List[byte[]]
$pngForQt = $null
foreach ($size in $sizes) {
    $bmp = New-IconBitmap $size
    $stream = New-Object System.IO.MemoryStream
    $bmp.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    $blobs.Add($stream.ToArray())
    if ($size -eq 128) { $pngForQt = $stream.ToArray() }
    $stream.Dispose()
    $bmp.Dispose()
}

$outStream = New-Object System.IO.MemoryStream
$writer = New-Object System.IO.BinaryWriter $outStream
$writer.Write([uint16]0)
$writer.Write([uint16]1)
$writer.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; ++$i) {
    $size = $sizes[$i]
    $dim = if ($size -ge 256) { 0 } else { $size }
    $writer.Write([byte]$dim)
    $writer.Write([byte]$dim)
    $writer.Write([byte]0)
    $writer.Write([byte]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]32)
    $writer.Write([uint32]$blobs[$i].Length)
    $writer.Write([uint32]$offset)
    $offset += $blobs[$i].Length
}
foreach ($blob in $blobs) { $writer.Write($blob) }
$writer.Flush()
[System.IO.File]::WriteAllBytes($Out, $outStream.ToArray())
$writer.Dispose()
$outStream.Dispose()

Write-Output ("icon written: {0} ({1:N1} KB, sizes {2})" -f $Out, ((Get-Item -LiteralPath $Out).Length / 1KB), ($sizes -join "/"))

if ($pngForQt) {
    $qtPng = Join-Path (Split-Path -Parent $Out) "appicon.png"
    [System.IO.File]::WriteAllBytes($qtPng, $pngForQt)
    Write-Output ("appicon written: {0}" -f $qtPng)
}
