import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { AccountingService } from '../accounting/accounting.service';
import { AuditService } from '../common/audit.service';
import { mapPgError } from '../common/pgerrors';
import { decimal, uuid } from '../common/validate';

const one = async (c: PoolClient, sql: string, p: any[] = []) => (await c.query(sql, p)).rows[0];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const date = (v: any, name: string): string => { if (typeof v !== 'string' || !DATE.test(v) || Number.isNaN(Date.parse(v))) throw new BadRequestException(`${name} must be YYYY-MM-DD`); return v; };
const optDate = (v: any, name: string): string | null => (v === undefined || v === null || v === '' ? null : date(v, name));
const LABEL: Record<string, string> = { sale: 'Sales received', restaurant_order: 'Restaurant sales received', customer_receipt: 'Customer receipts', sale_return: 'Refunds paid',
  supplier_payment: 'Supplier payments', expense: 'Expenses paid', opening: 'Opening balances' };

@Injectable()
export class TreasuryService {
  constructor(private acc: AccountingService, private audit: AuditService) {}

  private async account(c: PoolClient, key: string): Promise<string> {
    const r = await c.query('SELECT account_id FROM account_mappings WHERE key=$1', [key]);
    if (!r.rowCount) throw new ConflictException(`Ledger account mapping '${key}' is not configured (run the default chart setup again)`);
    return r.rows[0].account_id as string;
  }
  private async accountRef(c: PoolClient, i: any, types: string[]): Promise<string> {
    const a = i.accountId ? await one(c, 'SELECT id, account_type FROM accounts WHERE id=$1', [uuid(i.accountId, 'accountId')])
      : await one(c, 'SELECT id, account_type FROM accounts WHERE code=$1', [String(i.accountCode ?? '')]);
    if (!a) throw new BadRequestException('Unknown account');
    if (!types.includes(a.account_type)) throw new BadRequestException(`The account must be of type: ${types.join(' or ')}`);
    return a.id as string;
  }
  private async allowSelf(c: PoolClient) { return ((await one(c, 'SELECT settings FROM companies WHERE id=app.current_company()'))?.settings ?? {}).allow_self_approval === true; }

  // ---------- expenses ----------
  async createCategory(c: PoolClient, userId: string | undefined, i: any) {
    if (typeof i?.name !== 'string' || !i.name.trim()) throw new BadRequestException('name is required');
    const accountId = await this.accountRef(c, i, ['expense']);
    try {
      const r = await one(c, 'INSERT INTO expense_categories (company_id,name,account_id) VALUES (app.current_company(),$1,$2) RETURNING id, name', [i.name.trim(), accountId]);
      await this.audit.log(c, userId, 'expense_category.create', 'expense_categories', r.id, undefined, r); return r;
    } catch (e) { mapPgError(e); }
  }
  async listCategories(c: PoolClient) {
    return (await c.query(`SELECT k.id, k.name, a.code AS account_code, a.name AS account_name FROM expense_categories k JOIN accounts a ON a.id=k.account_id WHERE k.is_active ORDER BY k.name`)).rows;
  }

