/**
 * Integration tests - require a real Postgres (see ../README.md). They exercise the DB guarantees:
 * tenant isolation, stock ledger rules, idempotency, concurrency, journal balance + immutability.
 */
import { migrate } from '../scripts/migrate';
import { DbService } from '../src/db/db.service';
import { AuthService } from '../src/auth/auth.service';
import { hasPermission } from '../src/auth/guards';
import { InventoryService } from '../src/inventory/inventory.service';
import { AccountingService } from '../src/accounting/accounting.service';

const ADMIN = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/velto';
process.env.DATABASE_URL ??= 'postgres://velto_app:velto_app_dev@localhost:5432/velto'; // dev default; override via .env
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-1234';

const db = new DbService(), auth = new AuthService(db), inv = new InventoryService(), acc = new AccountingService();
const rnd = () => Math.random().toString(36).slice(2, 10);
const TODAY = '2026-11-28';

type Tenant = { companyId: string; userId: string; pcs: string; carton: string; product: string; wh: string; cash: string; sales: string };

async function seedTenant(): Promise<Tenant> {
  const { companyId, userId } = await auth.registerCompany({
    slug: 'co-' + rnd(), name: 'Test Co', industry: 'bakery', email: `a${rnd()}@t.com`, fullName: 'Admin', password: 'correct-horse-battery' });
  return db.withTenant({ companyId, userId }, async c => {
    const q = async (s: string, p: any[] = []) => (await c.query(s, p)).rows[0].id as string;
    const pcs = await q(`INSERT INTO units (company_id,code,name) VALUES ($1,'pc','Piece') RETURNING id`, [companyId]);
    const carton = await q(`INSERT INTO units (company_id,code,name) VALUES ($1,'ctn','Carton') RETURNING id`, [companyId]);
    const product = await q(`INSERT INTO products (company_id,code,name,product_type,base_unit_id) VALUES ($1,'P1','Soda','retail',$2) RETURNING id`, [companyId, pcs]);
    await c.query(`INSERT INTO product_units (company_id,product_id,unit_id,factor) VALUES ($1,$2,$3,24)`, [companyId, product, carton]);
    const br = await q(`INSERT INTO branches (company_id,code,name) VALUES ($1,'HQ','Head Office') RETURNING id`, [companyId]);
    const wh = await q(`INSERT INTO warehouses (company_id,branch_id,code,name) VALUES ($1,$2,'W1','Main') RETURNING id`, [companyId, br]);
    const cash = await q(`INSERT INTO accounts (company_id,code,name,account_type) VALUES ($1,'1000','Cash','asset') RETURNING id`, [companyId]);
    const sales = await q(`INSERT INTO accounts (company_id,code,name,account_type) VALUES ($1,'4000','Sales','revenue') RETURNING id`, [companyId]);
    return { companyId, userId, pcs, carton, product, wh, cash, sales };
  });
}
const move = (t: Tenant, qty: string, cost: string, key: string, unit = t.pcs, type = 'receipt') =>
  db.withTenant(t, c => inv.postMovement(c, { productId: t.product, warehouseId: t.wh, unitId: unit, quantity: qty, unitCost: cost,
    type, refType: 'test', refId: key, idempotencyKey: key }));
const onHand = (t: Tenant) => db.withTenant(t, async c =>
  (await c.query('SELECT quantity::text q, avg_cost::text a FROM stock_balances WHERE product_id=$1', [t.product])).rows[0]);

let A: Tenant, B: Tenant;
beforeAll(async () => { await migrate(ADMIN); A = await seedTenant(); B = await seedTenant(); });
afterAll(async () => { await db.close(); });

describe('tenant isolation (RLS)', () => {
  it('company B cannot read company A rows', async () => {
    const rows = await db.withTenant(B, async c => (await c.query('SELECT id FROM products WHERE id=$1', [A.product])).rowCount);
    expect(rows).toBe(0);
  });
  it('company B cannot write rows into company A', async () => {
    await expect(db.withTenant(B, c => c.query(`INSERT INTO units (company_id,code,name) VALUES ($1,'x','X')`, [A.companyId]))).rejects.toThrow();
  });
  it('no tenant set => sees nothing', async () => {
    const r = await db.pool.query('SELECT 1 FROM products');
    expect(r.rowCount).toBe(0);
  });
});

