/** Stage 4 integration tests: procurement lifecycle, three-way match, payments, ledger reconciliation. Needs Postgres. */
import { migrate } from '../scripts/migrate';
import { DbService } from '../src/db/db.service';
import { AuthService, ROLE_PERMS } from '../src/auth/auth.service';
import { approvalLimitFor, hasPermission } from '../src/auth/guards';
import { AccountingService } from '../src/accounting/accounting.service';
import { AuditService } from '../src/common/audit.service';
import { InventoryService } from '../src/inventory/inventory.service';
import { CatalogService } from '../src/inventory/catalog.service';
import { ProcurementService } from '../src/procurement/procurement.service';
import { SettingsService } from '../src/procurement/settings.service';

const ADMIN = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/velto';
process.env.DATABASE_URL ??= 'postgres://velto_app:velto_app_dev@localhost:5432/velto';
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-1234';

const db = new DbService(), auth = new AuthService(db), inv = new InventoryService(), audit = new AuditService();
const acc = new AccountingService(), cat = new CatalogService(audit), proc = new ProcurementService(inv, acc, audit), settings = new SettingsService(audit);
const rnd = () => Math.random().toString(36).slice(2, 10);
const TODAY = '2026-11-28';
let dayN = 0;
const nextDate = () => new Date(Date.UTC(2026, 0, 1 + dayN++)).toISOString().slice(0, 10);   // unique invoice date per call

type T = { companyId: string; userId: string; pcs: string; carton: string; wh: string; supplier: string };
type PO = { id: string; total: string; lineIds: string[] };

async function seedP(allowSelf = true): Promise<T> {
  const { companyId, userId } = await auth.registerCompany({ slug: 'co-' + rnd(), name: 'Proc Co', industry: 'wholesale',
    email: `a${rnd()}@t.com`, fullName: 'Admin', password: 'correct-horse-battery' });
  return db.withTenant({ companyId, userId }, async c => {
    await acc.seedDefaultChart(c);
    if (allowSelf) await settings.update(c, userId, { allow_self_approval: true });
    const pcs = (await cat.create(c, userId, 'units', { code: 'pc', name: 'Piece' })).id as string;
    const carton = (await cat.create(c, userId, 'units', { code: 'ctn', name: 'Carton' })).id as string;
    const br = (await cat.create(c, userId, 'branches', { code: 'HQ', name: 'HQ' })).id as string;
    const wh = (await cat.create(c, userId, 'warehouses', { branch_id: br, code: 'W1', name: 'Main' })).id as string;
    const supplier = (await cat.create(c, userId, 'suppliers', { code: 'S1', name: 'Acme Supplies', payment_terms_days: 30 })).id as string;
    return { companyId, userId, pcs, carton, wh, supplier };
  });
}
const mkProduct = (t: T) => db.withTenant(t, async c => {
  const p = await cat.create(c, t.userId, 'products', { code: 'P-' + rnd(), name: 'Item', product_type: 'raw_material', base_unit_id: t.pcs });
  await cat.setProductUnit(c, t.userId, p.id, { unit_id: t.carton, factor: '24' });
  return p.id as string;
});
type L = { productId: string; unitId: string; quantity: string; unitPrice: string; taxRate?: string };
const draftPO = (t: T, lines: L[]) => db.withTenant(t, c => proc.createPO(c, t.userId, { supplierId: t.supplier, warehouseId: t.wh, lines }));
async function mkPO(t: T, lines: L[]): Promise<PO> {
  const po = await draftPO(t, lines);
  await db.withTenant(t, async c => { await proc.submitPO(c, t.userId, po.id); await proc.approvePO(c, t.userId, po.id, null); });
  const lineIds = await db.withTenant(t, async c => (await c.query('SELECT id FROM purchase_order_lines WHERE po_id=$1 ORDER BY line_no', [po.id])).rows.map(r => r.id as string));
  return { id: po.id, total: po.total, lineIds };
}
const grn = (t: T, po: PO, items: { i: number; q: string; rej?: string }[], key = rnd()) =>
  db.withTenant(t, c => proc.receiveGoods(c, t.userId, { poId: po.id, idempotencyKey: 'g-' + key,
    lines: items.map(x => ({ poLineId: po.lineIds[x.i], quantityReceived: x.q, quantityRejected: x.rej ?? '0' })) }));
