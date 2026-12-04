/** Stage 8: restaurant orders, kitchen display, recipe-linked stock deduction, waste, food cost. Needs Postgres (see README). */
import { migrate } from '../scripts/migrate';
import { DbService } from '../src/db/db.service';
import { AuthService, ROLE_PERMS } from '../src/auth/auth.service';
import { hasPermission } from '../src/auth/guards';
import { AccountingService } from '../src/accounting/accounting.service';
import { AuditService } from '../src/common/audit.service';
import { InventoryService } from '../src/inventory/inventory.service';
import { CatalogService } from '../src/inventory/catalog.service';
import { SettingsService } from '../src/procurement/settings.service';
import { ManufacturingService } from '../src/manufacturing/manufacturing.service';
import { RestaurantService } from '../src/restaurant/restaurant.service';
import { FinanceService } from '../src/finance/finance.service';

const ADMIN = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/velto';
process.env.DATABASE_URL ??= 'postgres://velto_app:velto_app_dev@localhost:5432/velto';
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-1234';

const db = new DbService(), auth = new AuthService(db), inv = new InventoryService(), audit = new AuditService(), acc = new AccountingService();
const cat = new CatalogService(audit), settings = new SettingsService(audit), mfg = new ManufacturingService(inv, acc, audit), rest = new RestaurantService(inv, acc, audit), fin = new FinanceService();
const rnd = () => Math.random().toString(36).slice(2, 10);
const TODAY = new Date().toISOString().slice(0, 10);

type T = { companyId: string; userId: string; pcs: string; wh: string; br: string; t1: string; t2: string };
async function seedT(extra: any = {}): Promise<T> {
  const { companyId, userId } = await auth.registerCompany({ slug: 'co-' + rnd(), name: 'Resto Co', industry: 'restaurant', email: `a${rnd()}@t.com`, fullName: 'Admin', password: 'correct-horse-battery' });
  return db.withTenant({ companyId, userId }, async c => {
    await acc.seedDefaultChart(c);
    await settings.update(c, userId, { allow_self_approval: true, ...extra });
    const pcs = (await cat.create(c, userId, 'units', { code: 'pc', name: 'Piece' })).id as string;
    const br = (await cat.create(c, userId, 'branches', { code: 'HQ', name: 'HQ' })).id as string;
    const wh = (await cat.create(c, userId, 'warehouses', { branch_id: br, code: 'K1', name: 'Kitchen store' })).id as string;
    const t1 = (await rest.createTable(c, userId, { branchId: br, code: 'T1', seats: 4 })).id as string;
    const t2 = (await rest.createTable(c, userId, { branchId: br, code: 'T2', seats: 2 })).id as string;
    return { companyId, userId, pcs, wh, br, t1, t2 };
  });
}
const mkProduct = (t: T, extra: any = {}) => db.withTenant(t, async c =>
  (await cat.create(c, t.userId, 'products', { code: 'P-' + rnd(), name: 'Item', product_type: 'retail', base_unit_id: t.pcs, ...extra })).id as string);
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
const qty = (t: T, p: string) => db.withTenant(t, async c => (await c.query('SELECT quantity::text q FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2', [p, t.wh])).rows[0]?.q ?? '0.000000');

