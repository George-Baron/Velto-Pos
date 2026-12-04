# Testing report

Tests run against a real PostgreSQL database (not mocks). Counts below are tests written; "verified" means they were run and passed on the maintainer's machine.

| Area | Tests | Status |
|---|---|---|
| Foundation: tenancy, ledger, stock rules, auth basics | 19 | Verified (all pass) |
| Core records, transfers, counts, valuation | 20 | Verified |
| Procurement: PO, receipt, three-way match, payments | 26 | Verified |
| Manufacturing, POS/sales, financial statements | 31 | Verified |
| API smoke test over HTTP (`scripts/smoke-test.ps1`) | 23 checks | Verified (23/23) |
| Restaurant, kitchen, waste, bill quote and order list | 24 | **Not yet run** |
| POS price quote = sale total | 3 | **Not yet run** |
| Users, lockout, 2FA, session guard, login history | 18 | **Not yet run** |
| Treasury: expenses, budgets, bank reconciliation, cash flow, statements | 15 | **Not yet run** |
| Web app (browser) | manual | **Not yet run**: JavaScript syntax-checked and helper functions unit-checked only |

Expected total when everything runs: **156 automated tests + 23 smoke checks**.

## What the automated tests prove
Company isolation (reads, writes, cross-company references); no negative stock and no overselling under concurrent sales; exact decimal money; every journal balances and posted records cannot be changed; retries cannot double-charge, double-receive or double-deduct; approval limits and segregation of duties; three-way matching flags; production costing, yield and variances; restaurant stock deducted once and returned or written off correctly on cancellation; payables sub-ledger = general ledger; stock valuation = ledger; the balance sheet balances; sign-in lockout, two-factor codes (including the official RFC 6238 vectors), forced password change and immediate effect of suspension.

## What is NOT tested
Behaviour in real browsers and on phones/tablets; printing; performance under load; backup/restore on your data (do the drill in BACKUP_AND_RECOVERY.md); the compiled production build (`npm run build`, `npm run start`); security testing by an outside party; any third-party integration (none exist yet).

## How to run
`cd backend && npm run migrate && npm test`, then start the server and run `scripts\smoke-test.ps1`.