const invoice = (t: T, po: PO, no: string, lines: { i?: number; q: string; price: string; tax?: string; desc?: string }[], date = nextDate()) =>
  db.withTenant(t, c => proc.recordInvoice(c, t.userId, { supplierId: t.supplier, poId: po.id, invoiceNo: no, invoiceDate: date, idempotencyKey: 'iv-' + no + rnd(),
    lines: lines.map(l => ({ poLineId: l.i === undefined ? undefined : po.lineIds[l.i], description: l.desc, quantity: l.q, unitPrice: l.price, taxRate: l.tax })) }));
const pay = (t: T, amount: string, allocs: { id: string; amt: string }[], key = rnd(), limit: string | null = null, method = 'bank') =>
  db.withTenant(t, c => proc.recordPayment(c, t.userId, { supplierId: t.supplier, method, amount, paymentDate: TODAY, idempotencyKey: 'p-' + key,
    allocations: allocs.map(a => ({ invoiceId: a.id, amount: a.amt })) }, limit));
const bal = (t: T, key: string) => db.withTenant(t, async c => Number((await c.query(
  `SELECT COALESCE(sum(l.debit-l.credit),0)::text b FROM journal_lines l JOIN account_mappings m ON m.account_id=l.account_id WHERE m.key=$1`, [key])).rows[0].b));
const stock = (t: T, p: string) => db.withTenant(t, async c =>
  (await c.query('SELECT quantity::text q, avg_cost::text a FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2', [p, t.wh])).rows[0] ?? { q: '0.000000', a: '0.000000' });
const snap = async (t: T, ...keys: string[]) => Object.fromEntries(await Promise.all(keys.map(async k => [k, await bal(t, k)] as [string, number])));

let P: T, Q: T;
beforeAll(async () => { await migrate(ADMIN); [P, Q] = await Promise.all([seedP(), seedP()]); });
afterAll(async () => { await db.close(); });

describe('setup', () => {
  it('seeds the default chart and account mappings idempotently', async () => {
    const count = () => db.withTenant(P, async c => (await c.query('SELECT (SELECT count(*) FROM accounts)::int a, (SELECT count(*) FROM account_mappings)::int m')).rows[0]);
    const first = await count();
    await db.withTenant(P, c => acc.seedDefaultChart(c));
    expect(await count()).toEqual(first);
    expect(first.m).toBeGreaterThanOrEqual(12);
  });
});

