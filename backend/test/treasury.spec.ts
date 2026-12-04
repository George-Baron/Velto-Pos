/** Batch A: expenses, budgets, bank reconciliation, cash flow, customer statements. Needs Postgres (see README). */
import { migrate } from '../scripts/migrate';
import { DbService } from '../src/db/db.service';
import { AuthService, ROLE_PERMS } from '../src/auth/auth.service';
import { hasPermission } from '../src/auth/guards';
import { AccountingService } from '../src/accounting/accounting.service';
import { AuditService } from '../src/common/audit.service';
import { InventoryService } from '../src/inventory/inventory.service';
import { CatalogService } from '../src/inventory/catalog.service';
import { SettingsService } from '../src/procurement/settings.service';
import { SalesService } from '../src/sales/sales.service';
import { TreasuryService } from '../src/treasury/treasury.service';

const ADMIN = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/velto';
process.env.DATABASE_URL ??= 'postgres://velto_app:velto_app_dev@localhost:5432/velto';
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-1234';
const db = new DbService(), auth = new AuthService(db), inv = new InventoryService(), audit = new AuditService(), acc = new AccountingService();
const cat = new CatalogService(audit), settings = new SettingsService(audit), sales = new SalesService(inv, acc, audit), tre = new TreasuryService(acc, audit);
const rnd = () => Math.random().toString(36).slice(2, 10);
type T = { companyId: string; userId: string; wh: string };

async function seed(extra: any = {}): Promise<T> {
  const { companyId, userId } = await auth.registerCompany({ slug: 'co-' + rnd(), name: 'Treasury Co', industry: 'other', email: `a${rnd()}@t.com`, fullName: 'Admin', password: 'correct-horse-battery' });
  return db.withTenant({ companyId, userId }, async c => {
    await acc.seedDefaultChart(c); await settings.update(c, userId, { allow_self_approval: true, ...extra });
    const br = (await cat.create(c, userId, 'branches', { code: 'HQ', name: 'HQ' })).id as string;
    return { companyId, userId, wh: (await cat.create(c, userId, 'warehouses', { branch_id: br, code: 'W1', name: 'Main' })).id as string };
  });
}
const ref = async (c: any, r: string) => r.startsWith('key:')
  ? (await c.query('SELECT account_id AS id FROM account_mappings WHERE key=$1', [r.slice(4)])).rows[0].id : (await c.query('SELECT id FROM accounts WHERE code=$1', [r.slice(5)])).rows[0].id;
const entry = (t: T, date: string, source: string, dr: string, cr: string, amount: string) => db.withTenant(t, async c => {
  const memo = source + rnd();
  return acc.createAndPost(c, { entryDate: date, sourceType: source, sourceId: memo, idempotencyKey: 'e-' + rnd(), memo, lines: [{ accountId: await ref(c, dr), debit: amount }, { accountId: await ref(c, cr), credit: amount }] });
});
const lineOf = (t: T, entryId: string, key: string) => db.withTenant(t, async c => Number((await c.query(
  `SELECT l.id FROM journal_lines l WHERE l.entry_id=$1 AND l.account_id=(SELECT account_id FROM account_mappings WHERE key=$2)`, [entryId, key])).rows[0].id));
const balCode = (t: T, code: string) => db.withTenant(t, async c => Number((await c.query(
  `SELECT COALESCE(sum(l.debit-l.credit),0)::text b FROM journal_lines l JOIN accounts a ON a.id=l.account_id WHERE a.code=$1`, [code])).rows[0].b));
const mkCat = (t: T, code = '6100') => db.withTenant(t, c => tre.createCategory(c, t.userId, { name: 'Cat-' + rnd(), accountCode: code }));
const exp = (t: T, categoryId: string, amount: string, method = 'cash', expenseDate = '2026-03-10', key = 'x-' + rnd()) =>
  db.withTenant(t, c => tre.submitExpense(c, t.userId, { categoryId, description: 'Test expense', amount, method, expenseDate, idempotencyKey: key }));
const decide = (t: T, id: string, b: any, limit: string | null = null) => db.withTenant(t, c => tre.decideExpense(c, t.userId, id, b, limit));
const importBank = (t: T, batchKey: string, lines: any[]) => db.withTenant(t, c => tre.importBank(c, t.userId, { batchKey, lines }));

let A: T, B: T, S: T;
beforeAll(async () => { await migrate(ADMIN); [A, B, S] = await Promise.all([seed(), seed(), seed({ allow_self_approval: false })]); });
afterAll(async () => { await db.close(); });