/** A burger: recipe = 1 bun (cost 20) + 1 patty (cost 80) = cost 100 per portion, sold at 500. */
async function dish(t: T, o: { price?: string; station?: string; bun?: string; patty?: string } = {}) {
  const bun = await mkProduct(t, { name: 'Bun', product_type: 'ingredient' }), patty = await mkProduct(t, { name: 'Patty', product_type: 'ingredient' });
  await openStock(t, bun, o.bun ?? '100', '20'); await openStock(t, patty, o.patty ?? '100', '80');
  const product = await mkProduct(t, { name: 'Burger', product_type: 'finished_good' });
  const name = 'Burger-' + rnd();
  const menu = await db.withTenant(t, async c => {
    const b = await mfg.createBom(c, t.userId, { productId: product, outputQty: '1', lines: [{ componentProductId: bun, quantity: '1' }, { componentProductId: patty, quantity: '1' }] });
    await mfg.activateBom(c, t.userId, b.id);
    return rest.createMenuItem(c, t.userId, { productId: product, name, station: o.station ?? 'grill', price: o.price ?? '500' });
  });
  return { bun, patty, product, menu: menu.id as string, name };
}
const place = (t: T, lines: any[], extra: any = {}) => db.withTenant(t, c => rest.placeOrder(c, t.userId, { warehouseId: t.wh, orderType: 'takeaway', idempotencyKey: 'o-' + rnd(), lines, ...extra }));
const lines = (t: T, orderId: string) => db.withTenant(t, async c => (await rest.getOrder(c, orderId)).lines as any[]);
const step = (t: T, lineId: string, ...to: string[]) => (async () => { for (const s of to) await db.withTenant(t, c => rest.setLineStatus(c, t.userId, lineId, s)); })();
const pay = (t: T, orderId: string, amount: string, extra: any = {}, ctx = { maxDiscountPct: '0' }, method = 'cash') =>
  db.withTenant(t, c => rest.pay(c, t.userId, orderId, { idempotencyKey: 'p-' + rnd(), payments: [{ method, amount }], ...extra }, ctx));

let R: T, S: T, I: T;
beforeAll(async () => { await migrate(ADMIN); [R, S, I] = await Promise.all([seedT({ sales_tax_pct: '7.5', service_charge_pct: '10' }), seedT({ restaurant_deduct_on: 'served' }), seedT({ sales_tax_pct: '7.5', prices_include_tax: true })]); });
afterAll(async () => { await db.close(); });

describe('recipe-linked stock deduction', () => {
  it('deducts the recipe ingredients when the kitchen accepts, books food cost, and never deducts twice', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '2' }]), [l] = await lines(R, o.id);
    expect(await qty(R, d.bun)).toBe('100.000000');                       // placing an order alone does not touch stock
    const b = await snap(R, 'cogs', 'inventory');
    await step(R, l.id, 'accepted');
    expect(await qty(R, d.bun)).toBe('98.000000'); expect(await qty(R, d.patty)).toBe('98.000000');
    await step(R, l.id, 'preparing', 'ready', 'served');
    await pay(R, o.id, '1182.50');
    expect(await qty(R, d.bun)).toBe('98.000000');                        // accepted, served and paid: still deducted once
    const a = await snap(R, 'cogs', 'inventory');
    expect(a.cogs - b.cogs).toBeCloseTo(200, 2); expect(a.inventory - b.inventory).toBeCloseTo(-200, 2);   // 2 x (20 + 80)
  });
  it('deducts a product with no recipe as itself, and modifier ingredients as well', async () => {
    const soda = await mkProduct(R, { name: 'Soda' }); await openStock(R, soda, '50', '30');
    const sm = await db.withTenant(R, c => rest.createMenuItem(c, R.userId, { productId: soda, name: 'Soda-' + rnd(), station: 'drinks', price: '100' }));
    const o1 = await place(R, [{ menuItemId: sm.id, quantity: '3' }]); await step(R, (await lines(R, o1.id))[0].id, 'accepted');
    expect(await qty(R, soda)).toBe('47.000000');
    const d = await dish(R), cheese = await mkProduct(R, { name: 'Cheese' }); await openStock(R, cheese, '20', '10');
    const mod = await db.withTenant(R, c => rest.addModifier(c, R.userId, d.menu, { name: 'Extra cheese', priceDelta: '50', productId: cheese, quantity: '1' }));
    const b = await bal(R, 'cogs');
    const o2 = await place(R, [{ menuItemId: d.menu, quantity: '2', modifierIds: [mod.id] }]); const [l2] = await lines(R, o2.id);
    expect(l2.line_net).toBe('1100.00');                                  // 2 x (500 + 50)
    await step(R, l2.id, 'accepted');
    expect(await qty(R, cheese)).toBe('18.000000');
    expect((await bal(R, 'cogs')) - b).toBeCloseTo(220, 2);               // 2 x (100 + 10)
    const other = await dish(R);
    await expect(place(R, [{ menuItemId: other.menu, quantity: '1', modifierIds: [mod.id] }])).rejects.toThrow(/modifier does not belong/);
  });
  it('refuses to accept an order that the kitchen cannot make, and changes nothing', async () => {
    const d = await dish(R, { patty: '1' }), o = await place(R, [{ menuItemId: d.menu, quantity: '2' }]), [l] = await lines(R, o.id);
    await expect(step(R, l.id, 'accepted')).rejects.toThrow(/Insufficient stock/);
    expect((await lines(R, o.id))[0].status).toBe('new');
    expect(await qty(R, d.bun)).toBe('100.000000');
  });
  it('can deduct at serving time instead (company setting) and still deducts at payment if the guest pays first', async () => {
    const d = await dish(S), o = await place(S, [{ menuItemId: d.menu, quantity: '1' }]), [l] = await lines(S, o.id);
    await step(S, l.id, 'accepted', 'preparing', 'ready');
    expect(await qty(S, d.bun)).toBe('100.000000');
    await step(S, l.id, 'served'); expect(await qty(S, d.bun)).toBe('99.000000');
    const o2 = await place(S, [{ menuItemId: d.menu, quantity: '1' }]);                // paid straight away: revenue and food cost still land together
    const b = await bal(S, 'cogs'); await pay(S, o2.id, '500');
    expect(await qty(S, d.bun)).toBe('98.000000'); expect((await bal(S, 'cogs')) - b).toBeCloseTo(100, 2);
  });
});