describe('requisitions and purchase orders', () => {
  const prLine = async (t: T) => [{ productId: await mkProduct(t), unitId: t.pcs, quantity: '10', estimatedUnitCost: '50' }];
  it('walks draft -> submitted -> approved; rejection needs a reason; no double decisions', async () => {
    const pr = await db.withTenant(P, async c => proc.createRequisition(c, P.userId, { department: 'Kitchen', lines: await prLine(P) }));
    await db.withTenant(P, c => proc.submitRequisition(c, P.userId, pr.id));
    await expect(db.withTenant(P, c => proc.decideRequisition(c, P.userId, pr.id, { approve: false }))).rejects.toThrow(/reason/);
    await db.withTenant(P, c => proc.decideRequisition(c, P.userId, pr.id, { approve: true }));
    await expect(db.withTenant(P, c => proc.decideRequisition(c, P.userId, pr.id, { approve: true }))).rejects.toThrow(/only submitted/);
  });
  it('blocks self-approval by default (segregation of duties), allows it when the company opts in', async () => {
    const S = await seedP(false);
    const pr = await db.withTenant(S, async c => proc.createRequisition(c, S.userId, { lines: await prLine(S) }));
    await db.withTenant(S, c => proc.submitRequisition(c, S.userId, pr.id));
    await expect(db.withTenant(S, c => proc.decideRequisition(c, S.userId, pr.id, { approve: true }))).rejects.toThrow(/Segregation/);
    await db.withTenant(S, c => settings.update(c, S.userId, { allow_self_approval: true }));
    await db.withTenant(S, c => proc.decideRequisition(c, S.userId, pr.id, { approve: true }));
  });
  it('converts only an approved requisition, and only once', async () => {
    const lines = await prLine(P);
    const pr = await db.withTenant(P, c => proc.createRequisition(c, P.userId, { lines }));
    const po = (l: any) => ({ supplierId: P.supplier, warehouseId: P.wh, requisitionId: pr.id, lines: [{ productId: l.productId, unitId: P.pcs, quantity: '10', unitPrice: '50' }] });
    await expect(db.withTenant(P, c => proc.createPO(c, P.userId, po(lines[0])))).rejects.toThrow(/must be approved/);
    await db.withTenant(P, async c => { await proc.submitRequisition(c, P.userId, pr.id); await proc.decideRequisition(c, P.userId, pr.id, { approve: true }); });
    await db.withTenant(P, c => proc.createPO(c, P.userId, po(lines[0])));
    await expect(db.withTenant(P, c => proc.createPO(c, P.userId, po(lines[0])))).rejects.toThrow(/must be approved/);
  });
  it('computes PO totals with exact decimal math (10 x 100.50 + 7.5% tax)', async () => {
    const po = await draftPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: '10', unitPrice: '100.50', taxRate: '7.5' }]);
    expect(po).toMatchObject({ subtotal: '1005.00', taxTotal: '75.38', total: '1080.38' });
  });
  it('enforces the approver\'s approval limit', async () => {
    const po = await draftPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: '10', unitPrice: '100.50', taxRate: '7.5' }]); // 1080.38
    await db.withTenant(P, c => proc.submitPO(c, P.userId, po.id));
    await expect(db.withTenant(P, c => proc.approvePO(c, P.userId, po.id, '1000'))).rejects.toThrow(/exceeds your approval limit/);
    await db.withTenant(P, c => proc.approvePO(c, P.userId, po.id, '2000'));
    await expect(db.withTenant(P, c => proc.approvePO(c, P.userId, po.id, null))).rejects.toThrow(/pending approval/);
  });
  it('rejects prices with more than 4 decimals and unknown units', async () => {
    const p = await mkProduct(P);
    await expect(draftPO(P, [{ productId: p, unitId: P.pcs, quantity: '1', unitPrice: '1.23456' }])).rejects.toThrow(/decimal places/);
    await expect(draftPO(P, [{ productId: p, unitId: Q.pcs, quantity: '1', unitPrice: '1' }])).rejects.toThrow();
  });
});

