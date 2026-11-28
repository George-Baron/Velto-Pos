/** Stage 2+3 integration tests: core records, transfers, counts, valuation. Needs Postgres (see README). */
import { migrate } from '../scripts/migrate';
import { DbService } from '../src/db/db.service';
import { AuthService, ROLE_PERMS } from '../src/auth/auth.service';
import { hasPermission } from '../src/auth/guards';
import { AuditService } from '../src/common/audit.service';
import { decimal } from '../src/common/validate';
import { InventoryService } from '../src/inventory/inventory.service';
import { CatalogService, entityPerm } from '../src/inventory/catalog.service';
import { InventoryOpsService } from '../src/inventory/inventory-ops.service';

const ADMIN = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/velto';
process.env.DATABASE_URL ??= 'postgres://velto_app:velto_app_dev@localhost:5432/velto';
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-1234';

const db = new DbService(), auth = new AuthService(db), inv = new InventoryService(), audit = new AuditService();
const cat = new CatalogService(audit), ops = new InventoryOpsService(inv, audit);
const rnd = () => Math.random().toString(36).slice(2, 10);

type T = { companyId: string; userId: string; pcs: string; carton: string; wh1: string; wh2: string };

async function seed(): Promise<T> {
  const { companyId, userId } = await auth.registerCompany({ slug: 'co-' + rnd(), name: 'Test Co', industry: 'bakery',
    email: `a${rnd()}@t.com`, fullName: 'Admin', password: 'correct-horse-battery' });
  return db.withTenant({ companyId, userId }, async c => {
    const pcs = (await cat.create(c, userId, 'units', { code: 'pc', name: 'Piece' })).id as string;
    const carton = (await cat.create(c, userId, 'units', { code: 'ctn', name: 'Carton' })).id as string;
    const br = (await cat.create(c, userId, 'branches', { code: 'HQ', name: 'HQ' })).id as string;
    const wh1 = (await cat.create(c, userId, 'warehouses', { branch_id: br, code: 'W1', name: 'Main' })).id as string;
    const wh2 = (await cat.create(c, userId, 'warehouses', { branch_id: br, code: 'W2', name: 'Store' })).id as string;
    return { companyId, userId, pcs, carton, wh1, wh2 };
  });
}
const newProduct = (t: T, extra: any = {}) => db.withTenant(t, async c => {
  const p = await cat.create(c, t.userId, 'products', { code: 'P-' + rnd(), name: 'Item', product_type: 'retail', base_unit_id: t.pcs, retail_price: '9999', ...extra });
  await cat.setProductUnit(c, t.userId, p.id, { unit_id: t.carton, factor: '24' });
  return p.id as string;
});
const receive = (t: T, p: string, wh: string, qty: string, cost: string) => { const k = rnd();
  return db.withTenant(t, c => inv.postMovement(c, { productId: p, warehouseId: wh, unitId: t.pcs, quantity: qty, unitCost: cost, type: 'receipt', refType: 'test', refId: k, idempotencyKey: 'rc-' + k })); };
const bal = (t: T, p: string, wh: string) => db.withTenant(t, async c =>
  (await c.query('SELECT quantity::text q, avg_cost::text a FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2', [p, wh])).rows[0] ?? { q: '0.000000', a: '0.000000' });

let A: T, B: T;
beforeAll(async () => { await migrate(ADMIN); A = await seed(); B = await seed(); });
afterAll(async () => { await db.close(); });

