# Administrator guide

## First setup
Register the company, then on the Dashboard run **Set up my business**: it creates the chart of accounts, a main store and your tax rate. Add products, receive opening stock, and create staff under **Users**.

## Users and roles
**Users → Add a user:** enter name, email and roles; leave the password blank to generate a temporary one (shown once). Staff must change it at first sign-in. You can change roles, suspend or reactivate (effective immediately), reset a password (also ends their current sessions) and switch off a lost two-factor device. You cannot suspend yourself or remove the last administrator.

| Role | Can do |
|---|---|
| Company Administrator | everything |
| Accountant | journals, supplier invoices and payments, expenses (approve), budgets, bank reconciliation, financial reports, customer receipts |
| Inventory Manager | catalogue, stock movements, transfers, counts, valuation |
| Procurement Manager | requisitions, purchase orders and approval, receipts, invoices, payments, reports |
| Storekeeper | receive goods, view stock |
| Production Manager | recipes and production orders |
| Sales Manager | sales, refunds, shifts, customer receipts, sales reports |
| Cashier | sell, open/close own shift, take restaurant payments |
| Restaurant Manager | the whole restaurant module, discounts, voids |
| Waiter | take restaurant orders |
| Kitchen Staff | the kitchen screen |

Approval limits (for example the largest purchase order a manager may approve) are stored per role permission; the API and database support them, a screen to edit them is not built yet.

## Company settings (API `POST /admin/settings`)
`sales_tax_pct`, `prices_include_tax`, `service_charge_pct`, `restaurant_deduct_on` (`accepted` or `served`), `allow_self_approval` (true only for one-person businesses), and purchase tolerances `receipt_tolerance_pct`, `invoice_price_tolerance_pct`, `invoice_qty_tolerance_pct`.

## Routine
Daily: review the Dashboard and low-stock list; check open restaurant orders are closed; close cashier shifts and look at any cash variance. Weekly: review **Recent sign-in attempts**, supplier balances, and stock counts. Monthly: check the trial balance and balance sheet say "Balanced", take a verified backup.