describe('goods receipt', () => {
  it('cannot receive against an unapproved PO', async () => {
    const po = await draftPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: '5', unitPrice: '10' }]);
    await expect(db.withTenant(P, c => proc.receiveGoods(c, P.userId, { poId: po.id, idempotencyKey: 'x' + rnd(), lines: [{ poLineId: '00000000-0000-0000-0000-000000000000', quantityReceived: '1' }] }))).rejects.toThrow(/approved/);
  });
  it('partial receipt excludes rejected goods and posts Dr Inventory / Cr GRNI', async () => {
    const p = await mkProduct(P), po = await mkPO(P, [{ productId: p, unitId: P.pcs, quantity: '10', unitPrice: '100' }]);
    const before = await snap(P, 'inventory', 'grni');
    await grn(P, po, [{ i: 0, q: '6', rej: '1' }]);                       // accepted 5
    expect(await stock(P, p)).toEqual({ q: '5.000000', a: '100.000000' });
    const after = await snap(P, 'inventory', 'grni');
    expect(after.inventory - before.inventory).toBeCloseTo(500, 2);
    expect(after.grni - before.grni).toBeCloseTo(-500, 2);
    const o = await db.withTenant(P, c => proc.getOrder(c, po.id));
    expect(o.status).toBe('partially_received'); expect(o.lines[0].received_qty).toBe('5.000000');
  });
  it('blocks over-receipt and leaves no trace', async () => {
    const p = await mkProduct(P), po = await mkPO(P, [{ productId: p, unitId: P.pcs, quantity: '10', unitPrice: '100' }]);
    await expect(grn(P, po, [{ i: 0, q: '11' }], 'over')).rejects.toThrow(/Over-receipt/);
    expect((await stock(P, p)).q).toBe('0.000000');
    expect(await db.withTenant(P, async c => (await c.query(`SELECT 1 FROM goods_received_notes WHERE idempotency_key='g-over'`)).rowCount)).toBe(0);
  });
  it('is idempotent: the same key receives goods once', async () => {
    const p = await mkProduct(P), po = await mkPO(P, [{ productId: p, unitId: P.pcs, quantity: '10', unitPrice: '100' }]);
    await grn(P, po, [{ i: 0, q: '4' }], 'same');
    expect((await grn(P, po, [{ i: 0, q: '4' }], 'same')).duplicate).toBe(true);
    expect((await stock(P, p)).q).toBe('4.000000');
  });
  it('converts a carton order into base pieces at per-piece cost', async () => {
    const p = await mkProduct(P), po = await mkPO(P, [{ productId: p, unitId: P.carton, quantity: '2', unitPrice: '2400' }]);
    const before = await bal(P, 'inventory');
    await grn(P, po, [{ i: 0, q: '2' }]);
    expect(await stock(P, p)).toEqual({ q: '48.000000', a: '100.000000' });
    expect((await bal(P, 'inventory')) - before).toBeCloseTo(4800, 2);
  });
});

