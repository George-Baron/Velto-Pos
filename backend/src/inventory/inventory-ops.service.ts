import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { AuditService } from '../common/audit.service';
import { mapPgError } from '../common/pgerrors';
import { decimal, uuid } from '../common/validate';
import { InventoryService } from './inventory.service';

export interface TransferInput { fromWarehouseId: string; toWarehouseId: string; idempotencyKey: string; memo?: string;
  lines: { productId: string; unitId: string; quantity: string }[] }
export interface CountInput { warehouseId: string; memo?: string; lines: { productId: string; countedQty: string }[] }

@Injectable()
export class InventoryOpsService {
  constructor(private inv: InventoryService, private audit: AuditService) {}

  /** Warehouse-to-warehouse transfer: one atomic transaction, out at source average cost, in at the same cost. */
  async transfer(c: PoolClient, userId: string | undefined, i: TransferInput) {
    const from = uuid(i.fromWarehouseId, 'fromWarehouseId'), to = uuid(i.toWarehouseId, 'toWarehouseId');
    if (from === to) throw new BadRequestException('Source and destination warehouses must be different');
    if (typeof i.idempotencyKey !== 'string' || !i.idempotencyKey || i.idempotencyKey.length > 100) throw new BadRequestException('idempotencyKey is required');
    if (!Array.isArray(i.lines) || i.lines.length < 1 || i.lines.length > 200) throw new BadRequestException('1 to 200 lines are required');
    const dup = await c.query('SELECT id, transfer_no FROM stock_transfers WHERE idempotency_key=$1', [i.idempotencyKey]);
    if (dup.rowCount) return { id: dup.rows[0].id as string, transferNo: dup.rows[0].transfer_no as string, duplicate: true };
    const lines = i.lines.map(l => ({ productId: uuid(l.productId, 'productId'), unitId: uuid(l.unitId, 'unitId'),
      quantity: decimal(l.quantity, 'quantity', { positive: true }) }));

    let id = '', no = '';
    try {
      no = (await c.query(`SELECT app.next_doc_no('transfer','TRF-') AS n`)).rows[0].n;
      id = (await c.query(
        `INSERT INTO stock_transfers (company_id,transfer_no,from_warehouse_id,to_warehouse_id,memo,idempotency_key,created_by)
         VALUES (app.current_company(),$1,$2,$3,$4,$5,$6) RETURNING id`, [no, from, to, i.memo ?? null, i.idempotencyKey, userId ?? null])).rows[0].id;
    } catch (e) { mapPgError(e); }

    const moves: { wh: string; product: string; qty: string; cost: string; type: string; key: string; unitId: string }[] = [];
    for (const [idx, l] of lines.entries()) {
      const b = await this.inv.resolveBase(c, l.productId, l.unitId, l.quantity);
      const bal = await c.query('SELECT avg_cost::text AS a FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2', [l.productId, from]);
      const cost: string = bal.rows[0]?.a ?? '0';
      try {
        await c.query(`INSERT INTO stock_transfer_lines (company_id,transfer_id,line_no,product_id,quantity,unit_cost)
                       VALUES (app.current_company(),$1,$2,$3,$4,$5)`, [id, idx + 1, l.productId, b.quantity, cost]);
      } catch (e) { mapPgError(e); }
      moves.push({ wh: from, product: l.productId, qty: '-' + b.quantity, cost, type: 'transfer_out', key: `transfer:${id}:${idx}:out`, unitId: b.baseUnitId });
      moves.push({ wh: to, product: l.productId, qty: b.quantity, cost, type: 'transfer_in', key: `transfer:${id}:${idx}:in`, unitId: b.baseUnitId });
    }
    // Consistent lock order (product, then warehouse) so opposite transfers cannot deadlock each other.
    moves.sort((a, b) => (a.product + a.wh).localeCompare(b.product + b.wh) || a.key.localeCompare(b.key));
    for (const m of moves)
      await this.inv.postMovement(c, { productId: m.product, warehouseId: m.wh, unitId: m.unitId, quantity: m.qty, unitCost: m.cost,
        type: m.type, refType: 'stock_transfer', refId: id, idempotencyKey: m.key, userId });
    await this.audit.log(c, userId, 'stock_transfer.create', 'stock_transfers', id, undefined, { no, from, to, lines: lines.length });
    return { id, transferNo: no, duplicate: false };
  }

