import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { AccountingService } from '../accounting/accounting.service';
import { AuditService } from '../common/audit.service';
import { mapPgError } from '../common/pgerrors';
import { decimal, uuid } from '../common/validate';
import { InventoryService } from '../inventory/inventory.service';

const one = async (c: PoolClient, sql: string, p: any[] = []) => (await c.query(sql, p)).rows[0];
const nonZero = (s: string) => parseFloat(s) !== 0;
const today = () => new Date().toISOString().slice(0, 10);

@Injectable()
export class ManufacturingService {
  constructor(private inv: InventoryService, private acc: AccountingService, private audit: AuditService) {}

  private async account(c: PoolClient, key: string): Promise<string> {
    const r = await c.query('SELECT account_id FROM account_mappings WHERE key=$1', [key]);
    if (!r.rowCount) throw new ConflictException(`Ledger account mapping '${key}' is not configured (run the default chart setup again)`);
    return r.rows[0].account_id as string;
  }
  private async allowSelf(c: PoolClient) {
    return ((await one(c, 'SELECT settings FROM companies WHERE id=app.current_company()'))?.settings ?? {}).allow_self_approval === true;
  }

  // ---------- bills of materials ----------
  async createBom(c: PoolClient, userId: string | undefined, i: any) {
    const productId = uuid(i?.productId, 'productId');
    if (!Array.isArray(i.lines) || i.lines.length < 1 || i.lines.length > 200) throw new BadRequestException('1 to 200 component lines are required');
    const lines = i.lines.map((l: any) => ({ p: uuid(l.componentProductId, 'componentProductId'), q: decimal(l.quantity, 'quantity', { positive: true }),
      w: l.wastagePct === undefined ? '0' : decimal(l.wastagePct, 'wastagePct', { places: 4 }) }));
    if (lines.some((l: any) => l.p === productId)) throw new BadRequestException('A product cannot be a component of itself');
    const cost = (k: string) => (i[k] === undefined ? '0' : decimal(i[k], k, { places: 4 }));
    let id = '', version = 0;
    try {
      version = (await one(c, 'SELECT COALESCE(max(version),0)+1 AS v FROM boms WHERE product_id=$1', [productId])).v;
      id = (await one(c, `INSERT INTO boms (company_id,product_id,version,name,output_qty,labour_cost,machine_cost,overhead_cost,instructions,effective_from,created_by)
                          VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [productId, version, i.name ?? null, decimal(i.outputQty, 'outputQty', { positive: true }), cost('labourCost'), cost('machineCost'), cost('overheadCost'),
          i.instructions ?? null, i.effectiveFrom ?? null, userId ?? null])).id;
      for (const [idx, l] of lines.entries())
        await c.query(`INSERT INTO bom_lines (company_id,bom_id,line_no,component_product_id,quantity,wastage_pct) VALUES (app.current_company(),$1,$2,$3,$4,$5)`, [id, idx + 1, l.p, l.q, l.w]);
    } catch (e) { mapPgError(e); }
    await this.audit.log(c, userId, 'bom.create', 'boms', id, undefined, { productId, version });
    return { id, version };
  }

  /** Activating a version retires the previously active version of the same product (recipe version control). */
  async activateBom(c: PoolClient, userId: string | undefined, id: string) {
    const b = await one(c, 'SELECT product_id, status FROM boms WHERE id=$1 FOR UPDATE', [uuid(id, 'id')]);
    if (!b) throw new NotFoundException();
    if (b.status !== 'draft') throw new ConflictException(`BOM is ${b.status}; only draft BOMs can be activated`);
    await c.query(`UPDATE boms SET status='retired' WHERE product_id=$1 AND status='active'`, [b.product_id]);
    await c.query(`UPDATE boms SET status='active', effective_from=COALESCE(effective_from,current_date) WHERE id=$1`, [id]);
    await this.audit.log(c, userId, 'bom.activate', 'boms', id, { status: 'draft' }, { status: 'active' });
    return { id, status: 'active' };
  }

  // ---------- production orders ----------
  /** Calculates material requirements (incl. expected wastage) and the estimated cost automatically. */
  async createOrder(c: PoolClient, userId: string | undefined, i: any) {
    const bomId = uuid(i?.bomId, 'bomId'), wh = uuid(i?.warehouseId, 'warehouseId'), planned = decimal(i?.plannedQty, 'plannedQty', { positive: true });
    const bom = await one(c, 'SELECT product_id, status, output_qty::text AS out FROM boms WHERE id=$1', [bomId]);
    if (!bom) throw new BadRequestException('Unknown BOM');
    if (bom.status !== 'active') throw new ConflictException(`BOM is ${bom.status}; production orders need an active BOM version`);
    let id = '', no = '';
    try {
      no = (await one(c, `SELECT app.next_doc_no('mo','MO-') AS n`)).n;
      id = (await one(c, `INSERT INTO production_orders (company_id,order_no,bom_id,product_id,warehouse_id,planned_qty,created_by)
                          VALUES (app.current_company(),$1,$2,$3,$4,$5,$6) RETURNING id`, [no, bomId, bom.product_id, wh, planned, userId ?? null])).id;
      await c.query(`INSERT INTO production_materials (company_id,order_id,product_id,required_qty)
                     SELECT app.current_company(), $1::uuid, l.component_product_id, round(sum(l.quantity * $2::numeric / b.output_qty * (1 + l.wastage_pct/100)), 6)
                       FROM bom_lines l JOIN boms b ON b.id = l.bom_id WHERE l.bom_id=$3 GROUP BY l.component_product_id`, [id, planned, bomId]);
      await c.query(`UPDATE production_orders o SET
          est_material_cost = COALESCE((SELECT round(sum(m.required_qty * CASE WHEN COALESCE(sb.avg_cost,0) > 0 THEN sb.avg_cost ELSE p.standard_cost END),2)
                                          FROM production_materials m JOIN products p ON p.id=m.product_id
                                          LEFT JOIN stock_balances sb ON sb.product_id=m.product_id AND sb.warehouse_id=o.warehouse_id WHERE m.order_id=o.id),0),
          est_conversion_cost = round((b.labour_cost + b.machine_cost + b.overhead_cost) * o.planned_qty / b.output_qty, 2)
        FROM boms b WHERE o.id=$1 AND b.id=o.bom_id`, [id]);
    } catch (e) { mapPgError(e); }
    await this.audit.log(c, userId, 'production.create', 'production_orders', id, undefined, { no, bomId, planned });
    return this.getOrder(c, id);
  }

  async getOrder(c: PoolClient, id: string) {
    const o = await one(c, `SELECT o.*, p.name AS product_name FROM production_orders o JOIN products p ON p.id=o.product_id WHERE o.id=$1`, [uuid(id, 'id')]);
    if (!o) throw new NotFoundException();
    const materials = (await c.query(`SELECT m.product_id, p.name, m.required_qty::text AS required_qty, m.reserved_qty::text AS reserved_qty,
                                             m.issued_qty::text AS issued_qty, m.issued_cost::text AS issued_cost
                                        FROM production_materials m JOIN products p ON p.id=m.product_id WHERE m.order_id=$1 ORDER BY p.name`, [id])).rows;
    return { ...o, materials };
  }

  /** Approve/release: checks raw-material availability and RESERVES it. Nothing is reserved unless everything is available. */
  async release(c: PoolClient, userId: string | undefined, id: string) {
    const o = await one(c, 'SELECT status, created_by, warehouse_id FROM production_orders WHERE id=$1 FOR UPDATE', [uuid(id, 'id')]);
    if (!o) throw new NotFoundException();
    if (o.status !== 'draft') throw new ConflictException(`Production order is ${o.status}, not draft`);
    if (!(await this.allowSelf(c)) && o.created_by && o.created_by === userId)
      throw new ForbiddenException('Segregation of duties: a different user must release this order (company setting allow_self_approval)');
    const mats = (await c.query('SELECT product_id, required_qty::text AS q FROM production_materials WHERE order_id=$1 ORDER BY product_id', [id])).rows;
    const short: string[] = [];
    for (const m of mats) {
      const b = await one(c, `SELECT (quantity - reserved)::text AS avail, ((quantity - reserved) >= $3::numeric) AS ok FROM stock_balances
                               WHERE product_id=$1 AND warehouse_id=$2 FOR UPDATE`, [m.product_id, o.warehouse_id, m.q]);
      if (!b || !b.ok) short.push(`${m.product_id} needs ${m.q}, available ${b?.avail ?? '0'}`);
    }
    if (short.length) throw new ConflictException(`Insufficient materials to release: ${short.join('; ')}`);
    for (const m of mats) {
      await c.query('UPDATE stock_balances SET reserved = reserved + $3::numeric WHERE product_id=$1 AND warehouse_id=$2', [m.product_id, o.warehouse_id, m.q]);
      await c.query('UPDATE production_materials SET reserved_qty = $3::numeric WHERE order_id=$1 AND product_id=$2', [id, m.product_id, m.q]);
    }
    await c.query(`UPDATE production_orders SET status='released', released_by=$2, released_at=now() WHERE id=$1`, [id, userId ?? null]);
    await this.audit.log(c, userId, 'production.release', 'production_orders', id, { status: 'draft' }, { status: 'released' });
    return { id, status: 'released' };
  }

  private async unreserve(c: PoolClient, orderId: string, warehouseId: string) {
    const mats = (await c.query('SELECT product_id, reserved_qty::text AS q FROM production_materials WHERE order_id=$1 AND reserved_qty > 0 ORDER BY product_id', [orderId])).rows;
    for (const m of mats) {
      await c.query('UPDATE stock_balances SET reserved = reserved - $3::numeric WHERE product_id=$1 AND warehouse_id=$2', [m.product_id, warehouseId, m.q]);
      await c.query('UPDATE production_materials SET reserved_qty = 0 WHERE order_id=$1 AND product_id=$2', [orderId, m.product_id]);
    }
  }

  async cancel(c: PoolClient, userId: string | undefined, id: string) {
    const o = await one(c, 'SELECT status, warehouse_id FROM production_orders WHERE id=$1 FOR UPDATE', [uuid(id, 'id')]);
    if (!o) throw new NotFoundException();
    if (!['draft', 'released'].includes(o.status)) throw new ConflictException(`A ${o.status} order cannot be cancelled (materials may already be issued)`);
    await this.unreserve(c, id, o.warehouse_id);
    await c.query(`UPDATE production_orders SET status='cancelled' WHERE id=$1`, [id]);
    await this.audit.log(c, userId, 'production.cancel', 'production_orders', id, { status: o.status }, { status: 'cancelled' });
    return { id, status: 'cancelled' };
  }

  /** Issues ACTUAL quantities (base unit) into production at current average COST. Dr WIP / Cr Inventory. */
  async issueMaterials(c: PoolClient, userId: string | undefined, id: string, i: any): Promise<any> {
    const o = await one(c, 'SELECT status, warehouse_id FROM production_orders WHERE id=$1 FOR UPDATE', [uuid(id, 'id')]);
    if (!o) throw new NotFoundException();
    if (!['released', 'in_progress'].includes(o.status)) throw new ConflictException(`Production order is ${o.status}; release it before issuing materials`);
    if (!Array.isArray(i?.lines) || i.lines.length < 1) throw new BadRequestException('At least one material line is required');
    if (typeof i.idempotencyKey !== 'string' || !i.idempotencyKey || i.idempotencyKey.length > 100) throw new BadRequestException('idempotencyKey is required (max 100 chars)');
    const key = `${id}:${i.idempotencyKey}`;
    if ((await one(c, 'SELECT 1 FROM stock_movements WHERE idempotency_key=$1', [`mo-issue:${key}:0`]))) return { id, issuedCost: '0', duplicate: true };
    const lines = i.lines.map((l: any) => ({ p: uuid(l.productId, 'productId'), q: decimal(l.quantity, 'quantity', { positive: true }) }))
      .sort((a: any, b: any) => a.p.localeCompare(b.p));
    const wip = await this.account(c, 'wip'), invAcc = await this.account(c, 'inventory');
    let total = '0';
    for (const [idx, l] of lines.entries()) {
      const m = await one(c, 'SELECT reserved_qty::text AS r FROM production_materials WHERE order_id=$1 AND product_id=$2 FOR UPDATE', [id, l.p]);
      if (!m) throw new BadRequestException('Product is not a material of this production order');
      const b = await one(c, 'SELECT avg_cost::text AS a FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2', [l.p, o.warehouse_id]);
      const avg: string = b?.a ?? '0';
      const rel = (await one(c, 'SELECT LEAST($1::numeric,$2::numeric)::text AS r, round($1::numeric*$3::numeric,2)::text AS amt', [l.q, m.r, avg]));
      await c.query('UPDATE stock_balances SET reserved = reserved - $3::numeric WHERE product_id=$1 AND warehouse_id=$2', [l.p, o.warehouse_id, rel.r]);
      await this.inv.postMovement(c, { productId: l.p, warehouseId: o.warehouse_id, unitId: (await one(c, 'SELECT base_unit_id FROM products WHERE id=$1', [l.p])).base_unit_id,
        quantity: '-' + l.q, unitCost: avg, type: 'production_consume', refType: 'production_order', refId: id, idempotencyKey: `mo-issue:${key}:${idx}`, userId });
      await c.query(`UPDATE production_materials SET issued_qty = issued_qty + $3::numeric, issued_cost = issued_cost + $4::numeric, reserved_qty = reserved_qty - $5::numeric
                      WHERE order_id=$1 AND product_id=$2`, [id, l.p, l.q, rel.amt, rel.r]);
      total = (await one(c, 'SELECT ($1::numeric + $2::numeric)::text AS t', [total, rel.amt])).t;
    }
    if (nonZero(total))
      await this.acc.createAndPost(c, { entryDate: today(), sourceType: 'production_issue', sourceId: id, idempotencyKey: `mo-issue-je:${key}`, userId,
        memo: 'Materials issued to production', lines: [{ accountId: wip, debit: total }, { accountId: invAcc, credit: total }] });
    await c.query(`UPDATE production_orders SET status='in_progress', material_cost = material_cost + $2::numeric WHERE id=$1`, [id, total]);
    await this.audit.log(c, userId, 'production.issue', 'production_orders', id, undefined, { total, lines: lines.length });
    return { id, issuedCost: total, duplicate: false };
  }

  /**
   * Completes production: records actual output, rejects and conversion costs; receives finished goods at the
   * calculated actual unit COST (never a selling price); closes WIP. Costs default to the BOM standard if omitted.
   */
  async complete(c: PoolClient, userId: string | undefined, id: string, i: any) {
    const o = await one(c, `SELECT status, warehouse_id, product_id, planned_qty::text AS planned, material_cost::text AS mat,
                                   est_material_cost::text AS est_mat, est_conversion_cost::text AS est_conv FROM production_orders WHERE id=$1 FOR UPDATE`, [uuid(id, 'id')]);
    if (!o) throw new NotFoundException();
    if (o.status !== 'in_progress') throw new ConflictException(`Production order is ${o.status}; materials must be issued before completion`);
    const good = decimal(i?.goodQty, 'goodQty', { positive: true }), rejected = decimal(i?.rejectedQty ?? '0', 'rejectedQty');
    const labour = i.labourCost === undefined ? null : decimal(i.labourCost, 'labourCost', { places: 2 });
    const machine = i.machineCost === undefined ? null : decimal(i.machineCost, 'machineCost', { places: 2 });
    const overhead = i.overheadCost === undefined ? null : decimal(i.overheadCost, 'overheadCost', { places: 2 });
    let conv: string;
    if (labour === null && machine === null && overhead === null) conv = o.est_conv;
    else conv = (await one(c, 'SELECT (COALESCE($1::numeric,0)+COALESCE($2::numeric,0)+COALESCE($3::numeric,0))::text AS t', [labour, machine, overhead])).t;
    const fin = await one(c, `SELECT ($1::numeric + $2::numeric)::text AS total, round(($1::numeric + $2::numeric)/$3::numeric, 6)::text AS unit_cost,
                                     round($3::numeric / $4::numeric * 100, 4)::text AS yield_pct, ($1::numeric - $5::numeric)::text AS mat_var, ($2::numeric - $6::numeric)::text AS conv_var`,
      [o.mat, conv, good, o.planned, o.est_mat, o.est_conv]);
    await this.unreserve(c, id, o.warehouse_id);
    const base = (await one(c, 'SELECT base_unit_id FROM products WHERE id=$1', [o.product_id])).base_unit_id;
    await this.inv.postMovement(c, { productId: o.product_id, warehouseId: o.warehouse_id, unitId: base, quantity: good, unitCost: fin.unit_cost,
      type: 'production_output', refType: 'production_order', refId: id, idempotencyKey: `mo-out:${id}`, userId });
    if (nonZero(fin.total)) {
      const wip = await this.account(c, 'wip'), invAcc = await this.account(c, 'inventory');
      const lines: { accountId: string; debit?: string; credit?: string }[] = [];
      if (nonZero(conv)) { lines.push({ accountId: wip, debit: conv }, { accountId: await this.account(c, 'production_absorbed'), credit: conv }); }
      lines.push({ accountId: invAcc, debit: fin.total }, { accountId: wip, credit: fin.total });
      await this.acc.createAndPost(c, { entryDate: today(), sourceType: 'production_completion', sourceId: id, idempotencyKey: `mo-done-je:${id}`, userId, memo: 'Production completed', lines });
    }
    await c.query(`UPDATE production_orders SET status='completed', completed_by=$2, completed_at=now(), good_qty=$3, rejected_qty=$4, labour_cost=COALESCE($5::numeric,0),
                     machine_cost=COALESCE($6::numeric,0), overhead_cost=COALESCE($7::numeric,0), total_cost=$8, unit_cost=$9, yield_pct=$10, material_variance=$11, conversion_variance=$12
                   WHERE id=$1`, [id, userId ?? null, good, rejected, labour, machine, overhead, fin.total, fin.unit_cost, fin.yield_pct, fin.mat_var, fin.conv_var]);
    await this.audit.log(c, userId, 'production.complete', 'production_orders', id, { status: 'in_progress' }, { status: 'completed', good, rejected, totalCost: fin.total, unitCost: fin.unit_cost });
    return { id, status: 'completed', totalCost: fin.total, unitCost: fin.unit_cost, yieldPct: fin.yield_pct, materialVariance: fin.mat_var, conversionVariance: fin.conv_var };
  }

  async productionReport(c: PoolClient, from?: string, to?: string) {
    return (await c.query(`
      SELECT o.order_no, p.name AS product, o.planned_qty::text, o.good_qty::text, o.rejected_qty::text, o.yield_pct::text, o.total_cost::text, o.unit_cost::text,
             o.material_variance::text, o.conversion_variance::text, o.completed_at
        FROM production_orders o JOIN products p ON p.id=o.product_id
       WHERE o.status='completed' AND ($1::date IS NULL OR o.completed_at::date >= $1::date) AND ($2::date IS NULL OR o.completed_at::date <= $2::date)
       ORDER BY o.completed_at`, [from ?? null, to ?? null])).rows;
  }
}
