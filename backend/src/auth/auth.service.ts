import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import * as argon2 from 'argon2';
import * as jwt from 'jsonwebtoken';
import { DbService } from '../db/db.service';
import { decryptSecret, verifyTotp } from '../users/totp';

export const ROLE_PERMS: Record<string, string[]> = {
  'Company Administrator': ['*'],
  Accountant: ['accounting.journal.create', 'accounting.journal.post', 'accounting.journal.reverse', 'accounting.journal.view',
    'partners.suppliers.view', 'partners.customers.view', 'inventory.valuation.view', 'accounting.setup.run',
    'procurement.invoice.create', 'procurement.invoice.approve', 'procurement.payment.create', 'procurement.report.view',
    'reports.finance.view', 'sales.report.view', 'sales.receipt.create', 'expenses.*', 'budgets.*', 'bank.*'],
  'Procurement Manager': ['procurement.*', 'expenses.submit', 'partners.*', 'catalog.products.view', 'inventory.stock.view'],
  Storekeeper: ['procurement.grn.create', 'inventory.stock.view', 'catalog.products.view'],
  'Inventory Manager': ['catalog.*', 'inventory.*', 'org.warehouses.view', 'org.branches.view', 'partners.suppliers.view'],
  Cashier: ['catalog.products.view', 'partners.customers.view', 'partners.customers.create', 'inventory.stock.view', 'org.warehouses.view', 'sales.pos.create', 'sales.shift.manage', 'restaurant.order.view', 'restaurant.order.pay', 'expenses.submit'],
  'Restaurant Manager': ['restaurant.*', 'expenses.submit', 'expenses.view', 'catalog.products.view', 'inventory.stock.view', 'manufacturing.bom.create', 'manufacturing.bom.activate'],
  'Kitchen Staff': ['restaurant.kitchen.view', 'restaurant.kitchen.update'],
  Waiter: ['restaurant.order.create', 'restaurant.order.view', 'org.warehouses.view'],
  'Sales Manager': ['sales.*', 'partners.*', 'catalog.products.view', 'inventory.stock.view'],
  'Production Manager': ['manufacturing.*', 'catalog.products.view', 'inventory.stock.view'],
};

@Injectable()
export class AuthService {
  constructor(private db: DbService) {}

  async registerCompany(i: { slug: string; name: string; industry: string; email: string; fullName: string; password: string }) {
    if (!i.password || i.password.length < 10) throw new UnauthorizedException('Password must be at least 10 characters');
    const hash = await argon2.hash(i.password, { type: argon2.argon2id });
    const c = await this.db.pool.connect();
    try {
      await c.query('BEGIN');
      const comp = await c.query(
        'INSERT INTO companies (slug,name,industry) VALUES ($1,$2,$3) ON CONFLICT (slug) DO NOTHING RETURNING id',
        [i.slug, i.name, i.industry]);
      if (!comp.rowCount) throw new ConflictException('Company slug already taken');
      const companyId = comp.rows[0].id as string;
      await c.query(`SELECT set_config('app.company_id',$1,true)`, [companyId]);
      let adminRole = '';
      for (const [name, perms] of Object.entries(ROLE_PERMS)) {
        const row = await c.query('INSERT INTO roles (company_id,name,is_system) VALUES ($1,$2,true) RETURNING id', [companyId, name]);
        for (const p of perms) await c.query('INSERT INTO role_permissions (company_id,role_id,permission) VALUES ($1,$2,$3)', [companyId, row.rows[0].id, p]);
        if (name === 'Company Administrator') adminRole = row.rows[0].id;
      }
      const u = await c.query('INSERT INTO users (company_id,email,full_name,password_hash) VALUES ($1,lower($2),$3,$4) RETURNING id',
        [companyId, i.email, i.fullName, hash]);
      await c.query('INSERT INTO user_roles (company_id,user_id,role_id) VALUES ($1,$2,$3)', [companyId, u.rows[0].id, adminRole]);
      await c.query('COMMIT');
      return { companyId, userId: u.rows[0].id as string };
    } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; } finally { c.release(); }
  }

  private static dummy: Promise<string> | undefined;
  /** Verified against when the user does not exist, so an unknown email takes as long as a wrong password. */
  private static dummyHash() { return (AuthService.dummy ??= argon2.hash('not-a-real-password', { type: argon2.argon2id })); }

  async login(slug: string, email: string, password: string, meta: { code?: string; ip?: string; ua?: string } = {}): Promise<any> {
    const bad = new UnauthorizedException('Invalid credentials, or the account is temporarily locked');   // one message for every failure
    if (typeof slug !== 'string' || typeof email !== 'string' || typeof password !== 'string') throw bad;
    const comp = await this.db.pool.query('SELECT id FROM companies WHERE slug=$1 AND is_active', [slug]);
    if (!comp.rowCount) { await argon2.verify(await AuthService.dummyHash(), password).catch(() => false); throw bad; }
    const companyId = comp.rows[0].id as string;
    // Everything below commits even when the login fails, so failed attempts and lockouts are really recorded.
    const out: any = await this.db.withTenant({ companyId }, async c => {
      const log = (uid: string | null, ok: boolean, why: string) => c.query(
        `INSERT INTO login_history (company_id,user_id,email,success,reason,ip,user_agent) VALUES (app.current_company(),$1,$2,$3,$4,$5,$6)`,
        [uid, email.toLowerCase().slice(0, 200), ok, why, meta.ip ?? null, (meta.ua ?? '').slice(0, 300)]);
      const fail = async (u: any, why: string) => {
        await c.query(`UPDATE users SET failed_logins = failed_logins + 1, locked_until = CASE WHEN failed_logins + 1 >= 5 THEN now() + interval '15 minutes' ELSE locked_until END WHERE id=$1`, [u.id]);
        await log(u.id, false, why); return { err: true };
      };
      const u = (await c.query(`SELECT id, password_hash, status, locked_until, mfa_enabled, mfa_secret_enc, mfa_last_step, must_change_password FROM users WHERE email=lower($1)`, [email])).rows[0];
      if (!u) { await argon2.verify(await AuthService.dummyHash(), password).catch(() => false); await log(null, false, 'unknown user'); return { err: true }; }
      if (u.status !== 'active') { await log(u.id, false, 'account not active'); return { err: true }; }
      if (u.locked_until && new Date(u.locked_until) > new Date()) { await log(u.id, false, 'account locked'); return { err: true }; }
      if (!(await argon2.verify(u.password_hash, password).catch(() => false))) return fail(u, 'wrong password');
      if (u.mfa_enabled) {
        if (!meta.code) return { mfaRequired: true };
        const step = verifyTotp(decryptSecret(u.mfa_secret_enc), String(meta.code));
        if (step === null || (u.mfa_last_step !== null && Number(u.mfa_last_step) >= step)) return fail(u, 'wrong or reused two-factor code');
        await c.query('UPDATE users SET mfa_last_step=$2 WHERE id=$1', [u.id, step]);
      }
      await c.query('UPDATE users SET failed_logins=0, locked_until=NULL, last_login_at=now() WHERE id=$1', [u.id]);
      await log(u.id, true, 'ok');
      return { token: jwt.sign({ sub: u.id, cid: companyId }, process.env.JWT_SECRET!, { expiresIn: '8h' }), mustChangePassword: !!u.must_change_password };
    });
    if (out.err) throw bad;
    return out;
  }
}
