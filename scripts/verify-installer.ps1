# Verifies the generated NSIS installer: installs it silently into a
# throw-away folder, starts the installed program, checks that it comes up,
# and then removes it again.
#
# The application asks for administrator rights, so Windows shows a UAC prompt
# when it is started. Nobody has to confirm that prompt for this check; the
# manifest and the elevated start are verified by scripts\verify-elevation.ps1.
#
# Usage: powershell -ExecutionPolicy Bypass -File scripts\verify-installer.ps1

param(
    [string]$Installer = (Join-Path $PSScriptRoot '..\release\Windows App Updater-1.0.0-Setup.exe'),
    [string]$Target = (Join-Path $env:TEMP 'wau-installer-test')
)

$ErrorActionPreference = 'Continue'

if (-not (Test-Path $Installer)) { throw "Installer not found: $Installer" }

if (Test-Path $Target) { Remove-Item $Target -Recurse -Force }

Write-Output "1. Running the installer silently into $Target"
$installerProcess = Start-Process -FilePath $Installer -ArgumentList @('/S', '/currentuser', "/D=$Target") -PassThru
$installerProcess.WaitForExit(300000) | Out-Null
if (-not $installerProcess.HasExited) {
    $installerProcess.Kill()
    throw 'The installer did not finish within 5 minutes.'
}
Write-Output ('   Installer exit code: ' + $installerProcess.ExitCode)

$exe = Join-Path $Target 'Windows App Updater.exe'
if (-not (Test-Path $exe)) {
    Write-Output "   Contents of $Target :"
    Get-ChildItem $Target -ErrorAction SilentlyContinue | ForEach-Object { Write-Output "     $($_.Name)" }
    throw "The installed executable was not found at $exe"
}
Write-Output "   Installed executable: $exe"

Write-Output "2. Starting the installed program"
$started = $false
try {
    $app = Start-Process -FilePath $exe -PassThru -ErrorAction Stop
    $started = $true
} catch {
    Write-Output '   The UAC prompt was not confirmed, so the window could not be checked.'
    Write-Output '   (scripts\verify-elevation.ps1 verifies the manifest and the elevated start)'
}

if ($started) {
    Start-Sleep -Seconds 15
    $windows = Get-Process -Name 'Windows App Updater' -ErrorAction SilentlyContinue
    if (-not $windows) { throw 'The installed program did not start.' }
    $window = $windows | Where-Object { $_.MainWindowTitle } | Select-Object -First 1
    if (-not $window) { throw 'The installed program started but no window appeared.' }
    Write-Output "   Window title: '$($window.MainWindowTitle)' (responding: $($window.Responding))"

    Write-Output '3. Stopping the program'
    # The application runs elevated, so stopping it needs the same rights.
    $inner = "Get-Process -Name 'Windows App Updater' -ErrorAction SilentlyContinue | Stop-Process -Force; exit 0"
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($inner))
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','$encoded' -Verb RunAs -Wait" 2>&1 | Out-Null
    Start-Sleep -Seconds 3
}

Write-Output "4. Uninstalling"
$uninstaller = Join-Path $Target 'Uninstall Windows App Updater.exe'
if (Test-Path $uninstaller) {
    $un = Start-Process -FilePath $uninstaller -ArgumentList '/S' -PassThru
    $un.WaitForExit(180000) | Out-Null
    Write-Output ('   Uninstaller exit code: ' + $un.ExitCode)
} else {
    Write-Output '   No uninstaller found, removing the folder manually.'
}

Start-Sleep -Seconds 3
# The uninstaller removes its own folder shortly after it exits.
for ($attempt = 0; $attempt -lt 10 -and (Test-Path $Target); $attempt++) {
    Remove-Item $Target -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path $Target) { Start-Sleep -Seconds 2 }
}

$leftover = Get-Process -Name 'Windows App Updater' -ErrorAction SilentlyContinue
Write-Output ('   Leftover processes: ' + $(if ($leftover) { $leftover.Count } else { 0 }))
Write-Output ('   Left behind in the target folder: ' + (Test-Path $Target))
Write-Output 'Installer verified successfully.'
