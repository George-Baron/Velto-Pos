/** Stages 5-7: manufacturing, POS/sales, financial statements. Integration tests; need Postgres (see README). */
import { migrate } from '../scripts/migrate';
import { DbService } from '../src/db/db.service';
import { AuthService, ROLE_PERMS } from '../src/auth/auth.service';
import { hasPermission } from '../src/auth/guards';
import { AccountingService } from '../src/accounting/accounting.service';
import { AuditService } from '../src/common/audit.service';
import { InventoryService } from '../src/inventory/inventory.service';
import { CatalogService } from '../src/inventory/catalog.service';
import { InventoryOpsService } from '../src/inventory/inventory-ops.service';
import { SettingsService } from '../src/procurement/settings.service';
import { ManufacturingService } from '../src/manufacturing/manufacturing.service';
import { SalesService } from '../src/sales/sales.service';
import { FinanceService } from '../src/finance/finance.service';

const ADMIN = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/velto';
process.env.DATABASE_URL ??= 'postgres://velto_app:velto_app_dev@localhost:5432/velto';
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-1234';

const db = new DbService(), auth = new AuthService(db), inv = new InventoryService(), audit = new AuditService(), acc = new AccountingService();
const cat = new CatalogService(audit), settings = new SettingsService(audit), ops = new InventoryOpsService(inv, audit);
const mfg = new ManufacturingService(inv, acc, audit), sales = new SalesService(inv, acc, audit), fin = new FinanceService();
const rnd = () => Math.random().toString(36).slice(2, 10);
const TODAY = new Date().toISOString().slice(0, 10);

type T = { companyId: string; userId: string; pcs: string; carton: string; wh: string };
async function seedT(o: { tax?: string; inclusive?: boolean } = {}): Promise<T> {
  const { companyId, userId } = await auth.registerCompany({ slug: 'co-' + rnd(), name: 'Ops Co', industry: 'bakery', email: `a${rnd()}@t.com`, fullName: 'Admin', password: 'correct-horse-battery' });
  return db.withTenant({ companyId, userId }, async c => {
    await acc.seedDefaultChart(c);
    await settings.update(c, userId, { allow_self_approval: true, ...(o.tax ? { sales_tax_pct: o.tax } : {}), ...(o.inclusive ? { prices_include_tax: true } : {}) });
    const pcs = (await cat.create(c, userId, 'units', { code: 'pc', name: 'Piece' })).id as string;
    const carton = (await cat.create(c, userId, 'units', { code: 'ctn', name: 'Carton' })).id as string;
    const br = (await cat.create(c, userId, 'branches', { code: 'HQ', name: 'HQ' })).id as string;
    const wh = (await cat.create(c, userId, 'warehouses', { branch_id: br, code: 'W1', name: 'Main' })).id as string;
    return { companyId, userId, pcs, carton, wh };
  });
}
const mkProduct = (t: T, extra: any = {}) => db.withTenant(t, async c => {
  const p = await cat.create(c, t.userId, 'products', { code: 'P-' + rnd(), name: 'Item', product_type: 'retail', base_unit_id: t.pcs, retail_price: '150', wholesale_price: '120', ...extra });
  await cat.setProductUnit(c, t.userId, p.id, { unit_id: t.carton, factor: '24' });
  return p.id as string;
});
/** Opening stock WITH its ledger entry (Dr Inventory / Cr Equity), so the GL and the stock ledger agree. */
const openStock = (t: T, p: string, qty: string, cost: string) => db.withTenant(t, async c => {
  const k = rnd();
  await inv.postMovement(c, { productId: p, warehouseId: t.wh, unitId: t.pcs, quantity: qty, unitCost: cost, type: 'opening', refType: 'test', refId: k, idempotencyKey: 'os-' + k });
  const v = (await c.query('SELECT round($1::numeric*$2::numeric,2)::text v', [qty, cost])).rows[0].v;
  const invAcc = (await c.query(`SELECT account_id FROM account_mappings WHERE key='inventory'`)).rows[0].account_id;
  const eq = (await c.query(`SELECT id FROM accounts WHERE code='3000'`)).rows[0].id;
  await acc.createAndPost(c, { entryDate: TODAY, sourceType: 'opening', sourceId: k, idempotencyKey: 'os-je-' + k, lines: [{ accountId: invAcc, debit: v }, { accountId: eq, credit: v }] });
});
const bal = (t: T, key: string) => db.withTenant(t, async c => Number((await c.query(
  `SELECT COALESCE(sum(l.debit-l.credit),0)::text b FROM journal_lines l JOIN account_mappings m ON m.account_id=l.account_id WHERE m.key=$1`, [key])).rows[0].b));
