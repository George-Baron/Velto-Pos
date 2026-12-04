/** The POS shows a server-side quote before charging. The quote must always equal what the sale then charges. */
import { migrate } from '../scripts/migrate';
import { DbService } from '../src/db/db.service';
import { AuthService } from '../src/auth/auth.service';
import { AccountingService } from '../src/accounting/accounting.service';
import { AuditService } from '../src/common/audit.service';
import { InventoryService } from '../src/inventory/inventory.service';
import { CatalogService } from '../src/inventory/catalog.service';
import { SettingsService } from '../src/procurement/settings.service';
import { SalesService } from '../src/sales/sales.service';

const ADMIN = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/velto';
process.env.DATABASE_URL ??= 'postgres://velto_app:velto_app_dev@localhost:5432/velto';
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-1234';
const db = new DbService(), auth = new AuthService(db), inv = new InventoryService(), audit = new AuditService(), acc = new AccountingService();
const cat = new CatalogService(audit), settings = new SettingsService(audit), sales = new SalesService(inv, acc, audit);
const rnd = () => Math.random().toString(36).slice(2, 10);
const CTX = { allowPriceOverride: false, maxDiscountPct: '0' };

async function seed(extra: any) {
  const { companyId, userId } = await auth.registerCompany({ slug: 'co-' + rnd(), name: 'Q Co', industry: 'supermarket', email: `a${rnd()}@t.com`, fullName: 'Admin', password: 'correct-horse-battery' });
  return db.withTenant({ companyId, userId }, async c => {
    await acc.seedDefaultChart(c); await settings.update(c, userId, { allow_self_approval: true, ...extra });
    const pcs = (await cat.create(c, userId, 'units', { code: 'pc', name: 'Piece' })).id as string;
    const br = (await cat.create(c, userId, 'branches', { code: 'HQ', name: 'HQ' })).id as string;
    const wh = (await cat.create(c, userId, 'warehouses', { branch_id: br, code: 'W1', name: 'Main' })).id as string;
    const p = (await cat.create(c, userId, 'products', { code: 'P1', name: 'Milk', product_type: 'retail', base_unit_id: pcs, retail_price: '107.50', wholesale_price: '90' })).id as string;
    await inv.postMovement(c, { productId: p, warehouseId: wh, unitId: pcs, quantity: '50', unitCost: '60', type: 'opening', refType: 't', refId: '1', idempotencyKey: 'o-' + rnd() });
    return { companyId, userId, wh, p };
  });
}
let A: any, B: any;
beforeAll(async () => { await migrate(ADMIN); [A, B] = await Promise.all([seed({ sales_tax_pct: '7.5' }), seed({ sales_tax_pct: '7.5', prices_include_tax: true })]); });
afterAll(async () => { await db.close(); });

describe('POS quote', () => {
  it('equals the sale total (tax added on top) and writes nothing', async () => {
    const lines = [{ productId: A.p, quantity: '3' }];
    const q = await db.withTenant(A, c => sales.quote(c, { warehouseId: A.wh, lines }, CTX));
    expect(await db.withTenant(A, async c => (await c.query('SELECT count(*)::int n FROM sales')).rows[0].n)).toBe(0);
    const s = await db.withTenant(A, c => sales.createSale(c, A.userId, { warehouseId: A.wh, idempotencyKey: 'k-' + rnd(), lines, payments: [{ method: 'cash', amount: q.total }] }, CTX));
    expect(s.total).toBe(q.total); expect(s.net).toBe(q.net); expect(s.tax).toBe(q.tax);
    expect(q).toMatchObject({ net: '322.50', tax: '24.19', total: '346.69', pricesIncludeTax: false });
  });
  it('equals the sale total for tax-inclusive prices and for the wholesale list', async () => {
    const lines = [{ productId: B.p, quantity: '2' }];
    const q = await db.withTenant(B, c => sales.quote(c, { warehouseId: B.wh, lines }, CTX));
    expect(q).toMatchObject({ net: '200.00', tax: '15.00', total: '215.00', pricesIncludeTax: true });
    const w = await db.withTenant(A, c => sales.quote(c, { warehouseId: A.wh, channel: 'wholesale', lines: [{ productId: A.p, quantity: '1' }] }, CTX));
    expect(w).toMatchObject({ net: '90.00', tax: '6.75', total: '96.75' });
    const s = await db.withTenant(B, c => sales.createSale(c, B.userId, { warehouseId: B.wh, idempotencyKey: 'k-' + rnd(), lines, payments: [{ method: 'card', amount: q.total }] }, CTX));
    expect(s.total).toBe('215.00');
  });
  it('does not reveal cost, and enforces the same discount and price rules as a sale', async () => {
    const q = await db.withTenant(A, c => sales.quote(c, { warehouseId: A.wh, lines: [{ productId: A.p, quantity: '1' }] }, CTX));
    expect(JSON.stringify(q)).not.toMatch(/cogs|cost/i);
    await expect(db.withTenant(A, c => sales.quote(c, { warehouseId: A.wh, lines: [{ productId: A.p, quantity: '1', discountPct: '10' }] }, CTX))).rejects.toThrow(/exceeds your limit/);
    await expect(db.withTenant(A, c => sales.quote(c, { warehouseId: A.wh, lines: [{ productId: A.p, quantity: '1', unitPrice: '1' }] }, CTX))).rejects.toThrow(/override prices/);
    await expect(db.withTenant(A, c => sales.quote(c, { warehouseId: A.wh, lines: [] }, CTX))).rejects.toThrow(/lines are required/);
  });
});
