# Restore a Velto-POS backup into a database. THIS REPLACES THE DATA IN THE TARGET DATABASE.
# Usage: powershell -ExecutionPolicy Bypass -File scripts\restore.ps1 -File backups\velto-2026....dump -TargetUrl postgres://postgres:PASSWORD@localhost:5432/velto_restore
param([Parameter(Mandatory)][string]$File, [Parameter(Mandatory)][string]$TargetUrl)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $File)) { throw "File not found: $File" }
$restore = (Get-ChildItem 'C:\Program Files\PostgreSQL' -Recurse -Filter pg_restore.exe -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
if (-not $restore) { $restore = (Get-Command pg_restore -ErrorAction SilentlyContinue).Source }
if (-not $restore) { throw 'pg_restore not found. Install the PostgreSQL client tools.' }
$answer = Read-Host "This will overwrite data in the target database. Type RESTORE to continue"
if ($answer -ne 'RESTORE') { Write-Host 'Cancelled.'; exit 1 }
& $restore --clean --if-exists --no-owner --dbname $TargetUrl $File
if ($LASTEXITCODE -ne 0) { throw "pg_restore finished with errors ($LASTEXITCODE). Review the output above." }
Write-Host 'Restore finished. Now run: npm run migrate   (applies any newer migrations), then npm test or the smoke test against the restored database.'