describe('expenses', () => {
  it('links categories to expense accounts only', async () => {
    await expect(db.withTenant(A, c => tre.createCategory(c, A.userId, { name: 'Bad', accountCode: '1000' }))).rejects.toThrow(/must be of type/);
    await expect(db.withTenant(A, c => tre.createCategory(c, A.userId, { name: 'Bad', accountCode: '9999' }))).rejects.toThrow(/Unknown account/);
    const name = 'Dup-' + rnd(); await db.withTenant(A, c => tre.createCategory(c, A.userId, { name, accountCode: '6200' }));
    await expect(db.withTenant(A, c => tre.createCategory(c, A.userId, { name, accountCode: '6200' }))).rejects.toThrow(/Duplicate/);
  });
  it('approval pays the expense: Dr expense account / Cr Cash or Bank', async () => {
    const k = await mkCat(A, '6100'), b = { rent: await balCode(A, '6100'), cash: await balCode(A, '1000'), bank: await balCode(A, '1100') };
    await decide(A, (await exp(A, k.id, '500', 'cash')).id, { approve: true }); await decide(A, (await exp(A, k.id, '300', 'bank')).id, { approve: true });
    expect((await balCode(A, '6100')) - b.rent).toBeCloseTo(800, 2); expect((await balCode(A, '1000')) - b.cash).toBeCloseTo(-500, 2); expect((await balCode(A, '1100')) - b.bank).toBeCloseTo(-300, 2);
  });
  it('rejection needs a reason, leaves the ledger alone, and cannot be decided twice', async () => {
    const k = await mkCat(A, '6200'), e = await exp(A, k.id, '250'), before = await balCode(A, '6200');
    await expect(decide(A, e.id, { approve: false })).rejects.toThrow(/reason/);
    await decide(A, e.id, { approve: false, note: 'No receipt' });
    expect(await balCode(A, '6200')).toBe(before);
    await expect(decide(A, e.id, { approve: true })).rejects.toThrow(/already rejected/);
  });
  it('blocks approving your own expense by default and enforces the approver limit', async () => {
    const k = await mkCat(S, '6100'), e = await exp(S, k.id, '500');
    await expect(decide(S, e.id, { approve: true })).rejects.toThrow(/Segregation/);
    await db.withTenant(S, c => settings.update(c, S.userId, { allow_self_approval: true }));
    await expect(decide(S, e.id, { approve: true }, '100')).rejects.toThrow(/exceeds your approval limit/);
    expect(await decide(S, e.id, { approve: true }, '1000')).toMatchObject({ status: 'approved' });
  });
  it('is idempotent and validates input', async () => {
    const k = await mkCat(A, '6300'), key = 'same-' + rnd();
    const a = await exp(A, k.id, '40', 'cash', '2026-03-10', key), b = await exp(A, k.id, '40', 'cash', '2026-03-10', key);
    expect(b).toMatchObject({ id: a.id, duplicate: true });
    await expect(exp(A, k.id, '0')).rejects.toThrow(/greater than zero/); await expect(exp(A, k.id, '10.555')).rejects.toThrow(/decimal places/);
    await expect(exp(A, k.id, '10', 'crypto')).rejects.toThrow(/method must be/); await expect(exp(A, k.id, '10', 'cash', 'yesterday')).rejects.toThrow(/YYYY-MM-DD/);
  });
  it('freezes decided expenses', async () => {
    const k = await mkCat(A, '6400'), e = await exp(A, k.id, '60'); await decide(A, e.id, { approve: true });
    await expect(db.withTenant(A, c => c.query('UPDATE expenses SET amount=1 WHERE id=$1', [e.id]))).rejects.toThrow(/immutable/);
    await expect(db.withTenant(A, c => c.query('DELETE FROM expenses WHERE id=$1', [e.id]))).rejects.toThrow(/append-only/);
  });
});

describe('budgets', () => {
  it('compares budget with posted actuals inside the budget period only', async () => {
    const C = await seed(), rent = await mkCat(C, '6100'), util = await mkCat(C, '6200');
    await decide(C, (await exp(C, rent.id, '700', 'cash', '2026-03-10')).id, { approve: true });
    await decide(C, (await exp(C, util.id, '100', 'cash', '2026-02-20')).id, { approve: true });          // outside March
    const b = await db.withTenant(C, c => tre.createBudget(c, C.userId, { name: 'March 2026', periodStart: '2026-03-01', periodEnd: '2026-03-31', lines: [{ accountCode: '6100', amount: '1000' }, { accountCode: '6200', amount: '400' }] }));
    const r = await db.withTenant(C, c => tre.budgetReport(c, b.id));
    expect(r.rows.find((x: any) => x.code === '6100')).toMatchObject({ budget: '1000.00', actual: '700.00', variance: '300.00', used_pct: '70.0' });
    expect(r.rows.find((x: any) => x.code === '6200')).toMatchObject({ actual: '0.00', variance: '400.00' });
    expect(r).toMatchObject({ totalBudget: '1400.00', totalActual: '700.00' });
  });
  it('rejects duplicate lines, reversed periods and non-expense accounts', async () => {
    const mk = (o: any) => db.withTenant(A, c => tre.createBudget(c, A.userId, { name: 'B-' + rnd(), periodStart: '2026-04-01', periodEnd: '2026-04-30', lines: [{ accountCode: '6100', amount: '10' }], ...o }));
    await expect(mk({ lines: [{ accountCode: '6100', amount: '1' }, { accountCode: '6100', amount: '2' }] })).rejects.toThrow(/Duplicate/);
    await expect(mk({ periodEnd: '2026-03-01' })).rejects.toThrow(/rejected by rule/);
    await expect(mk({ lines: [{ accountCode: '1000', amount: '5' }] })).rejects.toThrow(/must be of type/);
  });
});