describe('cancellations and waste', () => {
  it('cancelling before preparation returns the stock at the original cost and reverses the food cost', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '1' }]), [l] = await lines(R, o.id);
    const b = await snap(R, 'cogs', 'inventory'); await step(R, l.id, 'accepted');
    expect(await qty(R, d.bun)).toBe('99.000000');
    const r = await db.withTenant(R, c => rest.cancelLine(c, R.userId, l.id, 'guest left'));
    expect(r).toMatchObject({ status: 'cancelled', wasted: false });
    expect(await qty(R, d.bun)).toBe('100.000000');
    const a = await snap(R, 'cogs', 'inventory'); expect(a.cogs - b.cogs).toBeCloseTo(0, 2); expect(a.inventory - b.inventory).toBeCloseTo(0, 2);
  });
  it('cancelling after cooking started is WASTE: stock stays gone and the cost moves from COGS to waste', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '1' }]), [l] = await lines(R, o.id);
    const b = await snap(R, 'cogs', 'inventory_adjustment'); await step(R, l.id, 'accepted', 'preparing');
    expect(await db.withTenant(R, c => rest.cancelLine(c, R.userId, l.id, 'dropped'))).toMatchObject({ wasted: true });
    expect(await qty(R, d.bun)).toBe('99.000000');
    const a = await snap(R, 'cogs', 'inventory_adjustment');
    expect(a.cogs - b.cogs).toBeCloseTo(0, 2); expect(a.inventory_adjustment - b.inventory_adjustment).toBeCloseTo(100, 2);
    const st = (await lines(R, o.id))[0].stock_state; expect(st).toBe('wasted');
  });
  it('food cooked under the "deduct when served" setting and then cancelled is deducted as waste', async () => {
    const d = await dish(S), o = await place(S, [{ menuItemId: d.menu, quantity: '1' }]), [l] = await lines(S, o.id);
    const b = await snap(S, 'cogs', 'inventory_adjustment', 'inventory'); await step(S, l.id, 'accepted', 'preparing');
    await db.withTenant(S, c => rest.cancelLine(c, S.userId, l.id, 'burnt'));
    expect(await qty(S, d.bun)).toBe('99.000000');
    const a = await snap(S, 'cogs', 'inventory_adjustment', 'inventory');
    expect(a.inventory_adjustment - b.inventory_adjustment).toBeCloseTo(100, 2); expect(a.inventory - b.inventory).toBeCloseTo(-100, 2); expect(a.cogs - b.cogs).toBeCloseTo(0, 2);
  });
  it('requires a reason, refuses served lines, and voiding an order cancels every line', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '1' }, { menuItemId: d.menu, quantity: '1' }]), ls = await lines(R, o.id);
    await expect(db.withTenant(R, c => rest.cancelLine(c, R.userId, ls[0].id, ''))).rejects.toThrow(/reason/);
    await step(R, ls[0].id, 'accepted');
    await db.withTenant(R, c => rest.voidOrder(c, R.userId, o.id, 'table left'));
    expect(await qty(R, d.bun)).toBe('100.000000');
    expect((await db.withTenant(R, c => rest.getOrder(c, o.id))).status).toBe('cancelled');
    await expect(db.withTenant(R, c => rest.voidOrder(c, R.userId, o.id, 'again'))).rejects.toThrow(/cancelled/);
    const o2 = await place(R, [{ menuItemId: d.menu, quantity: '1' }]); const [l2] = await lines(R, o2.id);
    await step(R, l2.id, 'accepted', 'preparing', 'ready', 'served');
    await expect(db.withTenant(R, c => rest.cancelLine(c, R.userId, l2.id, 'late'))).rejects.toThrow(/served line cannot be cancelled/);
  });
  it('records stock waste: reduces stock, posts Dr Waste / Cr Inventory, and ignores a repeated request', async () => {
    const bun = await mkProduct(R, { name: 'Bun' }); await openStock(R, bun, '100', '20');
    const b = await snap(R, 'inventory_adjustment', 'inventory'), key = 'w-' + rnd();
    const w = () => db.withTenant(R, c => rest.recordWaste(c, R.userId, { idempotencyKey: key, warehouseId: R.wh, productId: bun, quantity: '5', reason: 'expired' }));
    expect(await w()).toMatchObject({ amount: '100.00', duplicate: false }); expect((await w()).duplicate).toBe(true);
    expect(await qty(R, bun)).toBe('95.000000');
    const a = await snap(R, 'inventory_adjustment', 'inventory'); expect(a.inventory_adjustment - b.inventory_adjustment).toBeCloseTo(100, 2); expect(a.inventory - b.inventory).toBeCloseTo(-100, 2);
    await expect(db.withTenant(R, c => rest.recordWaste(c, R.userId, { idempotencyKey: 'x' + rnd(), warehouseId: R.wh, productId: bun, quantity: '1' }))).rejects.toThrow(/reason/);
  });
});

