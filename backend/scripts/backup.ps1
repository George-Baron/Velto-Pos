# Velto-POS database backup (Windows). Usage: powershell -ExecutionPolicy Bypass -File scripts\backup.ps1 [-OutDir D:\backups] [-Keep 14]
param([string]$OutDir = (Join-Path $PSScriptRoot '..\backups'), [int]$Keep = 14)
$ErrorActionPreference = 'Stop'
$envFile = Join-Path $PSScriptRoot '..\.env'
$line = Select-String -Path $envFile -Pattern '^DATABASE_ADMIN_URL=(.+)$' | Select-Object -First 1
if (-not $line) { throw 'DATABASE_ADMIN_URL not found in .env' }
$url = $line.Matches[0].Groups[1].Value.Trim()
$dump = (Get-ChildItem 'C:\Program Files\PostgreSQL' -Recurse -Filter pg_dump.exe -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
if (-not $dump) { $dump = (Get-Command pg_dump -ErrorAction SilentlyContinue).Source }
if (-not $dump) { throw 'pg_dump not found. Install the PostgreSQL client tools.' }
New-Item -ItemType Directory -Force $OutDir | Out-Null
$file = Join-Path $OutDir ("velto-{0}.dump" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
& $dump --format=custom --no-owner --file $file $url
if ($LASTEXITCODE -ne 0) { throw "pg_dump failed ($LASTEXITCODE)" }
Get-ChildItem $OutDir -Filter 'velto-*.dump' | Sort-Object LastWriteTime -Descending | Select-Object -Skip $Keep | Remove-Item -Force
$size = [math]::Round((Get-Item $file).Length / 1MB, 2)
Write-Host "Backup written: $file ($size MB). Keeping the newest $Keep. Copy it off this computer: a backup on the same disk is not a backup."
