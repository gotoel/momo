# Momo installer for Windows.
#
#   irm momo.kingsland.dev/install.ps1 | iex
#
# Downloads the latest release, installs it for the current user (no admin
# needed, adds a Start menu entry and an uninstaller), and starts Momo.
# Running it again updates Momo in place.
#
# Use a different sticker pack (anyone can publish one: a pack.json plus
# images, see the README):
#
#   $env:MOMO_PACK = "https://stickers.example.com"; irm momo.kingsland.dev/install.ps1 | iex
#
# MOMO_PACK=default goes back to Momo's own stickers. Without MOMO_PACK the
# current choice is kept, so updating never changes it.

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue' # Windows PowerShell downloads far faster without the progress bar

    $repo = 'gotoel/momo'
    $url = "https://github.com/$repo/releases/latest/download/momo-windows-x64-setup.exe"

    if (-not [Environment]::Is64BitOperatingSystem) {
        throw 'Momo needs 64-bit Windows.'
    }

    # Sticker pack choice, saved where the app reads it (its data folder).
    $config = Join-Path $env:APPDATA 'dev.kingsland.momo\config.json'
    $pack = "$env:MOMO_PACK".Trim()
    if ($pack -eq 'default') {
        Remove-Item $config -ErrorAction SilentlyContinue
        Write-Host "Using Momo's own stickers."
    } elseif ($pack) {
        if ($pack -notmatch '://') { $pack = "https://$pack" }
        $pack = $pack.TrimEnd('/')
        if ($pack -notmatch '^(https://\S+|http://(localhost|127\.0\.0\.1)([:/]\S*)?)$') {
            throw "MOMO_PACK must be an https:// address (got '$pack')."
        }
        New-Item -ItemType Directory -Force -Path (Split-Path $config) | Out-Null
        # WriteAllText = UTF-8 without a BOM (Windows PowerShell's Set-Content adds one).
        [IO.File]::WriteAllText($config, (@{ packUrl = $pack } | ConvertTo-Json))
        Write-Host "Using stickers from $pack"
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