describe('bank reconciliation', () => {
  it('imports a statement, auto-matches by amount and date, and lists exactly what is left', async () => {
    await entry(B, '2026-03-10', 'opening', 'key:bank', 'code:3000', '1000');
    const k = await mkCat(B, '6100'); await decide(B, (await exp(B, k.id, '500', 'bank', '2026-03-11')).id, { approve: true });
    expect(await importBank(B, 'GTB-2026-03', [{ date: '2026-03-10', description: 'Deposit', amount: '1000' }, { date: '2026-03-13', description: 'Rent', amount: '-500' }, { date: '2026-03-12', description: 'Unknown credit', amount: '75' }])).toMatchObject({ imported: 3 });
    expect(await db.withTenant(B, c => tre.autoMatch(c, B.userId))).toEqual({ matched: 2, unmatched: 1 });
    const r = await db.withTenant(B, c => tre.reconciliation(c));
    expect(r).toMatchObject({ ledgerBalance: '500.00', statementTotal: '575.00', matched: 2, reconciled: false });
    expect(r.unmatchedStatement).toHaveLength(1); expect(r.unmatchedStatement[0].amount).toBe('75.00'); expect(r.unmatchedLedger).toHaveLength(0);
    const e = await entry(B, '2026-03-12', 'opening', 'key:bank', 'code:3000', '75');                // the missing ledger entry is recorded
    await db.withTenant(B, async c => tre.manualMatch(c, B.userId, { statementLineId: r.unmatchedStatement[0].id, journalLineId: await lineOf(B, e.id, 'bank') }));
    expect((await db.withTenant(B, c => tre.reconciliation(c))).reconciled).toBe(true);
  });
  it('refuses wrong matches: different amount, different account, or a ledger line used twice', async () => {
    const C = await seed(), e1 = await entry(C, '2026-03-01', 'opening', 'key:bank', 'code:3000', '200'), e2 = await entry(C, '2026-03-01', 'opening', 'key:cash', 'code:3000', '200');
    await importBank(C, 'X1', [{ date: '2026-03-01', amount: '200' }, { date: '2026-03-01', amount: '200' }, { date: '2026-03-01', amount: '999' }]);
    const ids = (await db.withTenant(C, c => tre.reconciliation(c))).unmatchedStatement.map((x: any) => x.id), j1 = await lineOf(C, e1.id, 'bank');
    const m = (s: any, j: number) => db.withTenant(C, c => tre.manualMatch(c, C.userId, { statementLineId: s, journalLineId: j }));
    await expect(m(ids[2], j1)).rejects.toThrow(/Amounts differ/);
    await expect(m(ids[0], await lineOf(C, e2.id, 'cash'))).rejects.toThrow(/different account/);
    await m(ids[0], j1);
    await expect(m(ids[1], j1)).rejects.toThrow(/already matched/);
    await expect(m(ids[0], j1)).rejects.toThrow(/already matched/);
  });
  it('does not match outside the date tolerance, and a statement cannot be imported twice', async () => {
    const C = await seed(); await entry(C, '2026-03-01', 'opening', 'key:bank', 'code:3000', '300');
    await importBank(C, 'LATE', [{ date: '2026-03-20', amount: '300' }]);
    expect(await db.withTenant(C, c => tre.autoMatch(c, C.userId, { toleranceDays: 3 }))).toEqual({ matched: 0, unmatched: 1 });
    expect(await db.withTenant(C, c => tre.autoMatch(c, C.userId, { toleranceDays: 30 }))).toEqual({ matched: 1, unmatched: 0 });
    expect(await importBank(C, 'LATE', [{ date: '2026-03-20', amount: '300' }])).toEqual({ imported: 0, duplicate: true });
    await expect(importBank(C, 'BAD1', [{ date: '2026-03-20', amount: '0' }])).rejects.toThrow(/non-zero/);
    await expect(importBank(C, 'BAD2', [{ date: 'x', amount: '5' }])).rejects.toThrow(/YYYY-MM-DD/);
    await expect(importBank(C, 'BAD3', [])).rejects.toThrow(/statement lines are required/);
  });
});

