import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';

export interface JournalLineInput { accountId: string; debit?: string; credit?: string; memo?: string }
export interface JournalInput {
  entryDate: string; memo?: string; sourceType: string; sourceId: string;
  idempotencyKey: string; lines: JournalLineInput[]; userId?: string; reversalOf?: string;
}

@Injectable()
export class AccountingService {
  /** Creates and posts a balanced journal atomically. Call inside DbService.withTenant. */
  async createAndPost(c: PoolClient, j: JournalInput) {
    const dup = await c.query('SELECT id FROM journal_entries WHERE idempotency_key=$1', [j.idempotencyKey]);
    if (dup.rowCount) return { id: dup.rows[0].id as string, duplicate: true };
    if (j.lines.length < 2) throw new BadRequestException('A journal needs at least two lines');
    try {
      const no = (await c.query(`SELECT app.next_doc_no('journal','JE-') AS n`)).rows[0].n;
      const e = await c.query(
        `INSERT INTO journal_entries (company_id,entry_no,entry_date,memo,source_type,source_id,idempotency_key,reversal_of,created_by)
         VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [no, j.entryDate, j.memo ?? null, j.sourceType, j.sourceId, j.idempotencyKey, j.reversalOf ?? null, j.userId ?? null]);
      const id = e.rows[0].id as string;
      for (const l of j.lines)
        await c.query(`INSERT INTO journal_lines (company_id,entry_id,account_id,debit,credit,memo)
                       VALUES (app.current_company(),$1,$2,$3::numeric,$4::numeric,$5)`,
          [id, l.accountId, l.debit ?? '0', l.credit ?? '0', l.memo ?? null]);
      await c.query('SELECT app.post_journal($1)', [id]); // enforces debits = credits and period lock
      return { id, duplicate: false };
    } catch (e: any) {
      if (/Unbalanced|locked|at least two/.test(e.message ?? '')) throw new BadRequestException(e.message);
      if (e.code === '23514') throw new BadRequestException('Each line needs exactly one of debit or credit');
      if (e.code === '23505') throw new ConflictException('Duplicate request');
      throw e;
    }
  }

  /** Correction = a NEW posted entry with debits/credits swapped. The original is never modified. */
  async reverse(c: PoolClient, entryId: string, entryDate: string, idempotencyKey: string, userId?: string) {
    const orig = await c.query('SELECT status, reversal_of FROM journal_entries WHERE id=$1', [entryId]);
    if (!orig.rowCount) throw new BadRequestException('Entry not found');
    if (orig.rows[0].status !== 'posted') throw new BadRequestException('Only posted entries can be reversed');
    if (orig.rows[0].reversal_of) throw new BadRequestException('A reversal cannot be reversed');
    if ((await c.query('SELECT 1 FROM journal_entries WHERE reversal_of=$1', [entryId])).rowCount)
      throw new ConflictException('Entry already reversed');
    const lines = await c.query('SELECT account_id, debit::text, credit::text FROM journal_lines WHERE entry_id=$1', [entryId]);
    return this.createAndPost(c, {
      entryDate, sourceType: 'reversal', sourceId: entryId, idempotencyKey, userId, reversalOf: entryId, memo: 'Reversal',
      lines: lines.rows.map(l => ({ accountId: l.account_id, debit: l.credit, credit: l.debit })),
    });
  }

  /** Idempotent: creates a standard chart and the event->account mappings used by procurement (and later sales). */
  async seedDefaultChart(c: PoolClient) {
    const chart: [string, string, string, string | null][] = [
      ['1000', 'Cash', 'asset', 'cash'], ['1100', 'Bank', 'asset', 'bank'], ['1200', 'Accounts Receivable', 'asset', 'accounts_receivable'],
      ['1300', 'Inventory', 'asset', 'inventory'], ['1400', 'Work in Progress', 'asset', 'wip'], ['1350', 'VAT Input (recoverable)', 'asset', 'vat_input'],
      ['2000', 'Accounts Payable', 'liability', 'accounts_payable'], ['2100', 'Goods Received Not Invoiced', 'liability', 'grni'],
      ['2200', 'VAT Output', 'liability', 'vat_output'], ['3000', "Owner's Equity", 'equity', null],
      ['4000', 'Sales Revenue', 'revenue', 'sales'], ['4100', 'Service Charges', 'revenue', 'service_charge'], ['5000', 'Cost of Goods Sold', 'cogs', 'cogs'],
      ['5100', 'Purchase Price Variance', 'expense', 'ppv'], ['5200', 'Inventory Adjustments', 'expense', 'inventory_adjustment'],
      ['5300', 'Other Purchase Charges', 'expense', 'purchase_charges'], ['5400', 'Production Costs Applied', 'expense', 'production_absorbed'], ['6000', 'Operating Expenses', 'expense', null], ['6100', 'Rent', 'expense', null], ['6200', 'Utilities', 'expense', null], ['6300', 'Transport and Delivery', 'expense', null],
      ['6400', 'Repairs and Maintenance', 'expense', null], ['6500', 'Office and Administration', 'expense', null], ['6900', 'Other Expenses', 'expense', null],
    ];
    for (const [code, name, type, key] of chart) {
      await c.query(`INSERT INTO accounts (company_id,code,name,account_type) VALUES (app.current_company(),$1,$2,$3) ON CONFLICT (company_id,code) DO NOTHING`, [code, name, type]);
      if (key) await c.query(`INSERT INTO account_mappings (company_id,key,account_id) SELECT app.current_company(),$1,id FROM accounts WHERE code=$2 ON CONFLICT (company_id,key) DO NOTHING`, [key, code]);
    }
    return { accounts: chart.length };
  }
}