describe('kitchen display', () => {
  it('routes lines to their station and enforces the order new > accepted > preparing > ready > served', async () => {
    const grill = await dish(R, { station: 'grill' }), cold = await dish(R, { station: 'cold' });
    const o = await place(R, [{ menuItemId: grill.menu, quantity: '1' }, { menuItemId: cold.menu, quantity: '1' }]); const [lg, lc] = await lines(R, o.id);
    const ids = (rows: any[]) => rows.map(r => r.line_id);
    const g = await db.withTenant(R, c => rest.kitchen(c, 'grill')), k = await db.withTenant(R, c => rest.kitchen(c, 'cold'));
    expect(ids(g)).toContain(lg.id); expect(ids(g)).not.toContain(lc.id); expect(ids(k)).toContain(lc.id);
    await expect(step(R, lg.id, 'preparing')).rejects.toThrow(/can only move to 'accepted'/);
    await step(R, lg.id, 'accepted', 'preparing', 'ready', 'served');
    expect(ids(await db.withTenant(R, c => rest.kitchen(c, 'grill')))).not.toContain(lg.id);
    await expect(step(R, lg.id, 'served')).rejects.toThrow(/can only move to 'nothing'/);
  });
  it('ignores a repeated order submission (idempotency)', async () => {
    const d = await dish(R), key = 'dupe-' + rnd();
    const a = await place(R, [{ menuItemId: d.menu, quantity: '1' }], { idempotencyKey: key }), b = await place(R, [{ menuItemId: d.menu, quantity: '1' }], { idempotencyKey: key });
    expect(b).toMatchObject({ id: a.id, duplicate: true }); expect(await lines(R, a.id)).toHaveLength(1);
  });
});