describe('supplier invoices (three-way match)', () => {
  it('a clean match is approved and posts Dr GRNI + VAT / Cr Payables, clearing GRNI', async () => {
    const po = await mkPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: '10', unitPrice: '100', taxRate: '10' }]);
    const b = await snap(P, 'inventory', 'grni', 'accounts_payable', 'vat_input');
    await grn(P, po, [{ i: 0, q: '10' }]);
    const inv1 = await invoice(P, po, 'CLEAN-' + rnd(), [{ i: 0, q: '10', price: '100', tax: '10' }]);
    expect(inv1.status).toBe('approved'); expect(inv1.flags).toEqual([]);
    const a = await snap(P, 'inventory', 'grni', 'accounts_payable', 'vat_input');
    expect(a.inventory - b.inventory).toBeCloseTo(1000, 2);
    expect(a.grni - b.grni).toBeCloseTo(0, 2);                       // received 1000 credited, invoiced 1000 debited
    expect(a.accounts_payable - b.accounts_payable).toBeCloseTo(-1100, 2);
    expect(a.vat_input - b.vat_input).toBeCloseTo(100, 2);
  });
  it('a price variance is held with no ledger effect; approving posts the difference to PPV', async () => {
    const po = await mkPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: '10', unitPrice: '100' }]);
    await grn(P, po, [{ i: 0, q: '10' }]);
    const b = await snap(P, 'accounts_payable', 'ppv', 'grni');
    const held = await invoice(P, po, 'PRICE-' + rnd(), [{ i: 0, q: '10', price: '105' }]);
    expect(held.status).toBe('held'); expect(held.flags[0]).toMatchObject({ type: 'price_variance', invoicePrice: '105.0000', poPrice: '100.0000' });
    expect((await snap(P, 'accounts_payable', 'ppv', 'grni')).accounts_payable).toBeCloseTo(b.accounts_payable, 2);
    await expect(db.withTenant(P, c => proc.decideInvoice(c, P.userId, held.id, { approve: true }))).rejects.toThrow(/note/);
    await db.withTenant(P, c => proc.decideInvoice(c, P.userId, held.id, { approve: true, note: 'Supplier price rise agreed by phone' }));
    const a = await snap(P, 'accounts_payable', 'ppv', 'grni');
    expect(a.accounts_payable - b.accounts_payable).toBeCloseTo(-1050, 2);
    expect(a.ppv - b.ppv).toBeCloseTo(50, 2);
    expect(a.grni - b.grni).toBeCloseTo(1000, 2);
  });
  it('invoicing more than was received is held as a quantity variance', async () => {
    const po = await mkPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: '10', unitPrice: '100' }]);
    await grn(P, po, [{ i: 0, q: '5' }]);
    const r = await invoice(P, po, 'QTY-' + rnd(), [{ i: 0, q: '8', price: '100' }]);
    expect(r.status).toBe('held'); expect(r.flags[0]).toMatchObject({ type: 'quantity_variance', invoiced: '8.000000' });
  });
  it('rejects a repeated supplier invoice number and flags a same-amount, same-day lookalike', async () => {
    const po = await mkPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: '20', unitPrice: '100' }]);
    await grn(P, po, [{ i: 0, q: '20' }]);
    const no = 'DUP-' + rnd(), day = nextDate();
    expect((await invoice(P, po, no, [{ i: 0, q: '10', price: '100' }], day)).status).toBe('approved');
    await expect(invoice(P, po, no, [{ i: 0, q: '10', price: '100' }], day)).rejects.toThrow(/Duplicate invoice/);
    const twin = await invoice(P, po, 'TWIN-' + rnd(), [{ i: 0, q: '10', price: '100' }], day);
    expect(twin.status).toBe('held'); expect(twin.flags.map((f: any) => f.type)).toContain('possible_duplicate');
  });
  it('holds charges that are not on the purchase order', async () => {
    const po = await mkPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: '10', unitPrice: '100' }]);
    await grn(P, po, [{ i: 0, q: '10' }]);
    const r = await invoice(P, po, 'FRT-' + rnd(), [{ i: 0, q: '10', price: '100' }, { q: '1', price: '50', desc: 'Freight' }]);
    expect(r.status).toBe('held'); expect(r.flags).toEqual([{ type: 'unauthorised_charge', line: 2 }]);
    const b = await bal(P, 'purchase_charges');
    await db.withTenant(P, c => proc.decideInvoice(c, P.userId, r.id, { approve: true, note: 'Freight pre-agreed' }));
    expect((await bal(P, 'purchase_charges')) - b).toBeCloseTo(50, 2);
  });
  it('rejected invoices never touch the ledger', async () => {
    const po = await mkPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: '10', unitPrice: '100' }]);
    await grn(P, po, [{ i: 0, q: '10' }]);
    const r = await invoice(P, po, 'REJ-' + rnd(), [{ i: 0, q: '10', price: '130' }]);
    const b = await bal(P, 'accounts_payable');
    await db.withTenant(P, c => proc.decideInvoice(c, P.userId, r.id, { approve: false, note: 'Not the agreed price' }));
    expect(await bal(P, 'accounts_payable')).toBeCloseTo(b, 2);
  });
});

describe('supplier payments', () => {
  const cleanInvoice = async (amountEach = '100', qty = '11') => {   // 11 x 100 + 0% tax = 1100.00
    const po = await mkPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: qty, unitPrice: amountEach }]);
    await grn(P, po, [{ i: 0, q: qty }]);
    return invoice(P, po, 'PAY-' + rnd(), [{ i: 0, q: qty, price: amountEach }]);
  };
  it('supports partial then full payment, blocks overpayment, and ignores retried requests', async () => {
    const i = await cleanInvoice();
    const b = await snap(P, 'accounts_payable', 'bank');
    const first = await pay(P, '500', [{ id: i.id, amt: '500' }], 'k1');
    expect((await pay(P, '500', [{ id: i.id, amt: '500' }], 'k1')).duplicate).toBe(true);            // retry: no second payment
    await expect(pay(P, '700', [{ id: i.id, amt: '700' }])).rejects.toThrow(/Overpayment/);          // only 600 outstanding
    await pay(P, '600', [{ id: i.id, amt: '600' }]);
    await expect(pay(P, '1', [{ id: i.id, amt: '1' }])).rejects.toThrow(/cannot be paid/);
    const row = await db.withTenant(P, async c => (await c.query('SELECT status, paid_amount::text p FROM supplier_invoices WHERE id=$1', [i.id])).rows[0]);
    expect(row).toEqual({ status: 'paid', p: '1100.00' });
    const a = await snap(P, 'accounts_payable', 'bank');
    expect(a.accounts_payable - b.accounts_payable).toBeCloseTo(1100, 2);      // debit AP clears the liability
    expect(a.bank - b.bank).toBeCloseTo(-1100, 2);
    expect(first.duplicate).toBe(false);
  });
  it('requires allocations to equal the payment and respects the payer\'s limit', async () => {
    const i = await cleanInvoice();
    await expect(pay(P, '100', [{ id: i.id, amt: '90' }])).rejects.toThrow(/add up exactly/);
    await expect(pay(P, '100', [{ id: i.id, amt: '100' }], rnd(), '50')).rejects.toThrow(/approval limit/);
  });
  it('cannot pay a held invoice', async () => {
    const po = await mkPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: '5', unitPrice: '100' }]);
    await grn(P, po, [{ i: 0, q: '5' }]);
    const held = await invoice(P, po, 'H-' + rnd(), [{ i: 0, q: '5', price: '120' }]);
    await expect(pay(P, '10', [{ id: held.id, amt: '10' }])).rejects.toThrow(/cannot be paid/);
  });
});

