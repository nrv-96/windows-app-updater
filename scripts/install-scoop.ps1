# Installs Scoop (user level) so the Scoop parser can be validated against
# real `scoop status` output. Scoop is installed into %USERPROFILE%\scoop.
#
# Usage: powershell -ExecutionPolicy Bypass -File scripts\install-scoop.ps1

$ErrorActionPreference = 'Stop'

Write-Output 'Current execution policy:'
Get-ExecutionPolicy -List | ForEach-Object { Write-Output "  $($_.Location): $($_.ExecutionPolicy)" }

if (Test-Path "$env:USERPROFILE\scoop\shims\scoop.cmd") {
    Write-Output 'Scoop is already installed.'
    exit 0
}

# Scoop needs a permissive execution policy. The machine already has one, so
# this is only a best effort attempt; a failure here is not fatal.
try {
    Write-Output 'Setting the CurrentUser execution policy to RemoteSigned (required by Scoop).'
    Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser -Force -ErrorAction Stop
} catch {
    Write-Output "  Could not change the policy ($($_.Exception.Message)); continuing with the effective policy."
}

$installer = Join-Path $env:TEMP 'install-scoop.ps1'
Write-Output 'Downloading the official installer from https://get.scoop.sh'
Invoke-RestMethod -Uri https://get.scoop.sh -OutFile $installer

Write-Output 'Running the installer...'
& $installer
if ($LASTEXITCODE -ne 0) { throw "The Scoop installer exited with $LASTEXITCODE" }

Write-Output 'Scoop installed. Files:'
Get-ChildItem "$env:USERPROFILE\scoop\shims" -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like 'scoop*' } |
    ForEach-Object { Write-Output "  $($_.FullName) ($($_.Length) bytes)" }

Write-Output 'Verifying:'
& "$env:USERPROFILE\scoop\shims\scoop.cmd" --version