const snap = async (t: T, ...keys: string[]) => Object.fromEntries(await Promise.all(keys.map(async k => [k, await bal(t, k)] as [string, number])));
const stock = (t: T, p: string) => db.withTenant(t, async c =>
  (await c.query('SELECT quantity::text q, reserved::text r, avg_cost::text a FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2', [p, t.wh])).rows[0] ?? { q: '0.000000', r: '0.000000', a: '0.000000' });

let K: T, M: T, I: T, G: T;
beforeAll(async () => { await migrate(ADMIN); [K, M, I, G] = await Promise.all([seedT(), seedT({ tax: '7.5' }), seedT({ tax: '7.5', inclusive: true }), seedT()]); });
afterAll(async () => { await db.close(); });

// ======================= MANUFACTURING =======================
async function scenario(t: T, flourStock = '100') {
  const flour = await mkProduct(t, { name: 'Flour', product_type: 'raw_material' }), sugar = await mkProduct(t, { name: 'Sugar', product_type: 'raw_material' });
  const cake = await mkProduct(t, { name: 'Cake', product_type: 'finished_good' });
  await openStock(t, flour, flourStock, '50'); await openStock(t, sugar, '50', '20');
  const bom = await db.withTenant(t, async c => {
    const b = await mfg.createBom(c, t.userId, { productId: cake, outputQty: '10', labourCost: '100', machineCost: '50', overheadCost: '25',
      lines: [{ componentProductId: flour, quantity: '2', wastagePct: '10' }, { componentProductId: sugar, quantity: '1' }] });
    await mfg.activateBom(c, t.userId, b.id); return b;
  });
  const order = await db.withTenant(t, c => mfg.createOrder(c, t.userId, { bomId: bom.id, warehouseId: t.wh, plannedQty: '20' }));
  return { flour, sugar, cake, bomId: bom.id as string, orderId: order.id as string, order };
}
const release = (t: T, id: string) => db.withTenant(t, c => mfg.release(c, t.userId, id));
const issue = (t: T, id: string, lines: any[], key = rnd()) => db.withTenant(t, c => mfg.issueMaterials(c, t.userId, id, { idempotencyKey: key, lines }));
const getOrder = (t: T, id: string) => db.withTenant(t, c => mfg.getOrder(c, id));

