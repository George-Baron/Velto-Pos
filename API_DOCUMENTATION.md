# API reference

Generated from the controllers in `backend/src`. All routes except `/health` and `/auth/*` need `Authorization: Bearer <token>`. Money and quantities are **strings** (decimal), never floating-point numbers. Retryable state-changing requests take an `idempotencyKey`.

Routes under `/core/:entity` are generic and permission-checked per entity: `units`, `categories`, `products`, `branches`, `warehouses`, `suppliers`, `customers` (permission `<group>.<entity>.<view|create|edit>`, groups: catalog, org, partners).

| Method | Path | Permission |
|---|---|---|
| GET | `/health` | (signed in) |
| GET | `/me` | (signed in) |
| POST | `/auth/register-company` | (signed in) |
| POST | `/auth/login` | (signed in) |
| POST | `/inventory/movements` | inventory.stock.adjust |
| POST | `/accounting/journals` | accounting.journal.post |
| POST | `/accounting/journals/:id/reverse` | accounting.journal.reverse |
| GET | `/core/:entity` | (signed in) |
| GET | `/core/:entity/:id` | (signed in) |
| POST | `/core/:entity` | (signed in) |
| PATCH | `/core/:entity/:id` | (signed in) |
| POST | `/core/products/:id/units` | (signed in) |
| POST | `/inventory/transfers` | inventory.transfer.create |
| POST | `/inventory/counts` | inventory.count.create |
| POST | `/inventory/counts/:id/post` | inventory.count.post |
| GET | `/inventory/valuation` | inventory.valuation.view |
| GET | `/inventory/low-stock` | inventory.stock.view |
| POST | `/procurement/requisitions` | procurement.requisition.create |
| POST | `/procurement/requisitions/:id/submit` | procurement.requisition.create |
| POST | `/procurement/requisitions/:id/decision` | procurement.requisition.approve |
| POST | `/procurement/orders` | procurement.po.create |
| GET | `/procurement/orders/:id` | procurement.report.view |
| POST | `/procurement/orders/:id/submit` | procurement.po.create |
| POST | `/procurement/orders/:id/approve` | procurement.po.approve |
| POST | `/procurement/receipts` | procurement.grn.create |
| POST | `/procurement/invoices` | procurement.invoice.create |
| POST | `/procurement/invoices/:id/decision` | procurement.invoice.approve |
| POST | `/procurement/payments` | procurement.payment.create |
| GET | `/procurement/reports/ap` | procurement.report.view |
| GET | `/procurement/reports/open-orders` | procurement.report.view |
| POST | `/admin/settings` | admin.settings.edit |
| POST | `/admin/seed-default-chart` | accounting.setup.run |
| POST | `/manufacturing/boms` | manufacturing.bom.create |
| POST | `/manufacturing/boms/:id/activate` | manufacturing.bom.activate |
| POST | `/manufacturing/orders` | manufacturing.order.create |
| GET | `/manufacturing/orders/:id` | manufacturing.report.view |
| POST | `/manufacturing/orders/:id/release` | manufacturing.order.release |
| POST | `/manufacturing/orders/:id/cancel` | manufacturing.order.release |
| POST | `/manufacturing/orders/:id/issue` | manufacturing.order.issue |
| POST | `/manufacturing/orders/:id/complete` | manufacturing.order.complete |
| GET | `/manufacturing/reports/production` | manufacturing.report.view |
| POST | `/sales/shifts/open` | sales.shift.manage |
| POST | `/sales/shifts/:id/close` | sales.shift.manage |
| POST | `/sales/quote` | sales.pos.create |
| POST | `/sales` | sales.pos.create |
| POST | `/sales/:id/refund` | sales.refund.create |
| POST | `/sales/receipts` | sales.receipt.create |
| GET | `/sales/customers/:id/balance` | sales.report.view |
| GET | `/sales/reports/by-product` | sales.report.view |
| GET | `/reports/trial-balance` | reports.finance.view |
| GET | `/reports/profit-loss` | reports.finance.view |
| GET | `/reports/balance-sheet` | reports.finance.view |
| POST | `/restaurant/tables` | restaurant.table.manage |
| GET | `/restaurant/tables` | restaurant.order.view |
| POST | `/restaurant/reservations` | restaurant.reservation.manage |
| POST | `/restaurant/reservations/:id/cancel` | restaurant.reservation.manage |
| POST | `/restaurant/menu-items` | restaurant.menu.edit |
| POST | `/restaurant/menu-items/:id/modifiers` | restaurant.menu.edit |
| GET | `/restaurant/menu` | restaurant.order.view |
| POST | `/restaurant/orders` | restaurant.order.create |
| GET | `/restaurant/orders` | restaurant.order.view |
| GET | `/restaurant/orders/:id/quote` | restaurant.order.view |
| GET | `/restaurant/orders/:id` | restaurant.order.view |
| POST | `/restaurant/orders/:id/lines` | restaurant.order.create |
| POST | `/restaurant/orders/:id/split` | restaurant.order.create |
| POST | `/restaurant/orders/:id/void` | restaurant.order.cancel |
| POST | `/restaurant/orders/:id/pay` | restaurant.order.pay |
| POST | `/restaurant/lines/:lineId/status` | restaurant.kitchen.update |
| POST | `/restaurant/lines/:lineId/cancel` | restaurant.order.cancel |
| GET | `/restaurant/kitchen` | restaurant.kitchen.view |
| POST | `/restaurant/waste` | restaurant.waste.record |
| GET | `/restaurant/reports/food-cost` | restaurant.report.view |
| GET | `/users` | users.manage |
| GET | `/users/roles` | users.manage |
| GET | `/users/logins` | users.manage |
| GET | `/users/:id/logins` | users.manage |
| POST | `/users` | users.manage |
| POST | `/users/:id/roles` | users.manage |
| POST | `/users/:id/status` | users.manage |
| POST | `/users/:id/reset-password` | users.manage |
| POST | `/users/:id/disable-mfa` | users.manage |
| POST | `/account/change-password` | (signed in) |
| POST | `/account/mfa/setup` | (signed in) |
| POST | `/account/mfa/confirm` | (signed in) |
| POST | `/treasury/expense-categories` | expenses.manage |
| GET | `/treasury/expense-categories` | expenses.view |
| POST | `/treasury/expenses` | expenses.submit |
| GET | `/treasury/expenses` | expenses.view |
| POST | `/treasury/expenses/:id/decision` | expenses.approve |
| POST | `/treasury/budgets` | budgets.manage |
| GET | `/treasury/budgets` | budgets.view |
| GET | `/treasury/budgets/:id/report` | budgets.view |
| POST | `/treasury/bank/import` | bank.import |
| POST | `/treasury/bank/auto-match` | bank.reconcile |
| POST | `/treasury/bank/match` | bank.reconcile |
| GET | `/treasury/bank/reconciliation` | bank.reconcile |
| GET | `/treasury/reports/cash-flow` | reports.finance.view |
| GET | `/treasury/customers/:id/statement` | sales.report.view |

Errors are JSON `{ statusCode, message }`: 400 invalid input, 401 not signed in or session ended, 403 not allowed (or password change pending), 404 not found, 409 conflict (duplicate, over-receipt, insufficient stock, closed order...), 429 too many sign-in attempts.