describe('isolation, permissions, reconciliation', () => {
  it('another company cannot receive against or invoice a PO it does not own', async () => {
    const po = await mkPO(P, [{ productId: await mkProduct(P), unitId: P.pcs, quantity: '5', unitPrice: '10' }]);
    await expect(db.withTenant(Q, c => proc.receiveGoods(c, Q.userId, { poId: po.id, idempotencyKey: 'x' + rnd(), lines: [{ poLineId: po.lineIds[0], quantityReceived: '1' }] }))).rejects.toThrow(/not found/);
    await expect(db.withTenant(Q, c => proc.recordInvoice(c, Q.userId, { supplierId: Q.supplier, poId: po.id, invoiceNo: 'X' + rnd(), invoiceDate: TODAY, idempotencyKey: 'i' + rnd(),
      lines: [{ description: 'x', quantity: '1', unitPrice: '1' }] }))).rejects.toThrow(/not found/);
  });
  it('maps roles correctly: storekeepers receive, managers approve, nobody else pays', () => {
    expect(hasPermission(ROLE_PERMS['Storekeeper'], 'procurement.grn.create')).toBe(true);
    expect(hasPermission(ROLE_PERMS['Storekeeper'], 'procurement.po.approve')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Storekeeper'], 'procurement.payment.create')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Procurement Manager'], 'procurement.po.approve')).toBe(true);
    expect(hasPermission(ROLE_PERMS['Cashier'], 'procurement.payment.create')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Accountant'], 'procurement.payment.create')).toBe(true);
  });
  it('resolves approval limits: unlimited if any role is unlimited, else the highest', () => {
    expect(approvalLimitFor([{ permission: 'procurement.*', limit: '5000' }], 'procurement.po.approve')).toBe('5000');
    expect(approvalLimitFor([{ permission: 'procurement.*', limit: '5000' }, { permission: 'procurement.po.approve', limit: '9000' }], 'procurement.po.approve')).toBe('9000');
    expect(approvalLimitFor([{ permission: 'procurement.*', limit: '5000' }, { permission: '*', limit: null }], 'procurement.po.approve')).toBeNull();
  });
  it('every journal in the company balances (debits = credits)', async () => {
    const bad = await db.withTenant(P, async c => (await c.query('SELECT count(*)::int n FROM (SELECT entry_id FROM journal_lines GROUP BY entry_id HAVING sum(debit)<>sum(credit)) x')).rows[0].n);
    expect(bad).toBe(0);
  });
  it('the payables sub-ledger (AP report) equals the general ledger balance', async () => {
    const report = await db.withTenant(P, c => proc.apBalances(c));
    expect(Number(report.total)).toBeCloseTo(-(await bal(P, 'accounts_payable')), 2);
    expect(Number(report.total)).toBeGreaterThan(0);
  });
});