describe('manufacturing', () => {
  it('calculates material requirements (with wastage) and the estimated cost from the BOM', async () => {
    const s = await scenario(K);
    const m = (p: string) => s.order.materials.find((x: any) => x.product_id === p);
    expect(m(s.flour).required_qty).toBe('4.400000');        // 2 per batch x 2 batches x 1.10 wastage
    expect(m(s.sugar).required_qty).toBe('2.000000');
    expect(s.order.est_material_cost).toBe('260.00');        // 4.4 x 50 + 2 x 20
    expect(s.order.est_conversion_cost).toBe('350.00');      // (100+50+25) x 2 batches
  });
  it('versions recipes: only an active BOM can be produced; activating a new version retires the old one', async () => {
    const s = await scenario(K);
    const v2 = await db.withTenant(K, c => mfg.createBom(c, K.userId, { productId: s.cake, outputQty: '10', lines: [{ componentProductId: s.sugar, quantity: '3' }] }));
    expect(v2.version).toBe(2);
    await expect(db.withTenant(K, c => mfg.createOrder(c, K.userId, { bomId: v2.id, warehouseId: K.wh, plannedQty: '10' }))).rejects.toThrow(/need an active BOM/);
    await db.withTenant(K, c => mfg.activateBom(c, K.userId, v2.id));
    await expect(db.withTenant(K, c => mfg.createOrder(c, K.userId, { bomId: s.bomId, warehouseId: K.wh, plannedQty: '10' }))).rejects.toThrow(/need an active BOM/);
  });
  it('rejects a product that is a component of itself', async () => {
    const p = await mkProduct(K);
    await expect(db.withTenant(K, c => mfg.createBom(c, K.userId, { productId: p, outputQty: '1', lines: [{ componentProductId: p, quantity: '1' }] }))).rejects.toThrow(/itself/);
  });
  it('release reserves materials, and reserved stock cannot be sold from under production', async () => {
    const s = await scenario(K);
    await release(K, s.orderId);
    expect((await stock(K, s.flour)).r).toBe('4.400000');
    await expect(db.withTenant(K, c => inv.postMovement(c, { productId: s.flour, warehouseId: K.wh, unitId: K.pcs, quantity: '-100', unitCost: '0', type: 'sale',
      refType: 't', refId: 'x', idempotencyKey: 'rs-' + rnd() }))).rejects.toThrow(/reserved/);
  });
  it('refuses to release when materials are short and reserves nothing', async () => {
    const s = await scenario(K, '3');                                 // needs 4.4 flour
    await expect(release(K, s.orderId)).rejects.toThrow(/Insufficient materials/);
    expect((await stock(K, s.flour)).r).toBe('0.000000');
    expect((await getOrder(K, s.orderId)).status).toBe('draft');
  });
  it('issues actual materials at cost into WIP, then completes with actual costs, yield and variances', async () => {
    const s = await scenario(K); await release(K, s.orderId);
    const b = await snap(K, 'inventory', 'wip', 'production_absorbed');
    const key = 'iss-' + rnd();
    const r1 = await issue(K, s.orderId, [{ productId: s.flour, quantity: '4.6' }, { productId: s.sugar, quantity: '2' }], key);
    expect(r1.issuedCost).toBe('270.00');                              // 4.6 x 50 + 2 x 20 (over-usage is allowed and measured)
    expect((await issue(K, s.orderId, [{ productId: s.flour, quantity: '4.6' }, { productId: s.sugar, quantity: '2' }], key)).duplicate).toBe(true);
    expect(await stock(K, s.flour)).toMatchObject({ q: '95.400000', r: '0.000000' });

    const done = await db.withTenant(K, c => mfg.complete(c, K.userId, s.orderId, { goodQty: '19', rejectedQty: '1', labourCost: '210', machineCost: '90', overheadCost: '50' }));
    expect(done).toMatchObject({ totalCost: '620.00', unitCost: '32.631579', yieldPct: '95.0000', materialVariance: '10.00', conversionVariance: '0.00' });
    expect(await stock(K, s.cake)).toMatchObject({ q: '19.000000', a: '32.631579' });
    const a = await snap(K, 'inventory', 'wip', 'production_absorbed');
    expect(a.wip - b.wip).toBeCloseTo(0, 2);                           // 270 in + 350 conversion - 620 out
    expect(a.inventory - b.inventory).toBeCloseTo(350, 2);             // -270 raw + 620 finished
    expect(a.production_absorbed - b.production_absorbed).toBeCloseTo(-350, 2);
  });
  it('defaults conversion cost to the BOM standard, giving zero variance when usage matches', async () => {
    const s = await scenario(K); await release(K, s.orderId);
    await issue(K, s.orderId, [{ productId: s.flour, quantity: '4.4' }, { productId: s.sugar, quantity: '2' }]);
    const done = await db.withTenant(K, c => mfg.complete(c, K.userId, s.orderId, { goodQty: '20' }));
    expect(done).toMatchObject({ totalCost: '610.00', unitCost: '30.500000', yieldPct: '100.0000', materialVariance: '0.00', conversionVariance: '0.00' });
  });
  it('cannot complete before materials are issued, nor complete twice; completed orders are frozen', async () => {
    const s = await scenario(K); await release(K, s.orderId);
    await expect(db.withTenant(K, c => mfg.complete(c, K.userId, s.orderId, { goodQty: '5' }))).rejects.toThrow(/materials must be issued/);
    await issue(K, s.orderId, [{ productId: s.flour, quantity: '4.4' }, { productId: s.sugar, quantity: '2' }]);
    await db.withTenant(K, c => mfg.complete(c, K.userId, s.orderId, { goodQty: '20' }));
    await expect(db.withTenant(K, c => mfg.complete(c, K.userId, s.orderId, { goodQty: '20' }))).rejects.toThrow(/completed/);
    expect((await stock(K, s.cake)).q).toBe('20.000000');
    await expect(db.withTenant(K, c => c.query('UPDATE production_orders SET good_qty=1 WHERE id=$1', [s.orderId]))).rejects.toThrow(/immutable/);
  });
  it('cancel releases reservations, but is refused once materials have been issued', async () => {
    const s = await scenario(K); await release(K, s.orderId);
    await db.withTenant(K, c => mfg.cancel(c, K.userId, s.orderId));
    expect((await stock(K, s.flour)).r).toBe('0.000000');
    const s2 = await scenario(K); await release(K, s2.orderId);
    await issue(K, s2.orderId, [{ productId: s2.sugar, quantity: '1' }]);
    await expect(db.withTenant(K, c => mfg.cancel(c, K.userId, s2.orderId))).rejects.toThrow(/cannot be cancelled/);
  });
  it('only BOM materials can be issued to an order, and the production report lists completed orders', async () => {
    const s = await scenario(K); await release(K, s.orderId);
    const stranger = await mkProduct(K);
    await expect(issue(K, s.orderId, [{ productId: stranger, quantity: '1' }])).rejects.toThrow(/not a material/);
    await issue(K, s.orderId, [{ productId: s.flour, quantity: '4.4' }, { productId: s.sugar, quantity: '2' }]);
    await db.withTenant(K, c => mfg.complete(c, K.userId, s.orderId, { goodQty: '20' }));
    const rep = await db.withTenant(K, c => mfg.productionReport(c));
    expect(rep.map((r: any) => r.order_no)).toContain((await getOrder(K, s.orderId)).order_no);
  });
});