describe('core records', () => {
  it('ignores a client-supplied company_id (mass-assignment protection)', async () => {
    const p = await db.withTenant(A, c => cat.create(c, A.userId, 'products', { code: 'INJ-' + rnd(), name: 'x', product_type: 'retail', base_unit_id: A.pcs, company_id: B.companyId }));
    expect(p.company_id).toBe(A.companyId);
  });
  it('rejects duplicate product codes within a company', async () => {
    const code = 'DUP-' + rnd();
    await db.withTenant(A, c => cat.create(c, A.userId, 'products', { code, name: 'a', product_type: 'retail', base_unit_id: A.pcs }));
    await expect(db.withTenant(A, c => cat.create(c, A.userId, 'products', { code, name: 'b', product_type: 'retail', base_unit_id: A.pcs }))).rejects.toThrow(/Duplicate/);
  });
  it('allows the same barcode in different companies but not twice in one', async () => {
    const bc = '6001' + rnd();
    const mk = (t: T) => db.withTenant(t, c => cat.create(c, t.userId, 'products', { code: 'BC-' + rnd(), name: 'b', product_type: 'retail', base_unit_id: t.pcs, barcode: bc }));
    await mk(A); await mk(B);
    await expect(mk(A)).rejects.toThrow(/Duplicate/);
  });
  it('rejects links to another tenant (unit and category)', async () => {
    await expect(db.withTenant(B, c => cat.create(c, B.userId, 'products', { code: 'X-' + rnd(), name: 'x', product_type: 'retail', base_unit_id: A.pcs }))).rejects.toThrow(/does not exist/);
    const catA = await db.withTenant(A, c => cat.create(c, A.userId, 'categories', { name: 'Drinks' }));
    await expect(db.withTenant(B, c => cat.create(c, B.userId, 'products', { code: 'Y-' + rnd(), name: 'y', product_type: 'retail', base_unit_id: B.pcs, category_id: catA.id }))).rejects.toThrow(/does not exist/);
  });
  it('rejects missing required fields and invalid enum values', async () => {
    await expect(db.withTenant(A, c => cat.create(c, A.userId, 'products', { name: 'no code' }))).rejects.toThrow(/code is required/);
    await expect(db.withTenant(A, c => cat.create(c, A.userId, 'products', { code: 'E-' + rnd(), name: 'e', product_type: 'banana', base_unit_id: A.pcs }))).rejects.toThrow();
  });
  it('writes before/after to the audit log on update', async () => {
    const id = await newProduct(A);
    await db.withTenant(A, c => cat.update(c, A.userId, 'products', id, { name: 'Renamed', retail_price: '123.5' }));
    const row = await db.withTenant(A, async c => (await c.query(`SELECT before->>'name' b, after->>'name' a FROM audit_log WHERE entity='products' AND entity_id=$1 AND action='products.update'`, [id])).rows[0]);
    expect(row).toEqual({ b: 'Item', a: 'Renamed' });
  });
  it('lists with search + pagination, scoped to the tenant', async () => {
    const tag = 'LST' + rnd();
    for (let i = 0; i < 3; i++) await db.withTenant(A, c => cat.create(c, A.userId, 'suppliers', { code: `${tag}-${i}`, name: 'Supplier ' + i }));
    const r = await db.withTenant(A, c => cat.list(c, 'suppliers', { q: tag, limit: '2' }));
    expect(r.rows).toHaveLength(2); expect(r.total).toBe(3);
    expect((await db.withTenant(B, c => cat.list(c, 'suppliers', { q: tag }))).total).toBe(0);
  });
  it('treats search wildcards literally and rejects unknown entities', async () => {
    expect((await db.withTenant(A, c => cat.list(c, 'suppliers', { q: '%' }))).total).toBe(0);
    await expect(db.withTenant(A, c => cat.list(c, 'constructor', {}))).rejects.toThrow(/Unknown entity/);
  });
});

