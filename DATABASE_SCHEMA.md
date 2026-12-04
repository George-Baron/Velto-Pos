# Database schema

Generated from `db/migrations/*.sql`. Every tenant table has `company_id` and Row-Level Security (`FORCE`), so a company only ever sees its own rows. Ledger-style tables (stock movements, journals, sales, payments, audit and login history) are append-only: updates and deletes are blocked by triggers.

## 001_foundation.sql

- **companies**: id uuid, name text, legal_name text, industry text, base_currency char(3), tax_id text, costing_method text, allow_negative_stock boolean, settings jsonb, is_active boolean, created_at timestamptz
- **branches**: id uuid, company_id uuid, code text, is_active boolean
- **warehouses**: id uuid, company_id uuid, branch_id uuid, code text, kind text, is_active boolean
- **users**: id uuid, company_id uuid, email text, full_name text, password_hash text, mfa_secret_enc bytea, status text, last_login_at timestamptz, created_at timestamptz
- **roles**: id uuid, company_id uuid, name text
- **role_permissions**: company_id uuid, permission text, approval_limit numeric(18,2)
- **user_roles**: company_id uuid, branch_id uuid, id uuid
- **audit_log**: id bigserial, company_id uuid, user_id uuid, entity text, before jsonb, created_at timestamptz
- **document_sequences**: company_id uuid, next_number bigint

## 002_catalog_inventory.sql

- **units**: id uuid, company_id uuid, code text
- **categories**: id uuid, company_id uuid, parent_id uuid
- **products**: id uuid, company_id uuid, code text, product_type text, category_id uuid, base_unit_id uuid, track_stock boolean, track_batch boolean, track_expiry boolean, track_serial boolean, standard_cost numeric(18,4), retail_price numeric(18,4), wholesale_price numeric(18,4), reorder_level numeric(18,6), is_active boolean
- **product_units**: company_id uuid, factor numeric(18,6), is_purchase_unit boolean, is_sales_unit boolean
- **stock_balances**: company_id uuid, quantity numeric(18,6), reserved numeric(18,6), avg_cost numeric(18,6)
- **stock_movements**: id bigserial, company_id uuid, movement_type text, quantity numeric(18,6), unit_cost numeric(18,6), ref_type text, idempotency_key text, reversal_of bigint, created_by uuid

## 003_accounting.sql

- **accounts**: id uuid, company_id uuid, code text, account_type text, parent_id uuid, is_postable boolean
- **fiscal_periods**: id uuid, company_id uuid, starts_on date
- **journal_entries**: id uuid, company_id uuid, entry_no text, branch_id uuid, source_type text, status text, reversal_of uuid, idempotency_key text, created_by uuid
- **journal_lines**: id bigserial, company_id uuid, debit numeric(18,2), credit numeric(18,2), cost_centre text

## 004_app_support.sql


## 005_core_records_transfers_counts.sql

- **suppliers**: id uuid, company_id uuid, code text, payment_terms_days int, credit_limit numeric(18,2), is_active boolean
- **customers**: id uuid, company_id uuid, code text, payment_terms_days int, credit_limit numeric(18,2), is_active boolean
- **stock_transfers**: id uuid, company_id uuid, transfer_no text, memo text
- **stock_transfer_lines**: company_id uuid, quantity numeric(18,6), unit_cost numeric(18,6)
- **stock_counts**: id uuid, company_id uuid, count_no text, status text, created_by uuid
- **stock_count_lines**: company_id uuid, system_qty numeric(18,6), counted_qty numeric(18,6), variance_posted numeric(18,6)

## 006_procurement.sql

