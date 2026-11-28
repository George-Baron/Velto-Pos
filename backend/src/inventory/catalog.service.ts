import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { AuditService } from '../common/audit.service';
import { mapPgError } from '../common/pgerrors';
import { decimal, uuid } from '../common/validate';

interface EntityDef { table: string; group: string; cols: string[]; required: string[]; search: string[]; order: string }
const partner = ['code', 'name', 'email', 'phone', 'address', 'tax_id', 'payment_terms_days', 'credit_limit', 'is_active'];

/** WHITELIST: only these columns can ever be written. company_id / id can never come from the client. */
export const ENTITIES: Record<string, EntityDef> = {
  units: { table: 'units', group: 'catalog', cols: ['code', 'name'], required: ['code', 'name'], search: ['code', 'name'], order: 'code' },
  categories: { table: 'categories', group: 'catalog', cols: ['name', 'parent_id'], required: ['name'], search: ['name'], order: 'name' },
  products: { table: 'products', group: 'catalog',
    cols: ['code', 'sku', 'barcode', 'name', 'description', 'product_type', 'category_id', 'base_unit_id', 'track_stock', 'track_batch',
      'track_expiry', 'track_serial', 'standard_cost', 'retail_price', 'wholesale_price', 'reorder_level', 'is_active'],
    required: ['code', 'name', 'product_type', 'base_unit_id'], search: ['code', 'name', 'sku', 'barcode'], order: 'code' },
  branches: { table: 'branches', group: 'org', cols: ['code', 'name', 'address', 'is_active'], required: ['code', 'name'], search: ['code', 'name'], order: 'code' },
  warehouses: { table: 'warehouses', group: 'org', cols: ['branch_id', 'code', 'name', 'kind', 'is_active'],
    required: ['branch_id', 'code', 'name'], search: ['code', 'name'], order: 'code' },
  suppliers: { table: 'suppliers', group: 'partners', cols: partner, required: ['code', 'name'], search: ['code', 'name', 'email', 'phone'], order: 'code' },
  customers: { table: 'customers', group: 'partners', cols: partner, required: ['code', 'name'], search: ['code', 'name', 'email', 'phone'], order: 'code' },
};

function def(entity: string): EntityDef {
  if (!Object.prototype.hasOwnProperty.call(ENTITIES, entity)) throw new NotFoundException(`Unknown entity ${entity}`);
  return ENTITIES[entity];
}
export const entityPerm = (entity: string, action: 'view' | 'create' | 'edit') => `${def(entity).group}.${entity}.${action}`;

@Injectable()
export class CatalogService {
  constructor(private audit: AuditService) {}

  async create(c: PoolClient, userId: string | undefined, entity: string, body: any) {
    const d = def(entity);
    for (const r of d.required) if (body?.[r] === undefined || body[r] === '') throw new BadRequestException(`${r} is required`);
    const cols = d.cols.filter(k => body[k] !== undefined);
    let row: any;
    try {
      row = (await c.query(
        `INSERT INTO ${d.table} (company_id,${cols.join(',')}) VALUES (app.current_company(),${cols.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING *`,
        cols.map(k => body[k]))).rows[0];
    } catch (e) { mapPgError(e); }
    await this.audit.log(c, userId, `${entity}.create`, entity, row.id, undefined, row);
    return row;
  }

  async update(c: PoolClient, userId: string | undefined, entity: string, id: string, body: any) {
    const d = def(entity); uuid(id, 'id');
    const cols = d.cols.filter(k => body?.[k] !== undefined);
    if (!cols.length) throw new BadRequestException('No updatable fields supplied');
    const before = (await c.query(`SELECT * FROM ${d.table} WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!before) throw new NotFoundException();
    let after: any;
    try {
      after = (await c.query(`UPDATE ${d.table} SET ${cols.map((k, i) => `${k}=$${i + 1}`).join(',')} WHERE id=$${cols.length + 1} RETURNING *`,
        [...cols.map(k => body[k]), id])).rows[0];
    } catch (e) { mapPgError(e); }
    await this.audit.log(c, userId, `${entity}.update`, entity, id, before, after);
    return after;
  }

  async get(c: PoolClient, entity: string, id: string) {
    const d = def(entity); uuid(id, 'id');
    const r = (await c.query(`SELECT * FROM ${d.table} WHERE id=$1`, [id])).rows[0];
    if (!r) throw new NotFoundException();
    return r;
  }

  async list(c: PoolClient, entity: string, q: { q?: string; limit?: string; offset?: string }) {
    const d = def(entity);
    const limit = Math.min(Math.max(parseInt(q.limit ?? '50', 10) || 50, 1), 200);
    const offset = Math.max(parseInt(q.offset ?? '0', 10) || 0, 0);
    const term = q.q ? `%${String(q.q).replace(/[\\%_]/g, m => '\\' + m)}%` : null;
    const where = term ? `WHERE ${d.search.map(s => `${s}::text ILIKE $1`).join(' OR ')}` : '';
    const params = term ? [term] : [];
    const rows = await c.query(`SELECT * FROM ${d.table} ${where} ORDER BY ${d.order} LIMIT ${limit} OFFSET ${offset}`, params);
    const total = await c.query(`SELECT count(*)::int AS n FROM ${d.table} ${where}`, params);
    return { rows: rows.rows, total: total.rows[0].n as number, limit, offset };
  }

  /** Alternative unit for a product: 1 <unit> = factor x base unit. */
  async setProductUnit(c: PoolClient, userId: string | undefined, productId: string, b: any) {
    uuid(productId, 'productId'); uuid(b?.unit_id, 'unit_id');
    const factor = decimal(b.factor, 'factor', { positive: true });
    let row: any;
    try {
      row = (await c.query(
        `INSERT INTO product_units (company_id,product_id,unit_id,factor,is_purchase_unit,is_sales_unit)
         VALUES (app.current_company(),$1,$2,$3,$4,$5)
         ON CONFLICT (product_id,unit_id) DO UPDATE SET factor=EXCLUDED.factor, is_purchase_unit=EXCLUDED.is_purchase_unit, is_sales_unit=EXCLUDED.is_sales_unit
         RETURNING *`, [productId, b.unit_id, factor, !!b.is_purchase_unit, !!b.is_sales_unit])).rows[0];
    } catch (e) { mapPgError(e); }
    await this.audit.log(c, userId, 'product_unit.set', 'product_units', productId, undefined, row);
    return row;
  }
}
