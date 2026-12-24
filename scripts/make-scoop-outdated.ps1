# Creates a genuine "update available" state for a Scoop package.
#
# Scoop installs an older version from a generated workspace manifest, and then
# keeps using that manifest forever, so the package never looks outdated.
# This script installs an older version and then points the installation
# record at the bucket manifest, which is what a normal Scoop installation
# looks like. The bucket then holds the newer version and `scoop update`
# performs a real upgrade.
#
# Usage: powershell -ExecutionPolicy Bypass -File scripts\make-scoop-outdated.ps1 <package>

param(
    [string]$Package = 'jq',
    [string]$Version = '1.8.1'
)

$ErrorActionPreference = 'Stop'

$userHome = $env:USERPROFILE
$scoop = Join-Path $userHome 'scoop\shims\scoop.cmd'
$bucketManifest = Join-Path $userHome "scoop\buckets\main\bucket\$Package.json"

if (-not (Test-Path $scoop)) { throw 'Scoop is not installed.' }
if (-not (Test-Path $bucketManifest)) { throw "The bucket has no manifest for '$Package'." }

$bucketManifestJson = Get-Content $bucketManifest -Raw | ConvertFrom-Json
$bucketVersion = $bucketManifestJson.version
Write-Output "Bucket version of '$Package': $bucketVersion"

if ($bucketVersion -eq $Version) {
    Write-Output "The bucket already holds $Version, nothing to simulate."
    exit 0
}

Write-Output "Installing '$Package' at $Version ..."
# Remove the current installation first, otherwise Scoop keeps the newer one.
& $scoop uninstall $Package | Out-Null
& $scoop install "$Package@$Version" | Out-Null

$appDir = Join-Path $userHome "scoop\apps\$Package"
$versionDir = Join-Path $appDir $Version
$installFile = Join-Path $versionDir 'scoop-install.json'
if (-not (Test-Path $installFile)) {
    throw "The installation record was not found at $installFile"
}

Write-Output "Pointing the installation record at the bucket manifest ..."
$record = Get-Content $installFile -Raw | ConvertFrom-Json
$record | Add-Member -NotePropertyName bucket -NotePropertyValue 'main' -Force
$record | Add-Member -NotePropertyName url -NotePropertyValue $bucketManifest -Force
$record | ConvertTo-Json -Depth 10 | Set-Content $installFile -Encoding UTF8

# Remove the generated workspace manifest so that the bucket manifest is used.
$workspaceManifest = Join-Path $userHome "scoop\workspace\$Package.json"
if (Test-Path $workspaceManifest) {
    Remove-Item $workspaceManifest -Force
    Write-Output "Removed the generated workspace manifest."
}

Write-Output ''
Write-Output 'scoop status now reports:'
& $scoop status
