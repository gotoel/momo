# Momo installer for Windows.
#
#   irm momo.kingsland.dev/install.ps1 | iex
#
# Downloads the latest release, installs it for the current user (no admin
# needed, adds a Start menu entry and an uninstaller), and starts Momo.
# Running it again updates Momo in place.

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue' # Windows PowerShell downloads far faster without the progress bar

    $repo = 'gotoel/momo'
    $url = "https://github.com/$repo/releases/latest/download/momo-windows-x64-setup.exe"

    if (-not [Environment]::Is64BitOperatingSystem) {
        throw 'Momo needs 64-bit Windows.'
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    Write-Host 'Downloading Momo...'
    $setup = Join-Path ([IO.Path]::GetTempPath()) 'momo-setup.exe'
    Invoke-WebRequest -Uri $url -OutFile $setup -UseBasicParsing

    # Updating: close the running copy so its files can be replaced.
    Get-Process -Name momo -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Milliseconds 300

    Write-Host 'Installing...'
    $p = Start-Process -FilePath $setup -ArgumentList '/S' -Wait -PassThru
    Remove-Item $setup -ErrorAction SilentlyContinue
    if ($p.ExitCode -ne 0) {
        throw "The installer failed (exit code $($p.ExitCode))."
    }

    $dir = Join-Path $env:LOCALAPPDATA 'Momo'
    $exe = Get-ChildItem -Path $dir -Filter '*.exe' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notmatch 'uninstall' } |
        Select-Object -First 1
    if (-not $exe) {
        throw "Momo was installed, but couldn't be found in $dir."
    }

    Start-Process -FilePath $exe.FullName
    Write-Host ''
    Write-Host 'Momo is on your screen. Drag her anywhere, scroll to resize, click to swap.'
    Write-Host 'Right-click her (or the tray icon) for options. Uninstall from Windows Settings > Apps.'
}
