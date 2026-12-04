<#
  capture.ps1 -- the screenshot engine behind the `screenshot` extension.

  Takes a PNG, writes metadata to a JSON file for the Node side to read.

  Two hard rules this file follows:

  1. ASCII ONLY. Windows PowerShell 5.1 reads a .ps1 without a BOM as ANSI, so any
     non-ASCII byte here turns into mojibake and usually eats a quote on the way,
     which shows up as a bogus "Unexpected token" parse error. Chinese text lives
     in ../../skills/screenshot/SKILL.md and in index.ts instead.

  2. Metadata goes to a file, never to stdout. PowerShell's stdout encoding follows
     the console; JSON through a pipe gains a BOM or turns Chinese titles into '?'.
#>
param(
    [string]$Target = 'screen',
    [string]$Window = '',
    [string]$Handle = '',
    [string]$Region = '',
    [string]$Monitor = 'all',
    [string]$Out = '',
    [string]$Result = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Cap the longest edge to match the read tool.
$MaxEdge = 2000

# 'all' (default) or a 1-based screen number; parsed once so the rest compares ints.
$monitorIndex = 0
if ($Monitor -ne 'all' -and $Monitor -match '^\d+$') { $monitorIndex = [int]$Monitor }

if (-not $Result) { throw 'missing -Result (path to the JSON result file)' }
# list only enumerates windows, no image, so -Out is not required.
if (-not $Out -and $Target -ne 'list') { throw 'missing -Out (path to the PNG)' }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public struct PiRect { public int Left, Top, Right, Bottom; }

public delegate bool PiEnumProc(IntPtr hWnd, IntPtr lParam);

public static class PiWin32 {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out PiRect rect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out PiRect pvAttribute, int cbAttribute);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttributeInt(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool EnumWindows(PiEnumProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
}
'@

# Must run before anything reads screen bounds: as a DPI-unaware process this
# script would report scaled-down coordinates and capture a blurry crop.
$dpiBefore = [IntPtr]::Zero
try { $dpiBefore = [PiWin32]::SetThreadDpiAwarenessContext([IntPtr](-4)) } catch { }
if ($dpiBefore -eq [IntPtr]::Zero) {
    try { [void][PiWin32]::SetProcessDPIAware() } catch { }
}

Add-Type -AssemblyName System.Windows.Forms, System.Drawing

function Write-Result {
    param($Payload)
    $dir = Split-Path -Parent $Result
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $json = $Payload | ConvertTo-Json -Depth 6 -Compress
    [System.IO.File]::WriteAllText($Result, $json, (New-Object System.Text.UTF8Encoding($false)))
}

# PrintWindow returns an all-black bitmap for some Chromium/Electron/Terminal windows.
# Two things have to hold or the check lies:
#   - Sample the CONTENT area, not the frame. A window whose chrome rendered and whose body
#     did not (Windows Terminal: bright title bar, black body) would pass as "not blank"
#     and never retry.
#   - Sample densely. A console with a black background and a few text lines lands every
#     one of nine samples on background and reports a false "blank" (measured on Win11).
# Any sample brighter than $BlankLevel counts as real content. Not 0: Windows Terminal's
# default background is #0c0c0c (12,12,12), so a body that was never painted still reads
# 12 and would pass as "has content" against a 0 threshold.
$BlankLevel = 24
$BlankEdge = 64

function Test-Blank {
    param([System.Drawing.Bitmap]$Bitmap)
    $insetX = [int][math]::Floor($Bitmap.Width * 0.06)
    $insetTop = [int][math]::Floor($Bitmap.Height * 0.10)
    $insetBottom = [int][math]::Floor($Bitmap.Height * 0.06)
    $contentW = $Bitmap.Width - $insetX * 2
    $contentH = $Bitmap.Height - $insetTop - $insetBottom
    if ($contentW -lt 1 -or $contentH -lt 1) { return $true }
    # Downscale to a small thumbnail and look at EVERY pixel of it. Point sampling cannot
    # see text: a glyph stroke is about two pixels wide, so a grid of samples lands on
    # background almost every time and calls a console window blank. Downsampling spreads
    # each glyph over a whole cell, which survives the threshold.
    $thumb = New-Object System.Drawing.Bitmap $BlankEdge, $BlankEdge
    $g = [System.Drawing.Graphics]::FromImage($thumb)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear
    $src = New-Object System.Drawing.Rectangle $insetX, $insetTop, $contentW, $contentH
    $dst = New-Object System.Drawing.Rectangle 0, 0, $BlankEdge, $BlankEdge
    $g.DrawImage($Bitmap, $dst, $src, [System.Drawing.GraphicsUnit]::Pixel)
    $g.Dispose()
    try {
        for ($y = 0; $y -lt $BlankEdge; $y++) {
            for ($x = 0; $x -lt $BlankEdge; $x++) {
                $c = $thumb.GetPixel($x, $y)
                if ($c.R -gt $BlankLevel -or $c.G -gt $BlankLevel -or $c.B -gt $BlankLevel) { return $false }
            }
        }
    } finally {
        $thumb.Dispose()
    }
    return $true
}

function Convert-Region {
    param($Desktop, [int]$X, [int]$Y, [int]$Width, [int]$Height)
    [System.Drawing.Rectangle]::new(($Desktop.Left + $X), ($Desktop.Top + $Y), $Width, $Height)
}

# Top-level windows, the way a person means "the windows on screen".
#
# Get-Process's MainWindowHandle only ever reaches ONE window per process and it is
# the handle Windows happened to cache at process-object creation: an app with two
# windows, an Electron utility window, or a dialog owned by a process whose main
# window is hidden are all unreachable by title. Worse, it happily lists windows
# nobody can see (TextInputHost's IME panel shows up as a 2560x1440 "window").
# EnumWindows + IsWindowVisible + DWMWA_CLOAKED is the honest list: visible,
# titled, non-cloaked, real size.
# Windows that pass IsWindowVisible yet nobody would call "a window I can screenshot":
# the desktop shell (Progman/WorkerW paint the wallpaper and icons), the taskbar, and
# WinUI overlays such as the IME panel (class Windows.UI.Core.CoreWindow).
$ShellClasses = @('Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'Windows.UI.Core.CoreWindow')
$WS_EX_TOOLWINDOW = 0x00000080
$WS_EX_NOACTIVATE = 0x08000000

function Get-WindowList {
    $found = New-Object System.Collections.ArrayList
    $callback = [PiEnumProc]{
        param([IntPtr]$hWnd, [IntPtr]$lParam)
        try {
            if (-not [PiWin32]::IsWindowVisible($hWnd)) { return $true }
            $len = [PiWin32]::GetWindowTextLength($hWnd)
            if ($len -le 0) { return $true }
            $sb = New-Object System.Text.StringBuilder ($len + 1)
            [void][PiWin32]::GetWindowText($hWnd, $sb, $sb.Capacity)
            $titleText = $sb.ToString()
            if (-not $titleText) { return $true }
            # Shell / overlay classes: real handles, nothing to photograph.
            $nameBuf = New-Object System.Text.StringBuilder 256
            [void][PiWin32]::GetClassName($hWnd, $nameBuf, 256)
            if ($ShellClasses -contains $nameBuf.ToString()) { return $true }
            # WS_EX_TOOLWINDOW: floating palettes and toolbars. NOACTIVATE: IME panels,
            # tooltips, anything you cannot click into - never a capture target.
            $exStyle = [PiWin32]::GetWindowLong($hWnd, -20)
            if (($exStyle -band $WS_EX_TOOLWINDOW) -ne 0) { return $true }
            if (($exStyle -band $WS_EX_NOACTIVATE) -ne 0) { return $true }
            # DWMWA_CLOAKED (14): UWP apps park hidden windows at real coordinates.
            $cloaked = 0
            try { [void][PiWin32]::DwmGetWindowAttributeInt($hWnd, 14, [ref]$cloaked, 4) } catch { }
            if ($cloaked -ne 0) { return $true }
            $r = New-Object PiRect
            $ok = [PiWin32]::GetWindowRect($hWnd, [ref]$r)
            $w = $(if ($ok) { $r.Right - $r.Left } else { 0 })
            $h = $(if ($ok) { $r.Bottom - $r.Top } else { 0 })
            if ($w -le 0 -or $h -le 0) { return $true }
            $procId = 0
            [void][PiWin32]::GetWindowThreadProcessId($hWnd, [ref]$procId)
            $pname = ''
            try { $pname = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { }
            [void]$found.Add([pscustomobject]@{
                title   = $titleText
                process = $pname
                handle    = [int64]$hWnd
                width     = $w
                height    = $h
                minimized = [PiWin32]::IsIconic($hWnd)
            })
        } catch { }
        return $true
    }
    [void][PiWin32]::EnumWindows($callback, [IntPtr]::Zero)
    return @($found | Sort-Object title)
}

function Save-Shot {
    param([System.Drawing.Bitmap]$Bitmap, [int]$MaxEdge)
    $w = $Bitmap.Width
    $h = $Bitmap.Height
    $long = [Math]::Max($w, $h)
    if ($MaxEdge -gt 0 -and $long -gt $MaxEdge) {
        $scale = $MaxEdge / $long
        $nw = [Math]::Max(1, [int][Math]::Round($w * $scale))
        $nh = [Math]::Max(1, [int][Math]::Round($h * $scale))
        $dst = New-Object System.Drawing.Bitmap $nw, $nh
        $g = [System.Drawing.Graphics]::FromImage($dst)
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.DrawImage($Bitmap, 0, 0, $nw, $nh)
        $g.Dispose()
        $dst.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
        $dst.Dispose()
        return @{ width = $nw; height = $nh; scaled = $true }
    }
    $Bitmap.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
    return @{ width = $w; height = $h; scaled = $false }
}

try {
    if ($Target -eq 'list') {
        $sorted = @(Get-WindowList)
        Write-Result @{ ok = $true; target = 'list'; count = $sorted.Count; windows = $sorted }
        exit 0
    }

    $mode = 'copy'
    $title = ''
    $bitmap = $null
    $desktop = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bounds = $desktop

    if ($Target -eq 'screen') {
        if ($monitorIndex -gt 0) {
            $screens = [System.Windows.Forms.Screen]::AllScreens
            if ($monitorIndex -gt $screens.Count) { throw "only $($screens.Count) screen(s) present, cannot take #$monitorIndex" }
            $bounds = $screens[$monitorIndex - 1].Bounds
        }
        $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
        $g = [System.Drawing.Graphics]::FromImage($bitmap)
        $g.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, (New-Object System.Drawing.Size $bounds.Width, $bounds.Height))
        $g.Dispose()
        $title = $(if ($monitorIndex -gt 0) { "screen #$monitorIndex" } else { 'all screens' })
    }
    elseif ($Target -eq 'region') {
        $parts = @($Region -split '[,\s]+' | Where-Object { $_ -ne '' })
        if ($parts.Count -ne 4) { throw 'region must be "x,y,w,h"' }
        $x = [int]$parts[0]
        $y = [int]$parts[1]
        $rw = [int]$parts[2]
        $rh = [int]$parts[3]
        if ($rw -le 0 -or $rh -le 0) { throw 'region width and height must be > 0' }
        $bounds = Convert-Region -Desktop $desktop -X $x -Y $y -Width $rw -Height $rh
        $bitmap = New-Object System.Drawing.Bitmap $rw, $rh
        $g = [System.Drawing.Graphics]::FromImage($bitmap)
        $g.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, (New-Object System.Drawing.Size $rw, $rh))
        $g.Dispose()
        $title = "region $x,$y ${rw}x${rh}"
    }
    elseif ($Target -eq 'window') {
        $h = [IntPtr]::Zero
        if ($Handle) {
            $h = [IntPtr][int64]$Handle
            if (-not [PiWin32]::IsWindow($h)) { throw "handle $Handle is not a valid window" }
        }
        else {
            if (-not $Window) { throw 'target=window needs either -Window (title substring) or -Handle' }
            # Same enumeration as list: whatever list showed, a title can reach.
            $candidates = @(Get-WindowList |
                Where-Object { $_.title.IndexOf($Window, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
            if ($candidates.Count -eq 0) { throw "no visible window title contains ""$Window""; run target=list first" }
            # A title match must not land on a minimized duplicate when a visible one
            # exists. Minimized windows stay in the list (they are real windows), but
            # they are never a useful title-match winner: capturing them can only fail.
            $available = @($candidates | Where-Object { -not $_.minimized })
            if ($available.Count -eq 0) {
                $names = ($candidates | ForEach-Object { "$($_.title) [handle=$($_.handle)]" }) -join '; '
                throw "all matching windows are minimized; restore one first or pass a handle: $names"
            }
            # Exact title wins; otherwise the shortest match - a title that merely
            # contains the query is usually incidental (a path, a document name).
            $exact = @($available | Where-Object { $_.title -eq $Window })
            if ($exact.Count -gt 0) { $hit = $exact[0] }
            else { $hit = @($available | Sort-Object { $_.title.Length })[0] }
            $h = [IntPtr][int64]$hit.handle
            $title = $hit.title
        }
        if (-not $title) {
            $owner = Get-Process | Where-Object { $_.MainWindowHandle -eq $h } | Select-Object -First 1
            if ($owner) { $title = $owner.MainWindowTitle }
        }
        if ([PiWin32]::IsIconic($h)) { throw "window is minimized, restore it first: $title (handle $([int64]$h))" }

        $r = New-Object PiRect
        if (-not [PiWin32]::GetWindowRect($h, [ref]$r)) { throw 'cannot read window bounds' }
        $raw = [System.Drawing.Rectangle]::FromLTRB($r.Left, $r.Top, $r.Right, $r.Bottom)
        if ($raw.Width -le 0 -or $raw.Height -le 0) { throw 'window has zero size' }
        $bounds = $raw

        # DWMWA_EXTENDED_FRAME_BOUNDS (9) excludes the invisible resize border.
        # PrintWindow paints the full window, so crop the rendered pixels to match.
        $dwmOk = $false
        try { $dwmOk = ([PiWin32]::DwmGetWindowAttribute($h, 9, [ref]$r, 16) -eq 0) } catch { }
        if ($dwmOk) {
            $frame = [System.Drawing.Rectangle]::FromLTRB($r.Left, $r.Top, $r.Right, $r.Bottom)
            if ($frame.Width -gt 0 -and $frame.Height -gt 0 -and $raw.Contains($frame)) {
                $bounds = $frame
            }
        }

        $bitmap = New-Object System.Drawing.Bitmap $raw.Width, $raw.Height
        $g = [System.Drawing.Graphics]::FromImage($bitmap)
        $hdc = $g.GetHdc()
        $printed = $false
        try { $printed = [PiWin32]::PrintWindow($h, $hdc, 2) } catch { $printed = $false }
        $g.ReleaseHdc($hdc)
        $g.Dispose()

        if ($printed -and $bounds -ne $raw) {
            $crop = [System.Drawing.Rectangle]::new(($bounds.Left - $raw.Left), ($bounds.Top - $raw.Top), $bounds.Width, $bounds.Height)
            $trimmed = $bitmap.Clone($crop, $bitmap.PixelFormat)
            $bitmap.Dispose()
            $bitmap = $trimmed
        }
        if (-not $printed -or (Test-Blank $bitmap)) {
            # Fallback: whatever is on screen inside the window rect (occluders included).
            $bitmap.Dispose()
            $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
            $g = [System.Drawing.Graphics]::FromImage($bitmap)
            $g.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, (New-Object System.Drawing.Size $bounds.Width, $bounds.Height))
            $g.Dispose()
            $mode = 'copy'
        }
        else {
            $mode = 'printwindow'
        }
    }
    else {
        throw "unknown target: $Target (screen / window / region / list)"
    }

    $dir = Split-Path -Parent $Out
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }

    $size = Save-Shot -Bitmap $bitmap -MaxEdge $MaxEdge
    # Sample the blank check on the scaled bitmap too: downscaling cannot brighten a
    # black image. If the window capture fell back to a screen grab and is STILL black,
    # the content never reaches GDI at all (terminals, Electron, GPU-composited
    # surfaces). The caller needs to know that instead of guessing over a black PNG.
    $blank = Test-Blank $bitmap
    $bitmap.Dispose()

    Write-Result @{
        ok     = $true
        target = $Target
        path   = (Resolve-Path -LiteralPath $Out).Path
        width  = $size.width
        height = $size.height
        scaled = $size.scaled
        capture_rect = @{
            x = $bounds.Left - $desktop.Left
            y = $bounds.Top - $desktop.Top
            width = $bounds.Width
            height = $bounds.Height
        }
        desktop_origin = @{ x = $desktop.Left; y = $desktop.Top }
        bytes  = (Get-Item -LiteralPath $Out).Length
        mode   = $mode
        blank  = $blank
        title  = $title
    }
    exit 0
}
catch {
    $msg = $_.Exception.Message
    try {
        Write-Result @{ ok = $false; target = $Target; error = $msg }
    }
    catch {
        [Console]::Error.WriteLine($msg)
    }
    exit 1
}