describe('payment, tax, service charge', () => {
  it('posts Dr Cash / Cr Sales, Service Charge and VAT (1000 + 10% service + 7.5% VAT = 1182.50)', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '2' }]);
    const b = await snap(R, 'cash', 'sales', 'service_charge', 'vat_output');
    expect(await pay(R, o.id, '1182.50')).toMatchObject({ net: '1000.00', serviceCharge: '100.00', tax: '82.50', total: '1182.50', cogs: '200.00' });
    const a = await snap(R, 'cash', 'sales', 'service_charge', 'vat_output');
    expect(a.cash - b.cash).toBeCloseTo(1182.5, 2); expect(a.sales - b.sales).toBeCloseTo(-1000, 2);
    expect(a.service_charge - b.service_charge).toBeCloseTo(-100, 2); expect(a.vat_output - b.vat_output).toBeCloseTo(-82.5, 2);
  });
  it('caps discounts by the cashier\'s limit and applies them before service charge and tax', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '2' }]);
    await expect(pay(R, o.id, '1064.25', { discountPct: '10' }, { maxDiscountPct: '0' })).rejects.toThrow(/exceeds your limit/);
    expect(await pay(R, o.id, '1064.25', { discountPct: '10' }, { maxDiscountPct: '15' })).toMatchObject({ discount: '100.00', serviceCharge: '90.00', tax: '74.25', total: '1064.25' });
  });
  it('requires payments to equal the total, supports split tenders, and a retry cannot charge twice', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '2' }]);
    await expect(pay(R, o.id, '1000')).rejects.toThrow(/must equal the order total/);
    const key = 'pay-' + rnd(), body = { idempotencyKey: key, payments: [{ method: 'cash', amount: '500' }, { method: 'card', amount: '682.50' }] };
    const b = await snap(R, 'cash', 'bank');
    await db.withTenant(R, c => rest.pay(c, R.userId, o.id, body, { maxDiscountPct: '0' }));
    expect((await db.withTenant(R, c => rest.pay(c, R.userId, o.id, body, { maxDiscountPct: '0' }))).duplicate).toBe(true);
    await expect(pay(R, o.id, '1182.50')).rejects.toThrow(/closed/);
    const a = await snap(R, 'cash', 'bank'); expect(a.cash - b.cash).toBeCloseTo(500, 2); expect(a.bank - b.bank).toBeCloseTo(682.5, 2);
  });
  it('handles tax-inclusive menu prices (107.50 contains 7.50 VAT)', async () => {
    const p = await mkProduct(I, { name: 'Tea' }); await openStock(I, p, '10', '50');
    const m = await db.withTenant(I, c => rest.createMenuItem(c, I.userId, { productId: p, name: 'Tea-' + rnd(), station: 'drinks', price: '107.50' }));
    const o = await place(I, [{ menuItemId: m.id, quantity: '1' }]), b = await snap(I, 'sales', 'vat_output');
    expect(await pay(I, o.id, '107.50')).toMatchObject({ tax: '7.50', total: '107.50' });
    const a = await snap(I, 'sales', 'vat_output'); expect(a.sales - b.sales).toBeCloseTo(-100, 2); expect(a.vat_output - b.vat_output).toBeCloseTo(-7.5, 2);
  });
  it('splits a bill: chosen lines move to a new order and each is paid separately', async () => {
    const d = await dish(R), soda = await mkProduct(R, { name: 'Soda' }); await openStock(R, soda, '20', '30');
    const sm = await db.withTenant(R, c => rest.createMenuItem(c, R.userId, { productId: soda, name: 'Soda-' + rnd(), station: 'drinks', price: '100' }));
    const t1 = (await db.withTenant(R, c => rest.listTables(c))).find((x: any) => x.code === 'T1')!.id;
    const o = await place(R, [{ menuItemId: d.menu, quantity: '1' }, { menuItemId: sm.id, quantity: '1' }, { menuItemId: d.menu, quantity: '1' }], { orderType: 'dine_in', tableId: t1 });
    const ls = await lines(R, o.id), sodaLine = ls.find(l => l.menu_item_id === sm.id);
    await expect(db.withTenant(R, c => rest.splitOrder(c, R.userId, o.id, { idempotencyKey: 'sp' + rnd(), lineIds: ls.map(l => l.id) }))).rejects.toThrow(/at least one line/);
    const sp = await db.withTenant(R, c => rest.splitOrder(c, R.userId, o.id, { idempotencyKey: 'sp' + rnd(), lineIds: [sodaLine.id] }));
    expect(await lines(R, sp.id)).toHaveLength(1); expect(await lines(R, o.id)).toHaveLength(2);
    expect(await pay(R, o.id, '1182.50')).toMatchObject({ net: '1000.00' });
    expect(await pay(R, sp.id, '118.25')).toMatchObject({ net: '100.00', serviceCharge: '10.00', tax: '8.25', total: '118.25' });
    expect(await qty(R, soda)).toBe('19.000000');
  });
  it('lets the kitchen finish lines after payment without deducting again, and freezes the money', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '1' }]), [l] = await lines(R, o.id);
    await pay(R, o.id, '591.25');                                          // quick service: paid first
    expect(await qty(R, d.bun)).toBe('99.000000');
    await step(R, l.id, 'accepted', 'preparing', 'ready', 'served');
    expect(await qty(R, d.bun)).toBe('99.000000');
    await expect(db.withTenant(R, c => c.query('UPDATE restaurant_orders SET total=1 WHERE id=$1', [o.id]))).rejects.toThrow(/immutable/);
    await expect(db.withTenant(R, c => c.query('UPDATE restaurant_order_lines SET line_net=1 WHERE order_id=$1', [o.id]))).rejects.toThrow(/immutable/);
    await expect(db.withTenant(R, c => c.query('DELETE FROM restaurant_orders WHERE id=$1', [o.id]))).rejects.toThrow(/append-only/);
  });
});