describe('cash flow and statements', () => {
  it('groups every cash movement by cause, and closing cash equals the ledger', async () => {
    const C = await seed();
    await entry(C, '2026-02-15', 'opening', 'key:cash', 'code:3000', '1000'); await entry(C, '2026-03-05', 'sale', 'key:cash', 'key:sales', '600');
    const k = await mkCat(C, '6100'); await decide(C, (await exp(C, k.id, '200', 'cash', '2026-03-06')).id, { approve: true });
    await entry(C, '2026-03-07', 'supplier_payment', 'key:accounts_payable', 'key:cash', '150');
    const r = await db.withTenant(C, c => tre.cashFlow(c, '2026-03-01', '2026-03-31')), n = (x: string) => Number(x);
    expect(n(r.opening)).toBeCloseTo(1000, 2); expect(n(r.netChange)).toBeCloseTo(250, 2); expect(n(r.closing)).toBeCloseTo(1250, 2);
    const by = Object.fromEntries(r.rows.map((x: any) => [x.sourceType, n(x.net)]));
    expect(by.sale).toBeCloseTo(600, 2); expect(by.expense).toBeCloseTo(-200, 2); expect(by.supplier_payment).toBeCloseTo(-150, 2); expect(by.opening).toBeUndefined();
    expect(n(r.closing)).toBeCloseTo(await balCode(C, '1000'), 2);
    expect(r.rows.find((x: any) => x.sourceType === 'sale')?.label).toBe('Sales received');
  });
  it('shows a customer statement with a running balance that equals what the customer owes', async () => {
    const C = await seed(), CTX = { allowPriceOverride: false, maxDiscountPct: '0' };
    const { prod, cust } = await db.withTenant(C, async c => ({
      prod: (await cat.create(c, C.userId, 'products', { code: 'SVC', name: 'Consulting', product_type: 'service', track_stock: false, base_unit_id: (await cat.create(c, C.userId, 'units', { code: 'hr', name: 'Hour' })).id, retail_price: '1000' })).id as string,
      cust: (await cat.create(c, C.userId, 'customers', { code: 'C1', name: 'Credit Client', credit_limit: '5000' })).id as string }));
    const credit = () => db.withTenant(C, c => sales.createSale(c, C.userId, { warehouseId: C.wh, customerId: cust, idempotencyKey: 's-' + rnd(), lines: [{ productId: prod, quantity: '1' }], payments: [{ method: 'credit', amount: '1000.00' }] }, CTX));
    await credit(); await credit();
    await db.withTenant(C, c => sales.receipt(c, C.userId, { customerId: cust, amount: '400', method: 'bank', idempotencyKey: 'r-' + rnd() }));
    const st = await db.withTenant(C, c => tre.customerStatement(c, cust));
    expect(st.rows.map((x: any) => x.balance)).toEqual(['1000.00', '2000.00', '1600.00']); expect(st.balance).toBe('1600.00');
    expect((await db.withTenant(C, c => sales.customerBalance(c, cust))).outstanding).toBe('1600.00');
  });
});

describe('isolation and roles', () => {
  it('keeps each company\'s expenses, bank lines and ledger private', async () => {
    const k = await mkCat(A, '6100'); const e = await exp(A, k.id, '10'); await decide(A, e.id, { approve: true });
    const jl = await db.withTenant(A, async c => Number((await c.query(`SELECT l.id FROM journal_lines l JOIN journal_entries x ON x.id=l.entry_id WHERE x.source_id=$1 LIMIT 1`, [e.id])).rows[0].id));
    expect(await db.withTenant(S, async c => (await c.query('SELECT count(*)::int n FROM expenses WHERE id=$1', [e.id])).rows[0].n)).toBe(0);
    await importBank(S, 'S1', [{ date: '2026-03-01', amount: '10' }]);
    const sl = (await db.withTenant(S, c => tre.reconciliation(c))).unmatchedStatement[0].id;
    await expect(db.withTenant(S, c => tre.manualMatch(c, S.userId, { statementLineId: sl, journalLineId: jl }))).rejects.toThrow(/Ledger line not found/);
  });
  it('maps roles: accountants approve and reconcile; cashiers only submit', () => {
    for (const p of ['expenses.approve', 'expenses.manage', 'budgets.manage', 'bank.import', 'bank.reconcile', 'reports.finance.view']) expect(hasPermission(ROLE_PERMS['Accountant'], p)).toBe(true);
    expect(hasPermission(ROLE_PERMS['Cashier'], 'expenses.submit')).toBe(true); expect(hasPermission(ROLE_PERMS['Cashier'], 'expenses.approve')).toBe(false);
    expect(hasPermission(ROLE_PERMS['Cashier'], 'bank.reconcile')).toBe(false);
  });
});
