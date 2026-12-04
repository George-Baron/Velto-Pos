# Velto-POS

Integrated ERP + POS + Manufacturing platform. One configurable engine, many industries.
Spec source: Master Development Prompt (30 phases). Built in stages; nothing is "complete" until tested.

## 1. Current assessment
Greenfield. No existing repo, DB, or integrations found. Only the spec file was present.

## 2. Architecture decisions (v1)
| Area | Decision | Why |
|---|---|---|
| Frontend | Next.js + React + TypeScript | Responsive POS/back-office in one codebase |
| Backend | NestJS (Node 22, TypeScript) | Modular, DI, guards for RBAC |
| Database | PostgreSQL 16 | Transactions, RLS, triggers, NUMERIC |
| Tenancy | Shared schema + Row-Level Security on `company_id` | Hard isolation enforced by the DB, not app code |
| Queue | BullMQ (Redis) | Durable jobs, retries |
| Costing v1 | Weighted average (FIFO/standard later) | Reduces v1 complexity; column already configurable |
| Currency v1 | Single base currency per company (NGN default) | Multi-currency deferred |
| Money/qty | `NUMERIC` only, never float | Precision |
| Offline POS | Core requirement from Stage 6 (IndexedDB queue + idempotency keys) | Connectivity realities |

## 3. Core integrity guarantees (already in SQL)
- RLS on every tenant table (`FORCE`), keyed on `app.company_id`.
- `stock_movements` is append-only; balances updated by trigger under row lock, so two sales cannot take the last unit.
- Negative stock blocked unless the company allows it.
- Idempotency keys unique per company on stock movements and journals (duplicate retries rejected).
- Journals: draft -> `app.post_journal()` verifies debits = credits, at least 2 lines, period not locked -> posted rows are immutable. Corrections via reversal entries.
- Audit log is append-only.

## 4. Module dependency map
Foundation -> Catalog/Units -> Inventory ledger -> Procurement -> Manufacturing -> POS/Sales -> Accounting posting rules -> Reports/Dashboard -> AI assistant.
Every operational module writes stock via `stock_movements` and money via `journal_entries` in ONE DB transaction.

## 5. Roadmap
Stage 1 Foundation (SQL done; API/auth next) | 2 Core records | 3 Inventory | 4 Procurement | 5 Manufacturing | 6 POS + offline + KDS | 7 Accounting | 8 Advanced ops | 9 BI + AI | 10 Hardening + deploy

## 6. Completion report
| Stage | Scope | Status |
|---|---|---|
| 1 | Tenancy (RLS), auth, RBAC, stock ledger, double-entry journals (001-004) | DONE: 19/19 tests passed on Neon |
| 2-3 | Core records, transfers, counts, valuation (005) | Pushed to branch `stage-2-3-core-inventory`; result not yet confirmed to me |
| 4 | Procurement: requisition, PO + limits, goods receipt, 3-way match, payments, AP report (006) | Written, syntax-checked, NOT yet run |
| 5 | Manufacturing: BOM versions, production orders, reservations, WIP, costing, variances (007) | Written, syntax-checked, NOT yet run |
| 6 | POS/sales: retail + wholesale, tax-inclusive/exclusive, discounts, credit sales, refunds, shifts (008) | Written, syntax-checked, NOT yet run |
| 7 | Financial statements: trial balance, profit and loss, balance sheet, sales by product | VERIFIED: 96/96 tests pass (local Postgres) |
| API | HTTP layer: auth, permissions, routes, health check (`scripts/smoke-test.ps1`) | VERIFIED: 23/23 checks pass |
| 11 | Treasury: expenses with approval and limits, budgets v actual, bank statement import and reconciliation, cash-flow statement, customer statements (011) | Written, syntax-checked, NOT yet run (15 tests) |
| 10 | Multi-user and security: user/role management, lockout, forced password change, two-factor (authenticator app), login history, per-request session checks, rate limit (010) | Written, syntax-checked, NOT yet run (18 tests) |
| 9 | Web app (no build step, served by the API at `/`): sign in/register, quick setup, POS with server-side quote, products & stock, kitchen display, reports with CSV export | Written; JS syntax-checked; NOT yet opened in a browser. Backend additions (`/me`, `POST /sales/quote`) covered by 3 new tests |
| 8 | Restaurant: tables, reservations, menu with recipes, orders, kitchen display, recipe-linked deduction, cancellations/waste, split bills, service charge, food-cost report (009) | Written, syntax-checked, NOT yet run (22 tests written) |

Tests: 96 passing for Stages 1-7. Restaurant (24), POS quote (3) and users/security (18) are written but not yet run (expected total **156**: adds 15 treasury tests). See TESTING_REPORT.md.

### NOT built yet (be aware before calling this "finished")
Offline POS | the whole user interface | expenses, budgets, bank reconciliation, cash-flow statement | HR/payroll | fixed assets | quality control and recall traceability | batch/expiry/serial tracking | FIFO and standard costing | notifications and a configurable approval engine | AI assistant and dashboards | PDF/Excel exports and printable documents | MFA, password reset, rate limiting, DTO validation | RFQ/quotes, supplier returns, PO amend/cancel | multi-currency | backups, monitoring, deployment, user/admin guides.