  /** Creates a count sheet (draft). counted quantities are in the product's BASE unit. */
  async createCount(c: PoolClient, userId: string | undefined, i: CountInput) {
    const wh = uuid(i.warehouseId, 'warehouseId');
    if (!Array.isArray(i.lines) || i.lines.length < 1 || i.lines.length > 2000) throw new BadRequestException('1 to 2000 lines are required');
    const lines = i.lines.map(l => ({ productId: uuid(l.productId, 'productId'), counted: decimal(l.countedQty, 'countedQty') }));
    let id = '', no = '';
    try {
      no = (await c.query(`SELECT app.next_doc_no('count','CNT-') AS n`)).rows[0].n;
      id = (await c.query(`INSERT INTO stock_counts (company_id,count_no,warehouse_id,memo,created_by)
                           VALUES (app.current_company(),$1,$2,$3,$4) RETURNING id`, [no, wh, i.memo ?? null, userId ?? null])).rows[0].id;
      for (const l of lines) {
        const sys = (await c.query(
          'SELECT COALESCE((SELECT quantity FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2),0)::text AS q', [l.productId, wh])).rows[0].q;
        await c.query(`INSERT INTO stock_count_lines (company_id,count_id,product_id,system_qty,counted_qty)
                       VALUES (app.current_company(),$1,$2,$3,$4)`, [id, l.productId, sys, l.counted]);
      }
    } catch (e) { mapPgError(e); }
    await this.audit.log(c, userId, 'stock_count.create', 'stock_counts', id, undefined, { no, wh, lines: lines.length });
    return { id, countNo: no };
  }

  /** Posts variances against CURRENT stock (not the sheet snapshot), so sales made during the count are not double-counted. */
  async postCount(c: PoolClient, userId: string | undefined, countId: string) {
    uuid(countId, 'countId');
    const hdr = (await c.query('SELECT id, warehouse_id, status FROM stock_counts WHERE id=$1 FOR UPDATE', [countId])).rows[0];
    if (!hdr) throw new NotFoundException();
    if (hdr.status !== 'draft') throw new ConflictException('Stock count already posted');
    const lines = (await c.query('SELECT product_id, counted_qty::text AS counted FROM stock_count_lines WHERE count_id=$1 ORDER BY product_id', [countId])).rows;
    const out: { productId: string; variance: string }[] = [];
    for (const l of lines) {
      const cur = (await c.query('SELECT quantity::text AS q, avg_cost::text AS a FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 FOR UPDATE',
        [l.product_id, hdr.warehouse_id])).rows[0];
      const p = (await c.query('SELECT base_unit_id, standard_cost::text AS s FROM products WHERE id=$1', [l.product_id])).rows[0];
      const current: string = cur?.q ?? '0';
      const cost: string = parseFloat(cur?.a ?? '0') > 0 ? cur.a : p.s;   // never selling price
      const variance: string = (await c.query('SELECT ($1::numeric-$2::numeric)::text AS v', [l.counted, current])).rows[0].v;
      if (parseFloat(variance) !== 0)
        await this.inv.postMovement(c, { productId: l.product_id, warehouseId: hdr.warehouse_id, unitId: p.base_unit_id, quantity: variance, unitCost: cost,
          type: 'adjustment', refType: 'stock_count', refId: countId, idempotencyKey: `count:${countId}:${l.product_id}`, userId });
      await c.query('UPDATE stock_count_lines SET variance_posted=$1, unit_cost_used=$2 WHERE count_id=$3 AND product_id=$4', [variance, cost, countId, l.product_id]);
      out.push({ productId: l.product_id, variance });
    }
    await c.query(`UPDATE stock_counts SET status='posted', posted_at=now(), posted_by=$2 WHERE id=$1`, [countId, userId ?? null]);
    await this.audit.log(c, userId, 'stock_count.post', 'stock_counts', countId, { status: 'draft' }, { status: 'posted', variances: out });
    return { id: countId, variances: out };
  }

  /** Inventory value = quantity x average COST per row, rounded per row; total is the sum of rounded rows. */
  async valuation(c: PoolClient, warehouseId?: string) {
    const wh = warehouseId ? uuid(warehouseId, 'warehouseId') : null;
    const rows = await c.query(
      `SELECT p.id AS product_id, p.code, p.name, w.code AS warehouse, b.quantity::text AS quantity, b.avg_cost::text AS avg_cost,
              round(b.quantity*b.avg_cost,2)::text AS value
         FROM stock_balances b JOIN products p ON p.id=b.product_id JOIN warehouses w ON w.id=b.warehouse_id
        WHERE b.quantity<>0 AND ($1::uuid IS NULL OR b.warehouse_id=$1) ORDER BY p.code, w.code`, [wh]);
    const total = await c.query(
      `SELECT COALESCE(sum(round(b.quantity*b.avg_cost,2)),0)::text AS t FROM stock_balances b
        WHERE b.quantity<>0 AND ($1::uuid IS NULL OR b.warehouse_id=$1)`, [wh]);
    return { rows: rows.rows, total: total.rows[0].t as string };
  }

  async lowStock(c: PoolClient) {
    const r = await c.query(
      `SELECT p.id AS product_id, p.code, p.name, p.reorder_level::text AS reorder_level, COALESCE(sum(b.quantity),0)::text AS on_hand
         FROM products p LEFT JOIN stock_balances b ON b.product_id=p.id
        WHERE p.track_stock AND p.is_active AND p.reorder_level>0
        GROUP BY p.id HAVING COALESCE(sum(b.quantity),0) <= p.reorder_level ORDER BY p.code`);
    return r.rows;
  }
}
