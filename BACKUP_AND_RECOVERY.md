# Backup and recovery

## What to back up
The PostgreSQL database holds everything (stock, ledger, sales, users). The program files can be re-downloaded; your `.env` secrets must be stored safely elsewhere (a password manager).

## Taking a backup
- Windows: `powershell -ExecutionPolicy Bypass -File scripts\backup.ps1 -OutDir D:\velto-backups -Keep 14`
- Linux/macOS: `DATABASE_ADMIN_URL=postgres://... ./scripts/backup.sh /var/backups/velto 14`

Each backup is one compressed `.dump` file; the newest `Keep` files are retained. **Copy backups to another computer or cloud storage**, encrypted. A backup on the same disk is lost with the disk.

## Automating it (Windows)
```
schtasks /Create /SC DAILY /ST 23:30 /TN "Velto backup" /TR "powershell -ExecutionPolicy Bypass -File C:\dev\velto-pos\backend\scripts\backup.ps1 -OutDir D:\velto-backups"
```
Hosted databases usually have point-in-time recovery: turn it on as well.

## Restoring (and testing that you can)
1. Create an empty database, e.g. `velto_restore`.
2. `powershell -ExecutionPolicy Bypass -File scripts\restore.ps1 -File D:\velto-backups\velto-YYYYMMDD-HHMMSS.dump -TargetUrl postgres://postgres:PASSWORD@localhost:5432/velto_restore`
3. Run `npm run migrate` against it (applies any newer migrations), point a copy of `.env` at it, start the program and check a few records, reports and the trial balance.
4. Do this **once before you go live and then every few months**. An untested backup is a hope, not a backup.

## Disaster plan in one paragraph
Server lost: install Node and the program, restore the latest backup into a new database, put the secrets back in `.env` (same `MFA_KEY` or two-factor secrets cannot be read), run `migrate`, start, check `/health`, and tell staff. Expect to lose only the work since the last backup, so back up often.