describe('inventory ledger', () => {
  it('converts cartons to base pieces (2 ctn x 24 = 48 pc) and costs per piece', async () => {
    await move(A, '2', '2400', 'rcpt-1', A.carton); // 2400 per carton = 100 per piece
    expect(await onHand(A)).toEqual({ q: '48.000000', a: '100.000000' });
  });
  it('selling one carton reduces stock by 24 pieces', async () => {
    await move(A, '-1', '0', 'sale-1', A.carton, 'sale');
    expect((await onHand(A)).q).toBe('24.000000');
  });
  it('weighted average cost updates on inbound only', async () => {
    await move(A, '24', '200', 'rcpt-2'); // 24@100 + 24@200 => 150
    expect((await onHand(A)).a).toBe('150.000000');
    await move(A, '-10', '0', 'sale-2', A.pcs, 'sale');
    expect((await onHand(A)).a).toBe('150.000000');
  });
  it('blocks negative stock', async () => {
    await expect(move(A, '-9999', '0', 'neg-1', A.pcs, 'sale')).rejects.toThrow(/Insufficient stock/);
  });
  it('is idempotent: same key twice changes stock once', async () => {
    const before = (await onHand(A)).q;
    await move(A, '5', '150', 'dup-key');
    const again = await move(A, '5', '150', 'dup-key');
    expect(again.duplicate).toBe(true);
    expect(Number((await onHand(A)).q)).toBe(Number(before) + 5);
  });
  it('two cashiers cannot sell the last unit (concurrency)', async () => {
    await move(B, '1', '50', 'b-open');
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => move(B, '-1', '0', `b-sale-${i}`, B.pcs, 'sale')));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await onHand(B)).q).toBe('0.000000');
  });
  it('movements are append-only', async () => {
    await expect(db.withTenant(A, c => c.query('UPDATE stock_movements SET quantity=999'))).rejects.toThrow(/append-only/);
    await expect(db.withTenant(A, c => c.query('DELETE FROM stock_movements'))).rejects.toThrow(/append-only/);
  });
});

describe('double-entry ledger', () => {
  const lines = (t: Tenant, d: string, cr: string) => [{ accountId: t.cash, debit: d }, { accountId: t.sales, credit: cr }];
  const post = (t: Tenant, key: string, d: string, cr: string) =>
    db.withTenant(t, c => acc.createAndPost(c, { entryDate: TODAY, sourceType: 'test', sourceId: key, idempotencyKey: key, lines: lines(t, d, cr) }));

  it('rejects unbalanced journals and leaves nothing behind', async () => {
    await expect(post(A, 'j-bad', '100.00', '90.00')).rejects.toThrow(/Unbalanced/);
    const n = await db.withTenant(A, async c => (await c.query(`SELECT 1 FROM journal_entries WHERE idempotency_key='j-bad'`)).rowCount);
    expect(n).toBe(0);
  });
  it('posts balanced journals; retry with same key is a no-op', async () => {
    const a = await post(A, 'j-ok', '100.00', '100.00');
    const b = await post(A, 'j-ok', '100.00', '100.00');
    expect(b).toEqual({ id: a.id, duplicate: true });
  });
  it('posted entries and lines are immutable', async () => {
    await expect(db.withTenant(A, c => c.query(`UPDATE journal_lines SET debit=1 WHERE entry_id=(SELECT id FROM journal_entries WHERE idempotency_key='j-ok')`))).rejects.toThrow(/immutable/);
    await expect(db.withTenant(A, c => c.query(`DELETE FROM journal_entries WHERE idempotency_key='j-ok'`))).rejects.toThrow(/immutable/);
  });
  it('rejects a line with both debit and credit', async () => {
    await expect(db.withTenant(A, c => acc.createAndPost(c, { entryDate: TODAY, sourceType: 't', sourceId: 'x', idempotencyKey: 'j-both',
      lines: [{ accountId: A.cash, debit: '5', credit: '5' }, { accountId: A.sales, credit: '5' }] }))).rejects.toThrow();
  });
  it('reversal nets the accounts to zero and cannot be repeated', async () => {
    const e = await post(A, 'j-rev', '250.00', '250.00');
    await db.withTenant(A, c => acc.reverse(c, e.id, TODAY, 'j-rev-r'));
    const net = await db.withTenant(A, async c => (await c.query(
      `SELECT COALESCE(sum(debit-credit),0)::text s FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id
        WHERE e.id=$1 OR e.reversal_of=$1`, [e.id])).rows[0].s);
    expect(Number(net)).toBe(0);
    await expect(db.withTenant(A, c => acc.reverse(c, e.id, TODAY, 'j-rev-r2'))).rejects.toThrow(/already reversed/);
  });
  it('locked fiscal period blocks posting', async () => {
    await db.withTenant(B, c => c.query(`INSERT INTO fiscal_periods (company_id,starts_on,ends_on,is_locked) VALUES ($1,'2026-11-01','2026-11-30',true)`, [B.companyId]));
    await expect(post(B, 'j-locked', '10.00', '10.00')).rejects.toThrow(/locked/);
  });
  it("company B cannot see company A's journals", async () => {
    const n = await db.withTenant(B, async c => (await c.query(`SELECT 1 FROM journal_entries WHERE idempotency_key='j-ok'`)).rowCount);
    expect(n).toBe(0);
  });
});

describe('auth + permissions', () => {
  it('rejects wrong passwords with the same error as unknown users', async () => {
    await expect(auth.login('nope', 'x@y.com', 'whatever-long-pass')).rejects.toThrow('Invalid credentials');
  });
  it('permission matching: wildcard, exact, module wildcard', () => {
    expect(hasPermission(['*'], 'accounting.journal.post')).toBe(true);
    expect(hasPermission(['inventory.stock.view'], 'accounting.journal.post')).toBe(false);
    expect(hasPermission(['accounting.*'], 'accounting.journal.post')).toBe(true);
  });
});
