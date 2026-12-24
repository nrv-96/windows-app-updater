$choco = 'C:\ProgramData\chocolatey\bin\choco.exe'
$out = Join-Path $env:TEMP 'choco-elev-out.txt'
$code = Join-Path $env:TEMP 'choco-elev-code.txt'
Remove-Item $out, $code -ErrorAction SilentlyContinue

Write-Output '=== choco list jq (before) ==='
& $choco list jq --limit-output --no-color 2>&1 | Out-String | Write-Output

$inner = @"
& '$choco' upgrade jq -y --no-progress *>&1 | Out-File -FilePath '$out' -Encoding UTF8
`$LASTEXITCODE | Out-File -FilePath '$code' -Encoding UTF8
"@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($inner))

Write-Output '=== running choco upgrade jq ELEVATED ==='
& powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','$encoded' -Verb RunAs -Wait" 2>&1 | Out-String
Start-Sleep -Seconds 3

Write-Output ('exit code: ' + (Get-Content $code -Raw).Trim())
Write-Output '--- output (tail) ---'
Get-Content $out -ErrorAction SilentlyContinue | Select-Object -Last 12

Write-Output ''
Write-Output '=== choco list jq (after) ==='
& $choco list jq --limit-output --no-color 2>&1 | Out-String | Write-Output
