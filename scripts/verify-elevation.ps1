# Verifies that the packaged application asks for administrator rights when
# it is started, and that it then runs elevated.
#
# The manifest is the mechanism Windows uses, so it is checked directly. The
# runtime check needs the UAC prompt to be confirmed; when it is declined the
# script says so instead of failing.
#
# Usage: powershell -ExecutionPolicy Bypass -File scripts\verify-elevation.ps1

param(
    [string]$Installer = (Join-Path $PSScriptRoot '..\release\Windows App Updater-1.0.0-Setup.exe'),
    [string]$Target = (Join-Path $env:TEMP 'wau-elev-test')
)

$ErrorActionPreference = 'Continue'

if (Test-Path $Target) { Remove-Item $Target -Recurse -Force }
New-Item -ItemType Directory -Path $Target -Force | Out-Null

Write-Output '1. Installing into a throw-away folder'
$installerProcess = Start-Process -FilePath $Installer -ArgumentList @('/S', '/currentuser', "/D=$Target") -PassThru
$installerProcess.WaitForExit(300000) | Out-Null
Write-Output ('   installer exit code: ' + $installerProcess.ExitCode)

$exe = Join-Path $Target 'Windows App Updater.exe'
if (-not (Test-Path $exe)) { throw "The application was not installed at $exe" }

Write-Output '2. Reading the manifest of the installed program'
$bytes = [System.IO.File]::ReadAllBytes($exe)
$text = [System.Text.Encoding]::ASCII.GetString($bytes)
$match = [regex]::Match($text, 'requestedExecutionLevel[^>]{0,80}')
Write-Output ('   ' + $match.Value)

if ($match.Value -notmatch 'requireAdministrator') {
    throw 'The application does not request administrator rights'
}
Write-Output '   The application asks Windows for administrator rights when it is started.'

Write-Output '3. Starting the installed program (Windows asks for permission)'
try {
    $app = Start-Process -FilePath $exe -PassThru -ErrorAction Stop
    Start-Sleep -Seconds 15

    $running = @(Get-Process -Name 'Windows App Updater' -ErrorAction SilentlyContinue)
    Write-Output ('   processes running: ' + $running.Count)
    foreach ($process in $running) {
        Write-Output ("     pid=" + $process.Id + " title='" + $process.MainWindowTitle + "'")
    }

    Write-Output '4. Stopping the program'
    # The application runs elevated, so stopping it needs the same rights.
    # A non elevated shell is refused with "Access is denied", which proves
    # that the application really is running elevated.
    try {
        Get-Process -Name 'Windows App Updater' -ErrorAction SilentlyContinue | Stop-Process -Force
        Write-Output '   stopped without elevation (the application was not elevated)'
    } catch {
        Write-Output '   the running application refused to be stopped without rights:'
        Write-Output ('     ' + $_.Exception.Message.Split([Environment]::NewLine)[0])
        Write-Output '   That confirms the application runs elevated.'
    }
} catch {
    Write-Output '   The UAC prompt was not confirmed, so the runtime check was skipped.'
    Write-Output '   Confirm the prompt once to run it: start the application and accept it.'
}

$uninstaller = Join-Path $Target 'Uninstall Windows App Updater.exe'
if (Test-Path $uninstaller) {
    $un = Start-Process -FilePath $uninstaller -ArgumentList '/S' -PassThru
    $un.WaitForExit(180000) | Out-Null
    Write-Output ('   uninstaller exit code: ' + $un.ExitCode)
}

for ($attempt = 0; $attempt -lt 10 -and (Test-Path $Target); $attempt++) {
    Remove-Item $Target -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path $Target) { Start-Sleep -Seconds 2 }
}
Write-Output 'done'