  async submitExpense(c: PoolClient, userId: string | undefined, i: any): Promise<any> {
    if (typeof i?.idempotencyKey !== 'string' || !i.idempotencyKey || i.idempotencyKey.length > 100) throw new BadRequestException('idempotencyKey is required');
    const dup = await one(c, 'SELECT id, expense_no FROM expenses WHERE idempotency_key=$1', [i.idempotencyKey]);
    if (dup) return { id: dup.id as string, expenseNo: dup.expense_no as string, duplicate: true };
    if (typeof i.description !== 'string' || !i.description.trim()) throw new BadRequestException('description is required');
    if (!['cash', 'bank'].includes(i.method)) throw new BadRequestException("method must be 'cash' or 'bank'");
    const amount = decimal(i.amount, 'amount', { positive: true, places: 2 }), when = date(i.expenseDate, 'expenseDate');
    const cat = await one(c, 'SELECT is_active FROM expense_categories WHERE id=$1', [uuid(i.categoryId, 'categoryId')]);
    if (!cat) throw new BadRequestException('Unknown expense category'); if (!cat.is_active) throw new ConflictException('That category is not in use');
    try {
      const no = (await one(c, `SELECT app.next_doc_no('exp','EX-') AS n`)).n;
      const r = await one(c, `INSERT INTO expenses (company_id,expense_no,category_id,description,payee,expense_date,amount,method,reference,idempotency_key,submitted_by)
                              VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [no, i.categoryId, i.description.trim(), i.payee ?? null, when, amount, i.method, i.reference ?? null, i.idempotencyKey, userId ?? null]);
      await this.audit.log(c, userId, 'expense.submit', 'expenses', r.id, undefined, { no, amount });
      return { id: r.id as string, expenseNo: no, duplicate: false };
    } catch (e) { mapPgError(e); }
  }

  /** Approving pays it: Dr the category's expense account / Cr Cash or Bank. Rejected expenses never touch the ledger. */
  async decideExpense(c: PoolClient, userId: string | undefined, id: string, b: { approve: boolean; note?: string }, limit: string | null) {
    const e = await one(c, `SELECT x.status, x.submitted_by, x.amount::text AS amount, x.method, x.expense_date::text AS d, x.description, k.account_id
                              FROM expenses x JOIN expense_categories k ON k.id=x.category_id WHERE x.id=$1 FOR UPDATE OF x`, [uuid(id, 'id')]);
    if (!e) throw new NotFoundException();
    if (e.status !== 'submitted') throw new ConflictException(`Expense is already ${e.status}`);
    if (!(await this.allowSelf(c)) && e.submitted_by && e.submitted_by === userId) throw new ForbiddenException('Segregation of duties: you cannot approve your own expense (company setting allow_self_approval)');
    if (!b?.approve && !b?.note) throw new BadRequestException('A rejection reason (note) is required');
    if (b.approve) {
      if (limit !== null && limit !== undefined && !(await one(c, 'SELECT $1::numeric <= $2::numeric AS ok', [e.amount, limit])).ok) throw new ForbiddenException(`Amount ${e.amount} exceeds your approval limit of ${limit}`);
      await this.acc.createAndPost(c, { entryDate: e.d, sourceType: 'expense', sourceId: id, idempotencyKey: `exp-je:${id}`, userId, memo: e.description,
        lines: [{ accountId: e.account_id, debit: e.amount }, { accountId: await this.account(c, e.method), credit: e.amount }] });
    }
    const status = b.approve ? 'approved' : 'rejected';
    await c.query('UPDATE expenses SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1', [id, status, userId ?? null, b.note ?? null]);
    await this.audit.log(c, userId, `expense.${status}`, 'expenses', id, { status: 'submitted' }, { status, note: b.note });
    return { id, status };
  }
  async listExpenses(c: PoolClient, q: { status?: string; from?: string; to?: string }) {
    return (await c.query(`SELECT x.id, x.expense_no, k.name AS category, x.description, x.payee, x.expense_date, x.amount::text AS amount, x.method, x.status, x.decision_note
        FROM expenses x JOIN expense_categories k ON k.id=x.category_id
       WHERE ($1::text IS NULL OR x.status=$1) AND ($2::date IS NULL OR x.expense_date >= $2::date) AND ($3::date IS NULL OR x.expense_date <= $3::date)
       ORDER BY x.expense_date DESC, x.expense_no DESC LIMIT 200`, [q.status || null, optDate(q.from, 'from'), optDate(q.to, 'to')])).rows;
  }

  // ---------- budgets ----------
  async createBudget(c: PoolClient, userId: string | undefined, i: any) {
    if (typeof i?.name !== 'string' || !i.name.trim()) throw new BadRequestException('name is required');
    const start = date(i.periodStart, 'periodStart'), end = date(i.periodEnd, 'periodEnd');
    if (!Array.isArray(i.lines) || i.lines.length < 1 || i.lines.length > 200) throw new BadRequestException('1 to 200 budget lines are required');
    try {
      const b = await one(c, 'INSERT INTO budgets (company_id,name,period_start,period_end,created_by) VALUES (app.current_company(),$1,$2,$3,$4) RETURNING id', [i.name.trim(), start, end, userId ?? null]);
      for (const l of i.lines) await c.query('INSERT INTO budget_lines (company_id,budget_id,account_id,amount) VALUES (app.current_company(),$1,$2,$3)',
        [b.id, await this.accountRef(c, l, ['expense', 'cogs']), decimal(l.amount, 'amount', { places: 2 })]);
      await this.audit.log(c, userId, 'budget.create', 'budgets', b.id, undefined, { name: i.name, lines: i.lines.length }); return { id: b.id as string };
    } catch (e) { mapPgError(e); }
  }
  async listBudgets(c: PoolClient) { return (await c.query('SELECT id, name, period_start, period_end FROM budgets ORDER BY period_start DESC, name')).rows; }
  /** Budget v actual, where actual is posted ledger activity in the budget period. Variance > 0 = under budget. */
  async budgetReport(c: PoolClient, budgetId: string) {
    const b = await one(c, 'SELECT name, period_start::text AS s, period_end::text AS e FROM budgets WHERE id=$1', [uuid(budgetId, 'budgetId')]);
    if (!b) throw new NotFoundException();
    const rows = (await c.query(`
      SELECT code, name, budget::text, actual::text, (budget - actual)::text AS variance, CASE WHEN budget = 0 THEN NULL ELSE round(actual / budget * 100, 1)::text END AS used_pct FROM (
        SELECT a.code, a.name, bl.amount AS budget,
               COALESCE((SELECT sum(l.debit - l.credit) FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id
                          WHERE e.status='posted' AND l.account_id=bl.account_id AND e.entry_date BETWEEN bl2.period_start AND bl2.period_end), 0) AS actual
          FROM budget_lines bl JOIN budgets bl2 ON bl2.id=bl.budget_id JOIN accounts a ON a.id=bl.account_id WHERE bl.budget_id=$1) x ORDER BY code`, [budgetId])).rows;
    const t = await one(c, `SELECT COALESCE(sum(budget),0)::text AS budget, COALESCE(sum(actual),0)::text AS actual FROM (
        SELECT bl.amount AS budget, COALESCE((SELECT sum(l.debit - l.credit) FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id
                 WHERE e.status='posted' AND l.account_id=bl.account_id AND e.entry_date BETWEEN b.period_start AND b.period_end), 0) AS actual
          FROM budget_lines bl JOIN budgets b ON b.id=bl.budget_id WHERE bl.budget_id=$1) y`, [budgetId]);
    return { name: b.name, periodStart: b.s, periodEnd: b.e, rows, totalBudget: t.budget as string, totalActual: t.actual as string };
  }

  // ---------- bank reconciliation ----------
  async importBank(c: PoolClient, userId: string | undefined, i: any): Promise<any> {
    if (typeof i?.batchKey !== 'string' || !i.batchKey || i.batchKey.length > 100) throw new BadRequestException('batchKey is required (use the statement name, e.g. "GTB-2026-03")');
    if (!Array.isArray(i.lines) || i.lines.length < 1 || i.lines.length > 5000) throw new BadRequestException('1 to 5000 statement lines are required');
    const key = i.accountKey === 'cash' ? 'cash' : 'bank', accountId = await this.account(c, key);
    const dup = await one(c, 'SELECT count(*)::int AS n FROM bank_statement_lines WHERE batch_key=$1', [i.batchKey]);
    if (dup.n > 0) return { imported: 0, duplicate: true };
    const rows = i.lines.map((l: any, n: number) => {
      const amt = String(l?.amount ?? ''); if (!/^-?\d+(\.\d{1,2})?$/.test(amt) || Number(amt) === 0) throw new BadRequestException(`Line ${n + 1}: amount must be a non-zero number with up to 2 decimals`);
      return { n: n + 1, d: date(l.date, `Line ${n + 1} date`), desc: String(l.description ?? '').slice(0, 300), ref: l.reference ? String(l.reference).slice(0, 100) : null, amt };
    });
    try {
      for (const r of rows) await c.query(`INSERT INTO bank_statement_lines (company_id,account_id,batch_key,line_no,line_date,description,reference,amount,created_by)
                                           VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7,$8)`, [accountId, i.batchKey, r.n, r.d, r.desc, r.ref, r.amt, userId ?? null]);
    } catch (e) { mapPgError(e); }
    await this.audit.log(c, userId, 'bank.import', 'bank_statement_lines', i.batchKey, undefined, { lines: rows.length });
    return { imported: rows.length, duplicate: false };
  }

  /** Matches each unmatched statement line to ONE ledger line of the same amount within N days (closest date first). */
  async autoMatch(c: PoolClient, userId: string | undefined, i: any = {}) {
    const days = Math.min(Math.max(parseInt(i?.toleranceDays ?? '3', 10) || 0, 0), 30);
    const lines = (await c.query('SELECT id, account_id, line_date::text AS d, amount::text AS amount FROM bank_statement_lines WHERE matched_journal_line_id IS NULL ORDER BY line_date, id')).rows;
    let matched = 0;
    for (const s of lines) {
      const m = await one(c, `SELECT l.id FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id
         WHERE e.status='posted' AND l.account_id=$1 AND (l.debit - l.credit) = $2::numeric AND abs(e.entry_date - $3::date) <= $4
           AND NOT EXISTS (SELECT 1 FROM bank_statement_lines x WHERE x.matched_journal_line_id = l.id)
         ORDER BY abs(e.entry_date - $3::date), l.id LIMIT 1 FOR UPDATE OF l`, [s.account_id, s.amount, s.d, days]);
      if (m) { await c.query('UPDATE bank_statement_lines SET matched_journal_line_id=$2, matched_at=now(), matched_by=$3 WHERE id=$1', [s.id, m.id, userId ?? null]); matched++; }
    }
    await this.audit.log(c, userId, 'bank.auto_match', 'bank_statement_lines', 'batch', undefined, { matched, of: lines.length });
    return { matched, unmatched: lines.length - matched };
  }
  async manualMatch(c: PoolClient, userId: string | undefined, i: any) {
    const sid = Number(i?.statementLineId), jid = Number(i?.journalLineId);
    if (!Number.isInteger(sid) || !Number.isInteger(jid)) throw new BadRequestException('statementLineId and journalLineId are required');
    const s = await one(c, 'SELECT account_id, amount::text AS amount, matched_journal_line_id FROM bank_statement_lines WHERE id=$1 FOR UPDATE', [sid]);
    if (!s) throw new NotFoundException('Statement line not found'); if (s.matched_journal_line_id) throw new ConflictException('That statement line is already matched');
    const j = await one(c, `SELECT l.account_id, (l.debit - l.credit)::text AS amount FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id WHERE l.id=$1 AND e.status='posted'`, [jid]);
    if (!j) throw new NotFoundException('Ledger line not found');
    if (j.account_id !== s.account_id) throw new BadRequestException('The ledger line is on a different account');
    if (!(await one(c, 'SELECT $1::numeric = $2::numeric AS same', [j.amount, s.amount])).same) throw new BadRequestException(`Amounts differ: statement ${s.amount}, ledger ${j.amount}`);
    try { await c.query('UPDATE bank_statement_lines SET matched_journal_line_id=$2, matched_at=now(), matched_by=$3 WHERE id=$1', [sid, jid, userId ?? null]); }
    catch (e: any) { if (e?.code === '23505') throw new ConflictException('That ledger line is already matched to another statement line'); mapPgError(e); }
    await this.audit.log(c, userId, 'bank.match', 'bank_statement_lines', String(sid), undefined, { journalLineId: jid });
    return { statementLineId: sid, journalLineId: jid };
  }
  /** Reconciled = nothing left over on either side. Lists exactly what is unmatched. */
  async reconciliation(c: PoolClient, accountKey = 'bank') {
    const accountId = await this.account(c, accountKey === 'cash' ? 'cash' : 'bank');
    const unStatement = (await c.query(`SELECT id, line_date, description, reference, amount::text AS amount FROM bank_statement_lines WHERE account_id=$1 AND matched_journal_line_id IS NULL ORDER BY line_date, id`, [accountId])).rows;
    const unLedger = (await c.query(`SELECT l.id, e.entry_date, e.memo, e.source_type, (l.debit - l.credit)::text AS amount FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id
        WHERE e.status='posted' AND l.account_id=$1 AND NOT EXISTS (SELECT 1 FROM bank_statement_lines s WHERE s.matched_journal_line_id=l.id) ORDER BY e.entry_date, l.id`, [accountId])).rows;
    const t = await one(c, `SELECT (SELECT COALESCE(sum(l.debit - l.credit),0) FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id WHERE e.status='posted' AND l.account_id=$1)::text AS ledger,
                                   (SELECT COALESCE(sum(amount),0) FROM bank_statement_lines WHERE account_id=$1)::text AS statement,
                                   (SELECT count(*)::int FROM bank_statement_lines WHERE account_id=$1 AND matched_journal_line_id IS NOT NULL) AS matched`, [accountId]);
    return { ledgerBalance: t.ledger as string, statementTotal: t.statement as string, matched: t.matched as number, unmatchedStatement: unStatement, unmatchedLedger: unLedger,
      reconciled: unStatement.length === 0 && unLedger.length === 0 };
  }

  // ---------- statements and cash flow ----------
  /** Direct-method cash flow: every posting to Cash or Bank, grouped by what caused it. Closing cash always equals the ledger. */
  async cashFlow(c: PoolClient, from?: string, to?: string) {
    const f = optDate(from, 'from'), t = optDate(to, 'to');
    const rows = (await c.query(`
      SELECT e.source_type, sum(l.debit - l.credit)::text AS net FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id
       WHERE e.status='posted' AND l.account_id IN (SELECT account_id FROM account_mappings WHERE key IN ('cash','bank'))
         AND ($1::date IS NULL OR e.entry_date >= $1::date) AND ($2::date IS NULL OR e.entry_date <= $2::date)
       GROUP BY e.source_type HAVING sum(l.debit - l.credit) <> 0 ORDER BY e.source_type`, [f, t])).rows
      .map((r: any) => ({ sourceType: r.source_type as string, label: LABEL[r.source_type] ?? r.source_type, net: r.net as string }));
    const s = await one(c, `
      SELECT COALESCE(sum(l.debit - l.credit) FILTER (WHERE $1::date IS NOT NULL AND e.entry_date < $1::date), 0)::text AS opening,
             COALESCE(sum(l.debit - l.credit) FILTER (WHERE ($1::date IS NULL OR e.entry_date >= $1::date) AND ($2::date IS NULL OR e.entry_date <= $2::date)), 0)::text AS change,
             COALESCE(sum(l.debit - l.credit) FILTER (WHERE $2::date IS NULL OR e.entry_date <= $2::date), 0)::text AS closing
        FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id
       WHERE e.status='posted' AND l.account_id IN (SELECT account_id FROM account_mappings WHERE key IN ('cash','bank'))`, [f, t]);
    return { from: f, to: t, rows, opening: s.opening as string, netChange: s.change as string, closing: s.closing as string };
  }

  /** What a customer owes: credit sales, receipts and credit refunds with a running balance. */
  async customerStatement(c: PoolClient, customerId: string) {
    const cu = await one(c, 'SELECT code, name, credit_limit::text AS lim FROM customers WHERE id=$1', [uuid(customerId, 'customerId')]);
    if (!cu) throw new NotFoundException();
    const rows = (await c.query(`
      WITH t AS (
        SELECT s.created_at AS ts, s.created_at::date AS d, 'Sale ' || s.sale_no AS description, p.amount AS debit, 0::numeric AS credit
          FROM sale_payments p JOIN sales s ON s.id=p.sale_id WHERE s.customer_id=$1 AND p.method='credit'
        UNION ALL SELECT r.created_at, r.receipt_date, 'Receipt ' || r.receipt_no, 0, r.amount FROM customer_receipts r WHERE r.customer_id=$1
        UNION ALL SELECT x.created_at, x.created_at::date, 'Refund ' || x.return_no, 0, x.gross_total FROM sale_returns x JOIN sales s ON s.id=x.sale_id WHERE s.customer_id=$1 AND x.refund_method='credit')
      SELECT d AS date, description, debit::text, credit::text, (sum(debit - credit) OVER (ORDER BY ts, description))::text AS balance FROM t ORDER BY ts, description`, [customerId])).rows;
    return { customer: { code: cu.code, name: cu.name, creditLimit: cu.lim }, rows, balance: rows.length ? rows[rows.length - 1].balance : '0' };
  }
}
