param(
  [string]$Action,
  [string]$Proc = "AppleTV",
  [string]$Out = "",
  [int]$Amount = 0,
  [int]$X = 0,
  [int]$Y = 0
)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, UIntPtr e);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
}
"@
[W]::SetProcessDPIAware() | Out-Null

if ($Action -eq "cursor") {
  $c = [System.Windows.Forms.Cursor]::Position
  Write-Output "$($c.X),$($c.Y)"
  exit 0
}

$p = Get-Process -Name $Proc -ErrorAction SilentlyContinue |
     Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { Write-Error "Window not found: $Proc"; exit 1 }

$h = $p.MainWindowHandle
[W]::ShowWindow($h, 9) | Out-Null
[W]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 400

$r = New-Object W+RECT
[W]::GetWindowRect($h, [ref]$r) | Out-Null
$w = $r.R - $r.L
$ht = $r.B - $r.T

switch ($Action) {
  "rect" {
    Write-Output "$($r.L),$($r.T),$w,$ht"
  }
  "capture" {
    $bmp = New-Object System.Drawing.Bitmap $w, $ht
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($r.L, $r.T, 310, 0, $bmp.Size)
    $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose()
    $bmp.Dispose()
    Write-Output "$w,$ht"
  }
  "scrolldown" {
    [W]::SetCursorPos($r.L + [int]($w/2), $r.T + [int]($ht/2)) | Out-Null
    Start-Sleep -Milliseconds 100
    for ($i = 0; $i -lt $Amount; $i++) {
      [W]::mouse_event(0x0800, 0, 0, -120, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 40
    }
  }
  "scrollup" {
    [W]::SetCursorPos($r.L + [int]($w/2), $r.T + [int]($ht/2)) | Out-Null
    Start-Sleep -Milliseconds 100
    for ($i = 0; $i -lt $Amount; $i++) {
      [W]::mouse_event(0x0800, 0, 0, 120, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 40
    }
  }
  "click" {
    [W]::SetCursorPos($X, $Y) | Out-Null
    Start-Sleep -Milliseconds 150
    [W]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [W]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  }
}