### Known simplifications in Stages 5-7
- Production costs applied (labour, machine, overhead) credit `Production Costs Applied`. Until Expenses/Payroll post the actual costs, the profit and loss shows that credit as a negative expense.
- One finished-goods completion per production order (no partial completions yet). When conversion costs are omitted, the BOM standard is used and the labour/machine/overhead breakdown is not stored.
- Stock adjustments and count variances (Stage 3) still do not post journals, so GL inventory equals the stock valuation only for companies that use procurement, production and sales postings.
- Refunds are not tied to the original payment method; the cashier chooses cash, bank or credit.
- Cash-drawer over/short is recorded on the shift but not journaled.
- `companies` has no RLS (login needs it); all writes are scoped by `app.current_company()`.

### Documentation
INSTALLATION.md, DEPLOYMENT.md, SECURITY.md, BACKUP_AND_RECOVERY.md, USER_GUIDE.md, ADMIN_GUIDE.md, TESTING_REPORT.md, and generated API_DOCUMENTATION.md / DATABASE_SCHEMA.md.

### Web app (Stage 9)
Run `npm run start:dev` in `backend`, then open http://localhost:3000 . Files are in `backend/public` (`index.html`, `style.css`, `app.js`).
- Screens: Dashboard (live figures + first-run setup), Point of sale, Products & stock, Kitchen, Reports. The menu only shows what the signed-in role may use; the server enforces permissions regardless.
- Security: strict Content-Security-Policy (same-origin files only, no inline scripts/styles), all server text rendered as text (never HTML), token kept in sessionStorage (cleared when the tab closes), CSV export neutralises formula injection.
- POS totals come from `POST /sales/quote`, the same pricing code the sale uses, so the screen can never charge a different amount than it showed. A retried charge reuses its idempotency key.
- Screens now also include Restaurant (orders, bill, pay, void), Users (create, roles, suspend, reset, 2FA off, sign-in history) and My account (password, two-factor).
- Not in the UI yet: expenses, budgets and bank reconciliation screens, menu/table/reservation editing, purchasing, manufacturing, customers/credit sales, refunds, shifts, approval limits. The API supports all of them.

### Restaurant (Stage 8)
- Settings via `POST /admin/settings`: `service_charge_pct`, `restaurant_deduct_on` (`accepted` default, or `served`), plus the tax settings. Run `POST /admin/seed-default-chart` again for existing companies (adds Service Charges).
- `POST /restaurant/tables`, `GET /tables`, `POST /reservations`, `/reservations/:id/cancel`
- `POST /restaurant/menu-items`, `/menu-items/:id/modifiers`, `GET /menu`  (a dish is a product with an active BOM; no BOM = deducted as itself)
- `POST /restaurant/orders` (sends lines to the kitchen), `GET /orders/:id`, `POST /orders/:id/lines|split|void|pay`
- `POST /restaurant/lines/:lineId/status` (new > accepted > preparing > ready > served), `POST /lines/:lineId/cancel`
- `GET /restaurant/kitchen?station=`, `POST /restaurant/waste`, `GET /restaurant/reports/food-cost`
- Rules: ingredients are deducted once, at the configured moment (or at payment if the guest pays first). Cancel before cooking returns stock at the original cost; cancel after cooking is waste (cost moves from COGS to the waste account). A paid order's money and stock figures are frozen.
- Not yet: tips, partial payments, kitchen/receipt printing, realtime push (the kitchen screen polls), delivery tracking, multi-size portions.

### API added
- Procurement: see Stage 4 table above. Setup: `POST /admin/seed-default-chart` (run again after upgrading: it adds the new WIP accounts), `POST /admin/settings` (adds `sales_tax_pct`, `prices_include_tax`).
- Manufacturing: `POST /manufacturing/boms`, `/boms/:id/activate`, `/orders`, `/orders/:id/release|cancel|issue|complete`, `GET /orders/:id`, `GET /reports/production`.
- Sales: `POST /sales/shifts/open`, `/shifts/:id/close`, `POST /sales`, `/sales/:id/refund`, `/sales/receipts`, `GET /sales/customers/:id/balance`, `/sales/reports/by-product`.
- Finance: `GET /reports/trial-balance`, `/reports/profit-loss?from&to`, `/reports/balance-sheet`.
- Discounts need `sales.discount.apply` (its approval limit is the maximum discount %); price overrides need `sales.price.override`.

## 7. Run it (no Docker)
Pick ONE database option:

**A. Hosted (no install): Neon or Supabase free tier**
1. Create a project, copy the connection string (owner/admin user). Keep `?sslmode=require`.
2. Put it in `DATABASE_ADMIN_URL`. Build `DATABASE_URL` from the same host with user `velto_app` and your `APP_DB_PASSWORD`.
   Use the *direct* (non-pooled) URL for migrations; the pooled URL is fine for the API.

**B. Local install**
- Windows: install PostgreSQL 16 from postgresql.org (EDB installer), then in pgAdmin or `psql` run `CREATE DATABASE velto;`
- macOS: `brew install postgresql@16 && brew services start postgresql@16 && createdb velto`
- Ubuntu: `sudo apt install postgresql && sudo -u postgres createdb velto`

**Then**
```bash
cd backend && cp .env.example .env     # fill in the 4 values
npm install
# load .env into your shell (or use your IDE/dotenv), then:
npm run migrate    # creates the velto_app role and applies migrations as admin
npm test           # runs against velto_app, so RLS is enforced
npm run start:dev
```
Never point `DATABASE_URL` at the admin/superuser: superusers bypass RLS. Redis is not needed until the job-queue stage.