describe('stock transfers', () => {
  it('moves stock between warehouses in mixed units, carrying cost', async () => {
    const p = await newProduct(A); await receive(A, p, A.wh1, '100', '10');
    const lines = [{ productId: p, unitId: A.carton, quantity: '1' }, { productId: p, unitId: A.pcs, quantity: '16' }]; // 24 + 16 = 40
    const r = await db.withTenant(A, c => ops.transfer(c, A.userId, { fromWarehouseId: A.wh1, toWarehouseId: A.wh2, idempotencyKey: 'tr-' + p, lines }));
    expect(r.duplicate).toBe(false);
    expect(await bal(A, p, A.wh1)).toEqual({ q: '60.000000', a: '10.000000' });
    expect(await bal(A, p, A.wh2)).toEqual({ q: '40.000000', a: '10.000000' });
    const again = await db.withTenant(A, c => ops.transfer(c, A.userId, { fromWarehouseId: A.wh1, toWarehouseId: A.wh2, idempotencyKey: 'tr-' + p, lines }));
    expect(again.duplicate).toBe(true);
    expect((await bal(A, p, A.wh2)).q).toBe('40.000000');
  });
  it('is all-or-nothing when a line fails', async () => {
    const p = await newProduct(A); await receive(A, p, A.wh1, '10', '5');
    const key = 'tr-fail-' + p;
    await expect(db.withTenant(A, c => ops.transfer(c, A.userId, { fromWarehouseId: A.wh1, toWarehouseId: A.wh2, idempotencyKey: key,
      lines: [{ productId: p, unitId: A.pcs, quantity: '5' }, { productId: p, unitId: A.pcs, quantity: '50' }] }))).rejects.toThrow(/Insufficient stock/);
    expect(await bal(A, p, A.wh1)).toEqual({ q: '10.000000', a: '5.000000' });
    expect((await bal(A, p, A.wh2)).q).toBe('0.000000');
    const n = await db.withTenant(A, async c => (await c.query('SELECT 1 FROM stock_transfers WHERE idempotency_key=$1', [key])).rowCount);
    expect(n).toBe(0);
  });
  it('rejects same-warehouse transfers and bad quantities', async () => {
    const p = await newProduct(A);
    await expect(db.withTenant(A, c => ops.transfer(c, A.userId, { fromWarehouseId: A.wh1, toWarehouseId: A.wh1, idempotencyKey: 'k' + rnd(), lines: [{ productId: p, unitId: A.pcs, quantity: '1' }] }))).rejects.toThrow(/different/);
    await expect(db.withTenant(A, c => ops.transfer(c, A.userId, { fromWarehouseId: A.wh1, toWarehouseId: A.wh2, idempotencyKey: 'k' + rnd(), lines: [{ productId: p, unitId: A.pcs, quantity: '-5' }] }))).rejects.toThrow(/quantity/);
  });
  it("cannot touch another company's warehouse", async () => {
    const p = await newProduct(B); await receive(B, p, B.wh1, '10', '5');
    await expect(db.withTenant(B, c => ops.transfer(c, B.userId, { fromWarehouseId: B.wh1, toWarehouseId: A.wh2, idempotencyKey: 'x' + rnd(), lines: [{ productId: p, unitId: B.pcs, quantity: '1' }] }))).rejects.toThrow(/does not exist/);
  });
});