// ======================= SALES / POS =======================
type SL = { productId: string; quantity: string; unitId?: string; unitPrice?: string; discountPct?: string };
const CTX0 = { allowPriceOverride: false, maxDiscountPct: '0' };
const sell = (t: T, lines: SL[], payments: { method: string; amount: string }[], extra: any = {}, ctx = CTX0) =>
  db.withTenant(t, c => sales.createSale(c, t.userId, { warehouseId: t.wh, idempotencyKey: 's-' + rnd(), lines, payments, ...extra }, ctx));
const saleLines = (t: T, id: string) => db.withTenant(t, async c => (await c.query('SELECT id FROM sale_lines WHERE sale_id=$1 ORDER BY line_no', [id])).rows.map(r => r.id as string));
const refund = (t: T, saleId: string, lines: any[], method = 'cash', extra: any = {}) =>
  db.withTenant(t, c => sales.refund(c, t.userId, saleId, { idempotencyKey: 'r-' + rnd(), refundMethod: method, lines, ...extra }));

describe('POS and sales', () => {
  it('posts a retail sale: revenue, VAT, cash, stock out at cost and COGS in one go', async () => {
    const p = await mkProduct(M); await openStock(M, p, '100', '100');
    const b = await snap(M, 'cash', 'sales', 'vat_output', 'cogs', 'inventory');
    const s = await sell(M, [{ productId: p, quantity: '2' }], [{ method: 'cash', amount: '322.50' }]);
    expect(s).toMatchObject({ net: '300.00', tax: '22.50', total: '322.50', cogs: '200.00' });
    expect((await stock(M, p)).q).toBe('98.000000');
    const a = await snap(M, 'cash', 'sales', 'vat_output', 'cogs', 'inventory');
    expect(a.cash - b.cash).toBeCloseTo(322.5, 2); expect(a.sales - b.sales).toBeCloseTo(-300, 2); expect(a.vat_output - b.vat_output).toBeCloseTo(-22.5, 2);
    expect(a.cogs - b.cogs).toBeCloseTo(200, 2); expect(a.inventory - b.inventory).toBeCloseTo(-200, 2);
  });
  it('takes prices from the server: overrides need permission, discounts need permission and are capped', async () => {
    const p = await mkProduct(M); await openStock(M, p, '50', '100');
    await expect(sell(M, [{ productId: p, quantity: '1', unitPrice: '1' }], [{ method: 'cash', amount: '1' }])).rejects.toThrow(/override prices/);
    const o = await sell(M, [{ productId: p, quantity: '1', unitPrice: '140' }], [{ method: 'cash', amount: '150.50' }], {}, { allowPriceOverride: true, maxDiscountPct: '0' });
    expect(o.net).toBe('140.00');
    await expect(sell(M, [{ productId: p, quantity: '1', discountPct: '10' }], [{ method: 'cash', amount: '1' }])).rejects.toThrow(/exceeds your limit/);
    const d = await sell(M, [{ productId: p, quantity: '1', discountPct: '10' }], [{ method: 'cash', amount: '145.13' }], {}, { allowPriceOverride: false, maxDiscountPct: '15' });
    expect(d).toMatchObject({ net: '135.00', tax: '10.13', total: '145.13' });          // 150 - 15 = 135; 7.5% = 10.125 -> 10.13
    await expect(sell(M, [{ productId: p, quantity: '1', discountPct: '20' }], [{ method: 'cash', amount: '1' }], {}, { allowPriceOverride: false, maxDiscountPct: '15' })).rejects.toThrow(/exceeds your limit/);
  });
  it('applies the wholesale price list for wholesale sales', async () => {
    const p = await mkProduct(M); await openStock(M, p, '10', '100');
    expect(await sell(M, [{ productId: p, quantity: '1' }], [{ method: 'cash', amount: '129.00' }], { channel: 'wholesale' })).toMatchObject({ net: '120.00', tax: '9.00', total: '129.00' });
  });
  it('sells by the carton: price x24, stock reduced by 24 pieces, cost x24', async () => {
    const p = await mkProduct(M); await openStock(M, p, '100', '100');
    expect(await sell(M, [{ productId: p, quantity: '1', unitId: M.carton }], [{ method: 'cash', amount: '3870.00' }])).toMatchObject({ net: '3600.00', tax: '270.00', cogs: '2400.00' });
    expect((await stock(M, p)).q).toBe('76.000000');
  });
  it('handles tax-inclusive pricing (prices already contain VAT)', async () => {
    const p = await mkProduct(I, { retail_price: '107.50' }); await openStock(I, p, '10', '50');
    expect(await sell(I, [{ productId: p, quantity: '1' }], [{ method: 'cash', amount: '107.50' }])).toMatchObject({ net: '100.00', tax: '7.50', total: '107.50' });
  });
  it('is atomic: one short line cancels the whole sale', async () => {
    const a = await mkProduct(M), b = await mkProduct(M); await openStock(M, a, '10', '100'); await openStock(M, b, '1', '100');
    const key = 'atomic-' + rnd();
    await expect(sell(M, [{ productId: a, quantity: '1' }, { productId: b, quantity: '999' }], [{ method: 'cash', amount: '161250.00' }], { idempotencyKey: key })).rejects.toThrow(/Insufficient stock/);
    expect((await stock(M, a)).q).toBe('10.000000');
    expect(await db.withTenant(M, async c => (await c.query('SELECT 1 FROM sales WHERE idempotency_key=$1', [key])).rowCount)).toBe(0);
  });
  it('ignores a repeated request (idempotency): stock and money move once', async () => {
    const p = await mkProduct(M); await openStock(M, p, '10', '100');
    const key = 'once-' + rnd(), args: [SL[], any[], any] = [[{ productId: p, quantity: '1' }], [{ method: 'cash', amount: '161.25' }], { idempotencyKey: key }];
    const first = await sell(M, ...args), again = await sell(M, ...args);
    expect(again).toMatchObject({ id: first.id, duplicate: true }); expect((await stock(M, p)).q).toBe('9.000000');
  });
  it('requires payments to equal the total and supports split tenders', async () => {
    const p = await mkProduct(M); await openStock(M, p, '10', '100');
    await expect(sell(M, [{ productId: p, quantity: '2' }], [{ method: 'cash', amount: '300' }])).rejects.toThrow(/must equal the sale total/);
    const b = await snap(M, 'cash', 'bank');
    await sell(M, [{ productId: p, quantity: '2' }], [{ method: 'cash', amount: '100' }, { method: 'card', amount: '222.50' }]);
    const a = await snap(M, 'cash', 'bank');
    expect(a.cash - b.cash).toBeCloseTo(100, 2); expect(a.bank - b.bank).toBeCloseTo(222.5, 2);
  });
  it('never oversells the last unit under concurrent sales', async () => {
    const p = await mkProduct(M); await openStock(M, p, '1', '100');
    const r = await Promise.allSettled(Array.from({ length: 5 }, () => sell(M, [{ productId: p, quantity: '1' }], [{ method: 'cash', amount: '161.25' }])));
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect((await stock(M, p)).q).toBe('0.000000');
  });
  it('sells services without touching stock or COGS', async () => {
    const svc = await mkProduct(M, { product_type: 'service', track_stock: false, retail_price: '500' });
    const b = await snap(M, 'cogs');
    const sv = await sell(M, [{ productId: svc, quantity: '1' }], [{ method: 'cash', amount: '537.50' }]);
    expect(sv.net).toBe('500.00'); expect(Number(sv.cogs)).toBe(0);
    expect((await snap(M, 'cogs')).cogs).toBeCloseTo(b.cogs, 2);
  });
  it('enforces customer credit limits, tracks the balance, and settles it with receipts', async () => {
    const cust = await db.withTenant(M, c => cat.create(c, M.userId, 'customers', { code: 'C-' + rnd(), name: 'Credit Customer', credit_limit: '500' }));
    const p = await mkProduct(M); await openStock(M, p, '20', '100');
    await expect(sell(M, [{ productId: p, quantity: '1' }], [{ method: 'credit', amount: '161.25' }])).rejects.toThrow(/needs a customer/);
    const b = await bal(M, 'accounts_receivable');
    await sell(M, [{ productId: p, quantity: '2' }], [{ method: 'credit', amount: '322.50' }], { customerId: cust.id });
    await expect(sell(M, [{ productId: p, quantity: '2' }], [{ method: 'credit', amount: '322.50' }], { customerId: cust.id })).rejects.toThrow(/Credit limit exceeded/);
    expect((await bal(M, 'accounts_receivable')) - b).toBeCloseTo(322.5, 2);
    const rc = (amount: string, key: string) => db.withTenant(M, c => sales.receipt(c, M.userId, { customerId: cust.id, amount, method: 'bank', idempotencyKey: key }));
    await rc('200', 'rc1'); expect((await rc('200', 'rc1')).duplicate).toBe(true);
    expect((await db.withTenant(M, c => sales.customerBalance(c, cust.id))).outstanding).toBe('122.50');
    await expect(rc('500', 'rc2')).rejects.toThrow(/exceeds the outstanding/);
  });
  it('refunds partially then fully, restocking at the ORIGINAL cost and reversing revenue, VAT and COGS', async () => {
    const p = await mkProduct(M); await openStock(M, p, '10', '100');
    const s = await sell(M, [{ productId: p, quantity: '2' }], [{ method: 'cash', amount: '322.50' }]); const [line] = await saleLines(M, s.id);
    const b = await snap(M, 'cash', 'sales', 'vat_output', 'inventory', 'cogs');
    expect(await refund(M, s.id, [{ saleLineId: line, quantity: '1' }])).toMatchObject({ net: '150.00', tax: '11.25', gross: '161.25' });
    expect((await stock(M, p)).q).toBe('9.000000');
    const a = await snap(M, 'cash', 'sales', 'vat_output', 'inventory', 'cogs');
    expect(a.cash - b.cash).toBeCloseTo(-161.25, 2); expect(a.sales - b.sales).toBeCloseTo(150, 2); expect(a.vat_output - b.vat_output).toBeCloseTo(11.25, 2);
    expect(a.inventory - b.inventory).toBeCloseTo(100, 2); expect(a.cogs - b.cogs).toBeCloseTo(-100, 2);
    await expect(refund(M, s.id, [{ saleLineId: line, quantity: '2' }])).rejects.toThrow(/remains refundable/);
    expect(await refund(M, s.id, [{ saleLineId: line, quantity: '1' }])).toMatchObject({ net: '150.00', tax: '11.25' });
    await expect(refund(M, s.id, [{ saleLineId: line, quantity: '1' }])).rejects.toThrow(/remains refundable/);
  });
  it('reports revenue, COGS and margin from COST, net of returns', async () => {
    const p = await mkProduct(M, { code: 'RPT-' + rnd() }); await openStock(M, p, '10', '100');
    const s = await sell(M, [{ productId: p, quantity: '2' }], [{ method: 'cash', amount: '322.50' }]); const [line] = await saleLines(M, s.id);
    await refund(M, s.id, [{ saleLineId: line, quantity: '1' }]);
    const row = (await db.withTenant(M, c => sales.salesByProduct(c))).find((r: any) => r.code.startsWith('RPT-') && r.qty_sold === '2.000000' && r.revenue === '150.00');
    expect(row).toMatchObject({ revenue: '150.00', cogs: '100.00', gross_profit: '50.00', margin_pct: '33.33' });
  });
  it('tracks cashier shifts: expected cash, recorded variance, one open shift per user, no sales on closed shifts', async () => {
    const p = await mkProduct(M); await openStock(M, p, '10', '100');
    const sh = await db.withTenant(M, c => sales.openShift(c, M.userId, { warehouseId: M.wh, openingFloat: '100' }));
    await expect(db.withTenant(M, c => sales.openShift(c, M.userId, { warehouseId: M.wh }))).rejects.toThrow(/already have an open shift/);
    await sell(M, [{ productId: p, quantity: '2' }], [{ method: 'cash', amount: '322.50' }], { shiftId: sh.id });
    const closed = await db.withTenant(M, c => sales.closeShift(c, M.userId, sh.id, { countedCash: '420' }));
    expect(closed).toMatchObject({ expectedCash: '422.50', variance: '-2.50' });
    await expect(sell(M, [{ productId: p, quantity: '1' }], [{ method: 'cash', amount: '161.25' }], { shiftId: sh.id })).rejects.toThrow(/closed/);
  });
  it('sales records cannot be edited', async () => {
    await expect(db.withTenant(M, c => c.query('UPDATE sale_lines SET unit_price=1'))).rejects.toThrow(/append-only/);
    await expect(db.withTenant(M, c => c.query('DELETE FROM sales'))).rejects.toThrow(/append-only/);
  });
  it('isolates tenants: another company cannot sell from or refund your sale', async () => {
    const p = await mkProduct(M); await openStock(M, p, '5', '100');
    const s = await sell(M, [{ productId: p, quantity: '1' }], [{ method: 'cash', amount: '161.25' }]); const [line] = await saleLines(M, s.id);
    await expect(sell(K, [{ productId: p, quantity: '1' }], [{ method: 'cash', amount: '1' }])).rejects.toThrow(/Unknown product/);
    await expect(refund(K, s.id, [{ saleLineId: line, quantity: '1' }])).rejects.toThrow(/not found/);
  });
});

