# Builds Rubicon.exe, the Windows tray app, into the project folder.
# Uses the C# compiler that ships with Windows (.NET Framework 4.x).
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$root = Split-Path $here -Parent
$out = Join-Path $root 'Rubicon.exe'
$ico = Join-Path $here 'icon.ico'

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw 'The .NET Framework 4 C# compiler (csc.exe) was not found.' }

$desktop = Join-Path $root 'desktop'
$electron = Join-Path $desktop 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $electron)) {
    & npm.cmd --prefix $desktop ci --include=dev
    if ($LASTEXITCODE -ne 0) { throw 'Installing the Rubicon desktop dependencies failed.' }
    & npm.cmd --prefix $desktop run install-runtime
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $electron)) { throw 'Installing the Electron runtime failed.' }
}

# A running copy locks Rubicon.exe. Ask it to exit the same way the tray's Exit does (the server stops
# cleanly), then start the new build afterwards so the old one isn't left behind as the running version.
$running = @(Get-Process -Name Rubicon -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $out })
$relaunch = $running.Count -gt 0
if ($relaunch) {
    $exitSignal = $null
    if (-not [System.Threading.EventWaitHandle]::TryOpenExisting('Local\Rubicon.Exit', [ref]$exitSignal)) {
        throw 'Rubicon.exe is running and is too old to be closed automatically. Exit it from the tray icon, then build again.'
    }
    Write-Host 'Closing the running Rubicon.exe...'
    [void]$exitSignal.Set()
    $exitSignal.Dispose()
    # The tray waits up to 12 seconds for the server to stop before it gives up and exits anyway.
    foreach ($p in $running) {
        if (-not $p.WaitForExit(20000)) { throw 'Rubicon.exe did not exit. Exit it from the tray icon, then build again.' }
    }
}

try {
    # The icon is drawn by the same code the app uses for its tray icon.
    Add-Type -Path (Join-Path $here 'IconArt.cs') -ReferencedAssemblies System.Drawing
    [Rubicon.IconArt]::WriteIco($ico)

    & $csc /nologo /target:winexe /optimize+ /codepage:65001 "/out:$out" "/win32icon:$ico" `
      "/resource:$ico,Rubicon.icon.ico" `
      /reference:System.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll `
      (Join-Path $here 'TrayApp.cs') (Join-Path $here 'PairForm.cs') (Join-Path $here 'IconArt.cs')
    if ($LASTEXITCODE -ne 0) { throw "Compiling the tray app failed (csc exit code $LASTEXITCODE)." }
    Write-Host "Built $out"
}
finally {
    # Bring the app back even if the build failed (csc keeps the previous exe when compiling fails).
    if ($relaunch -and (Test-Path $out)) {
        Start-Process -FilePath $out -ArgumentList '--background' -WorkingDirectory $root
        Write-Host 'Started Rubicon.exe in the tray again.'
    }
}