describe('tables, reservations, reports, isolation', () => {
  it('shows table status from live data and blocks overlapping reservations', async () => {
    const soon = new Date(Date.now() + 3600e3).toISOString(), later = new Date(Date.now() + 5 * 86400e3).toISOString();
    const r1 = await db.withTenant(R, c => rest.createReservation(c, R.userId, { tableId: R.t2, guestName: 'Ada', partySize: 2, reservedFor: soon }));
    await expect(db.withTenant(R, c => rest.createReservation(c, R.userId, { tableId: R.t2, guestName: 'Bola', partySize: 2, reservedFor: new Date(Date.now() + 5400e3).toISOString() }))).rejects.toThrow(/within 2 hours/);
    const status = async (code: string) => (await db.withTenant(R, c => rest.listTables(c))).find((x: any) => x.code === code).status;
    expect(await status('T2')).toBe('reserved');
    await db.withTenant(R, c => rest.cancelReservation(c, R.userId, r1.id));
    expect(await status('T2')).toBe('available');
    await db.withTenant(R, c => rest.createReservation(c, R.userId, { tableId: R.t2, guestName: 'Chi', partySize: 2, reservedFor: later }));
    const d = await dish(R); await place(R, [{ menuItemId: d.menu, quantity: '1' }], { orderType: 'dine_in', tableId: R.t1 });
    expect(await status('T1')).toBe('occupied');
    await expect(place(R, [{ menuItemId: d.menu, quantity: '1' }], { orderType: 'dine_in' })).rejects.toThrow(/needs a table/);
  });
  it('reports food cost % per dish from COST, and wasted cost separately', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '2' }]); await pay(R, o.id, '1182.50');
    const rep = await db.withTenant(R, c => rest.foodCostReport(c)), row = rep.rows.find((r: any) => r.name === d.name);
    expect(row).toMatchObject({ qty: '2.000000', revenue: '1000.00', cogs: '200.00', gross_profit: '800.00', food_cost_pct: '20.00' });
    expect(Number(rep.wasteCost)).toBeGreaterThanOrEqual(0);
  });
  it('isolates restaurants: another company cannot read, pay or cook your orders', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '1' }]), [l] = await lines(R, o.id);
    await expect(db.withTenant(S, c => rest.getOrder(c, o.id))).rejects.toThrow();
    await expect(pay(S, o.id, '1')).rejects.toThrow(/not found/);
    await expect(step(S, l.id, 'accepted')).rejects.toThrow();
    expect((await db.withTenant(S, c => rest.kitchen(c))).map((x: any) => x.line_id)).not.toContain(l.id);
  });
  it('keeps every journal balanced and the balance sheet in balance', async () => {
    for (const t of [R, S, I]) {
      const bad = await db.withTenant(t, async c => (await c.query('SELECT count(*)::int n FROM (SELECT entry_id FROM journal_lines GROUP BY entry_id HAVING sum(debit)<>sum(credit)) x')).rows[0].n);
      expect(bad).toBe(0); expect((await db.withTenant(t, c => fin.balanceSheet(c))).balanced).toBe(true);
    }
  });
  it('maps restaurant roles: waiters order, kitchen cooks, cashiers pay, managers cancel and discount', () => {
    expect(hasPermission(ROLE_PERMS['Waiter'], 'restaurant.order.create')).toBe(true);
    expect(hasPermission(ROLE_PERMS['Waiter'], 'restaurant.order.pay')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Waiter'], 'restaurant.order.cancel')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Kitchen Staff'], 'restaurant.kitchen.update')).toBe(true);
    expect(hasPermission(ROLE_PERMS['Kitchen Staff'], 'restaurant.order.pay')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Cashier'], 'restaurant.order.pay')).toBe(true);
    expect(hasPermission(ROLE_PERMS['Cashier'], 'restaurant.discount.apply')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Restaurant Manager'], 'restaurant.order.cancel')).toBe(true);
    expect(hasPermission(ROLE_PERMS['Restaurant Manager'], 'restaurant.discount.apply')).toBe(true);
  });
});