// ======================= FINANCIAL STATEMENTS =======================
describe('financial statements', () => {
  it('trial balance balances and the statements reconcile to the stock ledger', async () => {
    const p = await mkProduct(G); await openStock(G, p, '10', '100');                  // Dr Inventory 1000 / Cr Equity 1000
    await sell(G, [{ productId: p, quantity: '4' }], [{ method: 'cash', amount: '600' }]);   // revenue 600, COGS 400, no tax
    const tb = await db.withTenant(G, c => fin.trialBalance(c));
    expect(tb.balanced).toBe(true); expect(tb.totalDebit).toBe(tb.totalCredit);
    const pl = await db.withTenant(G, c => fin.profitAndLoss(c));
    const n = (x: string) => Number(x);
    expect(n(pl.revenue)).toBeCloseTo(600, 2); expect(n(pl.cogs)).toBeCloseTo(400, 2); expect(n(pl.grossProfit)).toBeCloseTo(200, 2);
    expect(n(pl.expenses)).toBeCloseTo(0, 2); expect(n(pl.netProfit)).toBeCloseTo(200, 2);
    const bs = await db.withTenant(G, c => fin.balanceSheet(c));
    expect(n(bs.assets)).toBeCloseTo(1200, 2); expect(n(bs.liabilities)).toBeCloseTo(0, 2); expect(n(bs.equity)).toBeCloseTo(1000, 2);
    expect(n(bs.currentEarnings)).toBeCloseTo(200, 2); expect(bs.balanced).toBe(true);
    const gl = await bal(G, 'inventory');
    const val = await db.withTenant(G, c => ops.valuation(c));
    expect(Number(val.total)).toBeCloseTo(gl, 2);                                         // GL inventory == stock valuation (600)
  });
  it('filters the profit and loss by date', async () => {
    expect(Number((await db.withTenant(G, c => fin.profitAndLoss(c, '2099-01-01', '2099-12-31'))).revenue)).toBe(0);
    expect(Number((await db.withTenant(G, c => fin.profitAndLoss(c, '1999-01-01', '1999-12-31'))).netProfit)).toBe(0);
    await expect(db.withTenant(G, c => fin.profitAndLoss(c, 'yesterday'))).rejects.toThrow(/YYYY-MM-DD/);
  });
  it('balance sheet and trial balance hold for the busiest company too (manufacturing + sales + refunds + credit)', async () => {
    const bs = await db.withTenant(M, c => fin.balanceSheet(c)); const tb = await db.withTenant(M, c => fin.trialBalance(c));
    expect(bs.balanced).toBe(true); expect(tb.balanced).toBe(true);
    const k = await db.withTenant(K, c => fin.balanceSheet(c));
    expect(k.balanced).toBe(true);
  });
  it('every journal in every scenario balances', async () => {
    for (const t of [K, M, I, G]) {
      const bad = await db.withTenant(t, async c => (await c.query('SELECT count(*)::int n FROM (SELECT entry_id FROM journal_lines GROUP BY entry_id HAVING sum(debit)<>sum(credit)) x')).rows[0].n);
      expect(bad).toBe(0);
    }
  });
});

describe('roles', () => {
  it('cashiers sell but cannot refund, run reports or release production; managers can', () => {
    expect(hasPermission(ROLE_PERMS['Cashier'], 'sales.pos.create')).toBe(true);
    expect(hasPermission(ROLE_PERMS['Cashier'], 'sales.refund.create')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Cashier'], 'reports.finance.view')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Cashier'], 'manufacturing.order.release')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Sales Manager'], 'sales.refund.create')).toBe(true);
    expect(hasPermission(ROLE_PERMS['Production Manager'], 'manufacturing.order.complete')).toBe(true);
    expect(hasPermission(ROLE_PERMS['Production Manager'], 'procurement.po.approve')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Accountant'], 'reports.finance.view')).toBe(true);
  });
});
