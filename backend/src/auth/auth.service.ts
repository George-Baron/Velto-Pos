import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import * as argon2 from 'argon2';
import * as jwt from 'jsonwebtoken';
import { DbService } from '../db/db.service';

export const ROLE_PERMS: Record<string, string[]> = {
  'Company Administrator': ['*'],
  Accountant: ['accounting.journal.create', 'accounting.journal.post', 'accounting.journal.reverse', 'accounting.journal.view',
    'partners.suppliers.view', 'partners.customers.view', 'inventory.valuation.view', 'accounting.setup.run',
    'procurement.invoice.create', 'procurement.invoice.approve', 'procurement.payment.create', 'procurement.report.view',
    'reports.finance.view', 'sales.report.view', 'sales.receipt.create'],
  'Procurement Manager': ['procurement.*', 'partners.*', 'catalog.products.view', 'inventory.stock.view'],
  Storekeeper: ['procurement.grn.create', 'inventory.stock.view', 'catalog.products.view'],
  'Inventory Manager': ['catalog.*', 'inventory.*', 'org.warehouses.view', 'org.branches.view', 'partners.suppliers.view'],
  Cashier: ['catalog.products.view', 'partners.customers.view', 'partners.customers.create', 'inventory.stock.view', 'sales.pos.create', 'sales.shift.manage'],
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

  async login(slug: string, email: string, password: string) {
    const bad = new UnauthorizedException('Invalid credentials'); // identical error for every failure: no user enumeration
    const comp = await this.db.pool.query('SELECT id FROM companies WHERE slug=$1 AND is_active', [slug]);
    if (!comp.rowCount) throw bad;
    const companyId = comp.rows[0].id as string;
    return this.db.withTenant({ companyId }, async c => {
      const r = await c.query('SELECT id,password_hash,status FROM users WHERE email=lower($1)', [email]);
      if (!r.rowCount || r.rows[0].status !== 'active' || !(await argon2.verify(r.rows[0].password_hash, password))) throw bad;
      await c.query('UPDATE users SET last_login_at=now() WHERE id=$1', [r.rows[0].id]);
      return { token: jwt.sign({ sub: r.rows[0].id, cid: companyId }, process.env.JWT_SECRET!, { expiresIn: '8h' }) };
    });
  }
}
