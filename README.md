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
| Item | Status |
|---|---|
| Stage 1: tenancy, RBAC, auth, stock ledger, double-entry journals (migrations 001-004) | DONE: 19/19 integration tests passed on Neon Postgres |
| Stage 2: CRUD for units, categories, products (+unit conversions), branches, warehouses, suppliers, customers; audit log; mass-assignment protection | Written, NOT yet run |
| Stage 3: stock transfers, stock counts (draft -> post), valuation at average cost, low-stock | Written, NOT yet run |
| Migration 005 (also closes a cross-tenant FK gap in categories/products/accounts/journals/movements) | Written, NOT yet applied |
| Tests | Stage 2/3 suite: 20 tests written, not run. Expected total: 39 |
| Not started | Procurement, manufacturing, POS, UI, accounting posting rules for inventory events, MFA, password reset, rate limiting, DTO validation pipe, batch/expiry/serial tracking, FIFO costing |
| Known simplifications | Transfers are single-step (no in-transit state). Count quantities are in base unit. Inventory movements do not yet post journals (needs account mapping in Stage 7). |

### API added in Stage 2/3 (all need `Authorization: Bearer <token>`)
- `GET|POST /core/:entity`, `GET|PATCH /core/:entity/:id` where entity is units, categories, products, branches, warehouses, suppliers, customers. List supports `?q=&limit=&offset=`.
- `POST /core/products/:id/units` sets an alternative unit (1 carton = 24 base units).
- `POST /inventory/transfers`, `POST /inventory/counts`, `POST /inventory/counts/:id/post`, `GET /inventory/valuation`, `GET /inventory/low-stock`.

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