describe('stock counts', () => {
  const sheet = (t: T, p: string, counted: string) => db.withTenant(t, c => ops.createCount(c, t.userId, { warehouseId: t.wh1, lines: [{ productId: p, countedQty: counted }] }));
  it('posts a shortage as a negative adjustment at average cost, once only', async () => {
    const p = await newProduct(A); await receive(A, p, A.wh1, '60', '10');
    const s = await sheet(A, p, '55');
    await db.withTenant(A, c => ops.postCount(c, A.userId, s.id));
    expect(await bal(A, p, A.wh1)).toEqual({ q: '55.000000', a: '10.000000' });
    const m = await db.withTenant(A, async c => (await c.query(`SELECT movement_type t, quantity::text q, unit_cost::text u FROM stock_movements WHERE ref_type='stock_count' AND ref_id=$1`, [s.id])).rows);
    expect(m).toEqual([{ t: 'adjustment', q: '-5.000000', u: '10.000000' }]);
    await expect(db.withTenant(A, c => ops.postCount(c, A.userId, s.id))).rejects.toThrow(/already posted/);
  });
  it('posts a surplus as a positive adjustment', async () => {
    const p = await newProduct(A); await receive(A, p, A.wh1, '60', '10');
    await db.withTenant(A, async c => ops.postCount(c, A.userId, (await ops.createCount(c, A.userId, { warehouseId: A.wh1, lines: [{ productId: p, countedQty: '70' }] })).id));
    expect((await bal(A, p, A.wh1)).q).toBe('70.000000');
  });
  it('uses current stock, not the sheet snapshot, when sales happen mid-count', async () => {
    const p = await newProduct(A); await receive(A, p, A.wh1, '60', '10');
    const s = await sheet(A, p, '55');                                        // snapshot says 60
    await db.withTenant(A, c => inv.postMovement(c, { productId: p, warehouseId: A.wh1, unitId: A.pcs, quantity: '-10', unitCost: '0', type: 'sale', refType: 't', refId: 's', idempotencyKey: 'mid-' + p }));
    await db.withTenant(A, c => ops.postCount(c, A.userId, s.id));            // current 50 -> counted 55 => +5
    expect((await bal(A, p, A.wh1)).q).toBe('55.000000');
    const v = await db.withTenant(A, async c => (await c.query('SELECT variance_posted::text v FROM stock_count_lines WHERE count_id=$1', [s.id])).rows[0].v);
    expect(v).toBe('5.000000');
  });
  it('posted count lines are immutable', async () => {
    const p = await newProduct(A); await receive(A, p, A.wh1, '5', '1');
    const s = await sheet(A, p, '5'); await db.withTenant(A, c => ops.postCount(c, A.userId, s.id));
    await expect(db.withTenant(A, c => c.query('UPDATE stock_count_lines SET counted_qty=1 WHERE count_id=$1', [s.id]))).rejects.toThrow(/immutable/);
  });
});

describe('valuation and low stock', () => {
  it('values stock at weighted-average COST, never selling price', async () => {
    const C = await seed();
    const x = await newProduct(C, { reorder_level: '5' }), y = await newProduct(C), z = await newProduct(C, { reorder_level: '10' });
    await receive(C, x, C.wh1, '10', '100'); await receive(C, x, C.wh1, '10', '200');   // 20 @ 150 = 3000.00
    await receive(C, y, C.wh1, '5', '20.5');                                            // 102.50
    await receive(C, z, C.wh1, '4', '1');                                               // below reorder level
    const v = await db.withTenant(C, c => ops.valuation(c));
    expect(v.rows.find((r: any) => r.product_id === x).value).toBe('3000.00');
    expect(v.total).toBe('3106.50');                                                     // 3000 + 102.50 + 4.00
    const low = await db.withTenant(C, c => ops.lowStock(c));
    expect(low.map((r: any) => r.product_id)).toEqual([z]);
  });
});

describe('validation + permissions', () => {
  it('decimal() rejects floats-as-exponents, negatives and commas', () => {
    expect(decimal('12.5', 'q')).toBe('12.5');
    for (const bad of ['1e3', '-5', '1,5', '', '1.1234567', 'abc']) expect(() => decimal(bad, 'q')).toThrow();
    expect(() => decimal('0', 'q', { positive: true })).toThrow();
  });
  it('maps entities to permissions and rejects unknown ones', () => {
    expect(entityPerm('products', 'create')).toBe('catalog.products.create');
    expect(entityPerm('suppliers', 'view')).toBe('partners.suppliers.view');
    expect(() => entityPerm('nope', 'view')).toThrow();
  });
  it('cashiers cannot post counts or run valuations; inventory managers can', () => {
    expect(hasPermission(ROLE_PERMS['Cashier'], 'inventory.count.post')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Cashier'], 'inventory.valuation.view')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Cashier'], 'catalog.products.edit')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Inventory Manager'], 'inventory.count.post')).toBe(true);
    expect(hasPermission(ROLE_PERMS['Inventory Manager'], 'accounting.journal.post')).toBe(false);
  });
});