- **account_mappings**: company_id uuid
- **purchase_requisitions**: id uuid, company_id uuid, pr_no text, status text, created_by uuid, decided_by uuid
- **purchase_requisition_lines**: company_id uuid, product_id uuid, quantity numeric(18,6)
- **purchase_orders**: id uuid, company_id uuid, po_no text, status text, order_date date, subtotal numeric(18,2), created_by uuid
- **purchase_order_lines**: id uuid, company_id uuid, product_id uuid, quantity numeric(18,6), unit_price numeric(18,4), tax_rate numeric(7,4), line_total numeric(18,2), received_qty numeric(18,6), invoiced_qty numeric(18,6)
- **goods_received_notes**: id uuid, company_id uuid, grn_no text, received_date date, idempotency_key text
- **grn_lines**: company_id uuid, quantity_received numeric(18,6), quantity_rejected numeric(18,6), unit_price numeric(18,4)
- **supplier_invoices**: id uuid, company_id uuid, supplier_id uuid, invoice_date date, subtotal numeric(18,2), paid_amount numeric(18,2), status text, match_flags jsonb, created_by uuid
- **supplier_invoice_lines**: company_id uuid, po_line_id uuid, description text, tax_rate numeric(7,4), line_total numeric(18,2)
- **supplier_payments**: id uuid, company_id uuid, pay_no text, method text, idempotency_key text
- **supplier_payment_allocations**: company_id uuid, amount numeric(18,2)

## 007_manufacturing.sql

- **boms**: id uuid, company_id uuid, product_id uuid, output_qty numeric(18,6), labour_cost numeric(18,4), machine_cost numeric(18,4), overhead_cost numeric(18,4), instructions text, effective_from date
- **bom_lines**: company_id uuid, quantity numeric(18,6), wastage_pct numeric(7,4)
- **production_orders**: id uuid, company_id uuid, order_no text, planned_qty numeric(18,6), status text, est_material_cost numeric(18,2), material_cost numeric(18,2), machine_cost numeric(18,2), good_qty numeric(18,6), material_variance numeric(18,2), created_by uuid
- **production_materials**: company_id uuid, required_qty numeric(18,6), issued_qty numeric(18,6)

## 008_sales_pos.sql

- **pos_shifts**: id uuid, company_id uuid, shift_no text, opening_float numeric(18,2), status text, closed_at timestamptz
- **sales**: id uuid, company_id uuid, sale_no text, channel text, net_total numeric(18,2), idempotency_key text
- **sale_lines**: id uuid, company_id uuid, quantity numeric(18,6), unit_price numeric(18,4), tax_rate numeric(7,4), unit_cost numeric(18,6), cogs_amount numeric(18,2)
- **sale_payments**: company_id uuid, method text
- **sale_returns**: id uuid, company_id uuid, return_no text, net_total numeric(18,2), reason text
- **sale_return_lines**: company_id uuid, quantity numeric(18,6)
- **customer_receipts**: id uuid, company_id uuid, receipt_no text, method text, idempotency_key text

## 009_restaurant.sql

- **restaurant_tables**: id uuid, company_id uuid, branch_id uuid
- **table_reservations**: id uuid, company_id uuid, table_id uuid, reserved_for timestamptz, created_by uuid
- **menu_items**: id uuid, company_id uuid, product_id uuid, station text, price numeric(18,2)
- **menu_modifiers**: id uuid, company_id uuid, price_delta numeric(18,2), is_active boolean
- **restaurant_orders**: id uuid, company_id uuid, order_no text, order_type text, status text, idempotency_key text, net_total numeric(18,2), created_by uuid
- **restaurant_order_lines**: id uuid, company_id uuid, item_name text, modifiers jsonb, station text, status text, stock_state text, cogs_amount numeric(18,2), created_at timestamptz
- **restaurant_line_consumption**: company_id uuid, quantity numeric(18,6)
- **restaurant_payments**: company_id uuid, method text
- **stock_waste**: id uuid, company_id uuid, product_id uuid, unit_cost numeric(18,6), created_by uuid

## 010_users_security.sql

- **login_history**: id bigserial, company_id uuid, created_at timestamptz

## 011_treasury.sql

- **expense_categories**: id uuid, name text
- **expenses**: id uuid, expense_no text, amount numeric(18,2), status text, idempotency_key text, decided_by uuid
- **budgets**: id uuid, name text
- **budget_lines**: company_id uuid
- **bank_statement_lines**: id bigserial, account_id uuid, amount numeric(18,2), matched_journal_line_id bigint

