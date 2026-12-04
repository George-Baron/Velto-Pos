# Security

## What is implemented (and tested)
- **Company isolation:** every tenant table has `company_id` and Row-Level Security with `FORCE`; the program connects as a non-superuser. Foreign keys include `company_id`, so one company cannot link to another's rows. Tests prove cross-company reads, writes and references are refused.
- **Passwords:** argon2id hashes; 10-character minimum; temporary passwords are random, shown once, and must be changed at first sign-in. One error message for every failed sign-in (no account guessing); unknown users take as long as wrong passwords.
- **Lockout and history:** 5 wrong attempts lock the account for 15 minutes; every attempt (success or failure) is written to an append-only login history.
- **Two-factor sign-in:** authenticator-app codes (RFC 6238, checked against the official test vectors); a code works only once; secrets are encrypted at rest (AES-256-GCM).
- **Sessions:** tokens last 8 hours, but **every request re-checks the database**: suspended users stop immediately, tokens issued before a password change or reset stop working, and permissions come from the database, not from the token.
- **Permissions:** role-based, enforced on the server for every route; approval limits (purchase orders, payments, discounts) and segregation of duties (you cannot approve what you created, unless the company opts out for single-user setups).
- **Integrity:** money and quantity use exact decimal arithmetic; posted journals, stock movements, sales, payments, audit and login records cannot be edited or deleted (corrections are reversals); retries are safe through idempotency keys; stock and money change in one transaction.
- **Web:** strict Content-Security-Policy (same-origin files only), clickjacking and sniffing protection, all server text rendered as text, CSV exports neutralise formula injection, sign-in/registration rate limit (20 per minute per IP).
- **Secrets:** read from the environment only; none are sent to the browser or written to logs.

## Not yet covered (be honest about these)
- No HTTPS inside the app: terminate TLS in a reverse proxy.
- Rate limiting is per server process, in memory.
- No email: no self-service password reset (an administrator resets it).
- No token revocation list beyond password change/suspension; the 8-hour token cannot be forcibly ended individually.
- Personal-data features for NDPA/GDPR (data export on request, retention schedules) are not built; backups contain personal data and must be stored encrypted and access-controlled.
- Third-party integrations (payment gateways, bank feeds, printers) are not implemented, so no provider credentials are handled.
- No external penetration test has been done. Treat this as a well-tested base, not a certified system.

## Operating it safely
Use a strong `JWT_SECRET`, `APP_DB_PASSWORD`, `MFA_KEY`; give people the least role that lets them work; require 2FA for administrators; review **Users → Recent sign-in attempts** regularly; keep dependencies updated (`npm audit`); report problems privately to the maintainer.
