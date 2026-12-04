# Deployment checklist (production)

Do not use development shortcuts in production: no test passwords, no `postgres` superuser in `DATABASE_URL`, no secrets in Git.

## 1. Database
- Use a managed PostgreSQL (or your own server) **in the same region as the application**. Every request makes several round trips to the database; a distant database makes everything slow.
- Keep two logins: an admin/owner (used only by `migrate`) and `velto_app` (used by the running program). `npm run migrate` creates `velto_app` from `APP_DB_PASSWORD`.
- Turn on automatic backups with your provider **and** use `scripts/backup.ps1` / `backup.sh` (see BACKUP_AND_RECOVERY.md).

## 2. Settings (environment, never committed)
`DATABASE_ADMIN_URL`, `DATABASE_URL`, `APP_DB_PASSWORD` (long, random), `JWT_SECRET` (32+ random characters), `MFA_KEY` (set before anyone enables 2FA, then never change it), `PORT`, and `TRUST_PROXY=1` when behind a proxy.

## 3. Build and run
```
cd backend
npm ci
npm run build          # compiles to dist/ (this also type-checks everything)
npm run migrate:prod   # applies migrations as the admin user
npm run start          # runs dist/src/main.js
```
Keep it running with a process manager (PM2, a systemd service, or a Windows service such as NSSM) and restart on failure. Check `GET /health` from your monitor; it also proves the database is reachable.

## 4. HTTPS (required)
The program speaks plain HTTP. Put a reverse proxy in front for certificates. Minimal Caddy example (automatic certificates):
```
pos.example.com {
    reverse_proxy localhost:3000
}
```
Open only ports 80/443 to the world; keep 3000 and 5432 private.

## 5. First-time setup in production
Register the company at the site, run the quick setup, create staff accounts under **Users**, turn on two-factor for administrators, then run `scripts/smoke-test.ps1 -Base https://pos.example.com` once. **Delete or ignore the smoke-test company afterwards.**

## 6. Before you go live
- Restore a backup into a spare database and confirm the data is there.
- Change the database passwords and `JWT_SECRET` if they were ever pasted into chat, email or Git.
- Decide who gets which role (ADMIN_GUIDE.md) and remove accounts nobody needs.

## Known limits of this release
Sign-in rate limiting is in memory (use one server instance, or add a shared store for several). There is no email sending, so password resets are done by an administrator. The kitchen screen refreshes by polling every 5 seconds. Offline POS is not implemented.
