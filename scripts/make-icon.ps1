# Generates the application icon (build/icon.ico) without any extra tooling.
#
# Draws the icon with System.Drawing, renders every size that Windows asks
# for and packs them into a single multi-resolution .ico file.
#
# Usage: powershell -ExecutionPolicy Bypass -File scripts/make-icon.ps1

param(
    [string]$OutputPath = (Join-Path $PSScriptRoot '..\build\icon.ico')
)

Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'

$background = [System.Drawing.Color]::FromArgb(255, 15, 18, 22)
$accent = [System.Drawing.Color]::FromArgb(255, 47, 129, 247)
$foreground = [System.Drawing.Color]::FromArgb(255, 255, 255, 255)

function New-RoundedPath {
    param([System.Drawing.RectangleF] $Rect, [single] $Radius)

    $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
    $diameter = $Radius * 2
    $path.AddArc($Rect.X, $Rect.Y, $diameter, $diameter, 180, 90)
    $path.AddArc(($Rect.Right - $diameter), $Rect.Y, $diameter, $diameter, 270, 90)
    $path.AddArc(($Rect.Right - $diameter), ($Rect.Bottom - $diameter), $diameter, $diameter, 0, 90)
    $path.AddArc($Rect.X, ($Rect.Bottom - $diameter), $diameter, $diameter, 90, 90)
    $path.CloseFigure()
    return $path
}

function New-IconBitmap {
    param([int] $Size)

    $size = [single]$Size
    $bitmap = [System.Drawing.Bitmap]::new($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.Clear([System.Drawing.Color]::Transparent)

    $inset = [single]($size * 0.06)
    $side = [single]($size - (2 * $inset))
    $radius = [single]($size * 0.22)

    $box = [System.Drawing.RectangleF]::new($inset, $inset, $side, $side)

    $backgroundBrush = [System.Drawing.SolidBrush]::new($background)
    $graphics.FillPath($backgroundBrush, (New-RoundedPath -Rect $box -Radius $radius))

    # Accent band along the bottom, reminiscent of a progress bar.
    $bandHeight = [single]($size * 0.10)
    $band = [System.Drawing.RectangleF]::new($inset, [single]($box.Bottom - $bandHeight), $side, $bandHeight)
    $accentBrush = [System.Drawing.SolidBrush]::new($accent)
    $graphics.FillPath($accentBrush, (New-RoundedPath -Rect $band -Radius ([single]($radius / 2))))

    # Download arrow.
    $arrowBrush = [System.Drawing.SolidBrush]::new($foreground)
    $centre = [single]($size * 0.5)
    $stemWidth = [single]($size * 0.14)
    $stemTop = [single]($size * 0.22)
    $stemBottom = [single]($size * 0.60)
    $headHalf = [single]($size * 0.26)
    $headTop = [single]($size * 0.44)

    $graphics.FillRectangle($arrowBrush, [single]($centre - ($stemWidth / 2)), $stemTop, $stemWidth, [single]($stemBottom - $stemTop))

    $head = [System.Drawing.PointF[]]::new(3)
    $head[0] = [System.Drawing.PointF]::new($centre, $stemTop)
    $head[1] = [System.Drawing.PointF]::new([single]($centre + $headHalf), $headTop)
    $head[2] = [System.Drawing.PointF]::new([single]($centre - $headHalf), $headTop)
    $graphics.FillPolygon($arrowBrush, $head)

    $graphics.Dispose()
    $backgroundBrush.Dispose()
    $accentBrush.Dispose()
    $arrowBrush.Dispose()

    return $bitmap
}

$sizes = @(16, 24, 32, 48, 64, 128, 256)
$images = @()

# Convert a bitmap into the DIB payload that an .ico entry expects:
# a BITMAPINFOHEADER, a bottom-up 32bpp BGRA XOR bitmap and a 1bpp AND mask.
function ConvertTo-IconDib {
    param([System.Drawing.Bitmap] $Bitmap)

    $width = $Bitmap.Width
    $height = $Bitmap.Height

    $xor = New-Object byte[] ($width * $height * 4)
    $offset = 0
    # ICO stores the XOR bitmap bottom-up.
    for ($y = $height - 1; $y -ge 0; $y--) {
        for ($x = 0; $x -lt $width; $x++) {
            $pixel = $Bitmap.GetPixel($x, $y)
            $xor[$offset] = $pixel.B
            $xor[$offset + 1] = $pixel.G
            $xor[$offset + 2] = $pixel.R
            $xor[$offset + 3] = $pixel.A
            $offset += 4
        }
    }

    # The AND mask is unused for 32bpp icons but must still be present.
    $maskStride = [int]([Math]::Floor(($width + 31) / 32) * 4)
    $mask = New-Object byte[] ($maskStride * $height)

    $header = New-Object byte[] 40
    [void][BitConverter]::GetBytes([int]40).CopyTo($header, 0)
    [void][BitConverter]::GetBytes([int]$width).CopyTo($header, 4)
    [void][BitConverter]::GetBytes([int]($height * 2)).CopyTo($header, 8)
    [void][BitConverter]::GetBytes([int]1).CopyTo($header, 12)
    [void][BitConverter]::GetBytes([int]32).CopyTo($header, 14)
    [void][BitConverter]::GetBytes([int]0).CopyTo($header, 16)
    [void][BitConverter]::GetBytes([int]($xor.Length + $mask.Length)).CopyTo($header, 20)

    $dib = New-Object byte[] (40 + $xor.Length + $mask.Length)
    $header.CopyTo($dib, 0)
    $xor.CopyTo($dib, 40)
    $mask.CopyTo($dib, 40 + $xor.Length)

    # The comma prevents PowerShell from unrolling the byte array.
    return ,$dib
}

foreach ($size in $sizes) {
    $bitmap = New-IconBitmap -Size $size
    $images += , @{ Size = $size; Data = (ConvertTo-IconDib -Bitmap $bitmap) }
    $bitmap.Dispose()
}

$output = [System.IO.Path]::GetFullPath($OutputPath)
$directory = [System.IO.Path]::GetDirectoryName($output)
if (-not (Test-Path $directory)) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }

$fileStream = [System.IO.File]::Create($output)
$writer = [System.IO.BinaryWriter]::new($fileStream)

# ICONDIR
$writer.Write([UInt16]0)      # reserved
$writer.Write([UInt16]1)      # type: icon
$writer.Write([UInt16]$images.Count)

$offset = 6 + (16 * $images.Count)
foreach ($image in $images) {
    $dimension = if ($image.Size -ge 256) { 0 } else { $image.Size }
    $writer.Write([Byte]$dimension)
    $writer.Write([Byte]$dimension)
    $writer.Write([Byte]0)     # palette size
    $writer.Write([Byte]0)     # reserved
    $writer.Write([UInt16]1)   # colour planes
    $writer.Write([UInt16]32)  # bits per pixel
    $writer.Write([UInt32]$image.Data.Length)
    $writer.Write([UInt32]$offset)
    $offset += $image.Data.Length
}

foreach ($image in $images) {
    $writer.Write($image.Data)
}

$writer.Flush()
$writer.Dispose()
$fileStream.Dispose()

Write-Output "Icon written to $output ($((Get-Item $output).Length) bytes, $($images.Count) sizes)"
