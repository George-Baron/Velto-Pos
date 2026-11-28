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
}
