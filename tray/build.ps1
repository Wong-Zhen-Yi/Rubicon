# Builds OpenVideoStream.exe, the Windows tray app, into the project folder.
# Uses the C# compiler that ships with Windows (.NET Framework 4.x), so there is nothing to install.
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$root = Split-Path $here -Parent
$out = Join-Path $root 'OpenVideoStream.exe'
$ico = Join-Path $here 'icon.ico'

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw 'The .NET Framework 4 C# compiler (csc.exe) was not found.' }

$running = Get-Process -Name OpenVideoStream -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $out }
if ($running) { throw 'OpenVideoStream.exe is running. Exit it from the tray icon first, then build again.' }

# The icon is drawn by the same code the app uses for its tray icon.
Add-Type -Path (Join-Path $here 'IconArt.cs') -ReferencedAssemblies System.Drawing
[OpenVideoStream.IconArt]::WriteIco($ico)

& $csc /nologo /target:winexe /optimize+ /codepage:65001 "/out:$out" "/win32icon:$ico" `
  "/resource:$ico,OpenVideoStream.icon.ico" `
  /reference:System.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll `
  (Join-Path $here 'TrayApp.cs') (Join-Path $here 'PairForm.cs') (Join-Path $here 'IconArt.cs')
if ($LASTEXITCODE -ne 0) { throw "Compiling the tray app failed (csc exit code $LASTEXITCODE)." }
Write-Host "Built $out"