describe('bill quote and open-order list', () => {
  it('quotes exactly what payment then charges, writes nothing, and respects the discount cap', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '2' }]);
    await expect(db.withTenant(R, c => rest.quote(c, o.id, '10', { maxDiscountPct: '0' }))).rejects.toThrow(/exceeds your limit/);
    const q = await db.withTenant(R, c => rest.quote(c, o.id, '10', { maxDiscountPct: '15' }));
    expect(q).toEqual({ net: '1000.00', discount: '100.00', serviceCharge: '90.00', tax: '74.25', total: '1064.25' });
    expect(await qty(R, d.bun)).toBe('100.000000');                       // quoting deducts nothing
    expect((await db.withTenant(R, c => rest.getOrder(c, o.id))).status).toBe('open');
    expect(await pay(R, o.id, q.total, { discountPct: '10' }, { maxDiscountPct: '15' })).toMatchObject({ total: q.total });
    await expect(db.withTenant(R, c => rest.quote(c, o.id, '0', { maxDiscountPct: '0' }))).rejects.toThrow(/closed/);
  });
  it('lists open orders with their line count, and moves them to closed after payment', async () => {
    const d = await dish(R), o = await place(R, [{ menuItemId: d.menu, quantity: '1' }, { menuItemId: d.menu, quantity: '3' }]);
    const open = await db.withTenant(R, c => rest.listOrders(c, 'open')), row = open.find((x: any) => x.id === o.id);
    expect(row).toMatchObject({ lines: 2, net: '2000.00', status: 'open' });
    await pay(R, o.id, '2365.00');                                         // 2000 + 10% service + 7.5% VAT = 2365.00
    expect((await db.withTenant(R, c => rest.listOrders(c, 'open'))).some((x: any) => x.id === o.id)).toBe(false);
    expect((await db.withTenant(R, c => rest.listOrders(c, 'closed'))).find((x: any) => x.id === o.id)).toMatchObject({ total: '2365.00' });
    await expect(db.withTenant(R, c => rest.listOrders(c, 'bogus'))).rejects.toThrow(/status must be/);
  });
});
