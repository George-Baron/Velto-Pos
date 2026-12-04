# Installation (development / single computer)

**You need:** Node.js 22 or newer, PostgreSQL 16 or newer (local or hosted), and about 10 minutes.

1. **Database.** Install PostgreSQL, then create an empty database named `velto` (for example `CREATE DATABASE velto;`).
2. **Settings.** In `backend`, copy `.env.example` to `.env` and fill in:
   - `DATABASE_ADMIN_URL`: owner/admin connection (used only to create tables).
   - `APP_DB_PASSWORD`: password for the `velto_app` database user the program runs as.
   - `DATABASE_URL`: the same server, user `velto_app` and the password above. **Never point this at the admin user**: administrators bypass the company-isolation rules.
   - `JWT_SECRET`: a random string of 32 or more characters.
3. **Install and set up.**
   ```
   cd backend
   npm install
   npm run migrate
   ```
   `migrate` creates the `velto_app` user and applies every migration in `db/migrations`, once each.
4. **Check it.** `npm test` runs the full suite against your database (it creates throwaway companies; use a development database, never a live one).
5. **Run it.** `npm run start:dev`, then open http://localhost:3000. Create your company and use the quick setup on the Dashboard.
6. **Optional automatic check** (second terminal): `powershell -ExecutionPolicy Bypass -File scripts\smoke-test.ps1`.

Troubleshooting: `password authentication failed` means a password in `.env` does not match the database; `permission denied` means `DATABASE_URL` is not using `velto_app`; garbled `ΓùÅ` characters in test output are only terminal encoding.
