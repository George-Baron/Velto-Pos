import { Injectable } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

export interface TenantCtx { companyId: string; userId?: string }

@Injectable()
export class DbService {
  readonly pool = new Pool({ connectionString: process.env.DATABASE_URL, keepAlive: true, max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 30000 });
  constructor() { this.pool.on('error', e => console.error('pg pool error (connection will be replaced):', e.message)); }

  /** Runs fn in ONE transaction with the tenant set, so RLS applies. Commits or rolls back atomically. */
  async withTenant<T>(ctx: TenantCtx, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.company_id', $1, true), set_config('app.user_id', $2, true)`,
        [ctx.companyId, ctx.userId ?? '']);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; }
    finally { c.release(); }
  }
  async close() { await this.pool.end(); }
}
