import { BadRequestException, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const d = (v: any, name: string): string | null => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !DATE.test(v)) throw new BadRequestException(`${name} must be YYYY-MM-DD`);
  return v;
};
/** Posted journal lines within [from, to]. All amounts stay NUMERIC strings. */
const POSTED = `(SELECT l.account_id, l.debit, l.credit FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id
                  WHERE e.status='posted' AND ($1::date IS NULL OR e.entry_date >= $1::date) AND ($2::date IS NULL OR e.entry_date <= $2::date))`;

@Injectable()
export class FinanceService {
  /** Every account with debit/credit totals up to asOf. Totals must match, or the ledger is broken. */
  async trialBalance(c: PoolClient, asOf?: string) {
    const to = d(asOf, 'asOf');
    const rows = (await c.query(
      `SELECT a.code, a.name, a.account_type, COALESCE(sum(l.debit),0)::text AS debit, COALESCE(sum(l.credit),0)::text AS credit,
              COALESCE(sum(l.debit - l.credit),0)::text AS balance
         FROM accounts a LEFT JOIN ${POSTED} l ON l.account_id=a.id GROUP BY a.id ORDER BY a.code`, [null, to])).rows;
    const t = (await c.query(
      `SELECT COALESCE(sum(debit),0)::text AS debit, COALESCE(sum(credit),0)::text AS credit, (COALESCE(sum(debit),0) = COALESCE(sum(credit),0)) AS balanced
         FROM ${POSTED} l`, [null, to])).rows[0];
    return { asOf: to, rows, totalDebit: t.debit as string, totalCredit: t.credit as string, balanced: t.balanced as boolean };
  }

  /** Revenue - COGS = gross profit; - expenses + other income = net profit. Built only from ledger postings. */
  async profitAndLoss(c: PoolClient, from?: string, to?: string) {
    const f = d(from, 'from'), t = d(to, 'to');
    const s = (await c.query(
      `WITH v AS (SELECT a.account_type, COALESCE(sum(l.credit - l.debit),0) AS v
                    FROM accounts a LEFT JOIN ${POSTED} l ON l.account_id=a.id WHERE a.account_type IN ('revenue','other_income','cogs','expense') GROUP BY a.account_type)
       SELECT COALESCE(sum(v) FILTER (WHERE account_type='revenue'),0)::text AS revenue,
              COALESCE(-sum(v) FILTER (WHERE account_type='cogs'),0)::text AS cogs,
              COALESCE(sum(v) FILTER (WHERE account_type IN ('revenue','cogs')),0)::text AS gross_profit,
              COALESCE(-sum(v) FILTER (WHERE account_type='expense'),0)::text AS expenses,
              COALESCE(sum(v) FILTER (WHERE account_type='other_income'),0)::text AS other_income,
              COALESCE(sum(v),0)::text AS net_profit FROM v`, [f, t])).rows[0];
    const lines = (await c.query(
      `SELECT a.code, a.name, a.account_type, COALESCE(sum(l.credit - l.debit),0)::text AS net_credit
         FROM accounts a JOIN ${POSTED} l ON l.account_id=a.id WHERE a.account_type IN ('revenue','other_income','cogs','expense')
        GROUP BY a.id HAVING sum(l.credit - l.debit) <> 0 ORDER BY a.code`, [f, t])).rows;
    return { from: f, to: t, revenue: s.revenue as string, cogs: s.cogs as string, grossProfit: s.gross_profit as string, expenses: s.expenses as string,
      otherIncome: s.other_income as string, netProfit: s.net_profit as string, lines };
  }

  /** Assets = Liabilities + Equity + earnings to date. `balanced` proves it. */
  async balanceSheet(c: PoolClient, asOf?: string) {
    const to = d(asOf, 'asOf');
    const s = (await c.query(
      `WITH x AS (SELECT a.account_type,
                         COALESCE(sum(l.debit - l.credit),0) AS dr, COALESCE(sum(l.credit - l.debit),0) AS cr
                    FROM accounts a LEFT JOIN ${POSTED} l ON l.account_id=a.id GROUP BY a.account_type)
       SELECT COALESCE(sum(dr) FILTER (WHERE account_type='asset'),0)::text AS assets,
              COALESCE(sum(cr) FILTER (WHERE account_type='liability'),0)::text AS liabilities,
              COALESCE(sum(cr) FILTER (WHERE account_type='equity'),0)::text AS equity,
              COALESCE(sum(cr) FILTER (WHERE account_type IN ('revenue','other_income','cogs','expense')),0)::text AS earnings,
              (COALESCE(sum(dr) FILTER (WHERE account_type='asset'),0) =
               COALESCE(sum(cr) FILTER (WHERE account_type IN ('liability','equity','revenue','other_income','cogs','expense')),0)) AS balanced FROM x`, [null, to])).rows[0];
    const rows = (await c.query(
      `SELECT a.code, a.name, a.account_type,
              CASE WHEN a.account_type='asset' THEN sum(l.debit-l.credit) ELSE sum(l.credit-l.debit) END::text AS amount
         FROM accounts a JOIN ${POSTED} l ON l.account_id=a.id WHERE a.account_type IN ('asset','liability','equity')
        GROUP BY a.id HAVING sum(l.debit-l.credit) <> 0 ORDER BY a.code`, [null, to])).rows;
    return { asOf: to, assets: s.assets as string, liabilities: s.liabilities as string, equity: s.equity as string,
      currentEarnings: s.earnings as string, balanced: s.balanced as boolean, rows };
  }
}
