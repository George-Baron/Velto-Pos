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
const NEXT: Record<string, string> = { new: 'accepted', accepted: 'preparing', preparing: 'ready', ready: 'served' };
const PAY_ACCOUNT: Record<string, string> = { cash: 'cash', card: 'bank', transfer: 'bank' };
export interface PayCtx { maxDiscountPct: string }

@Injectable()
export class RestaurantService {
  constructor(private inv: InventoryService, private acc: AccountingService, private audit: AuditService) {}

  // ---------- helpers ----------
  private async account(c: PoolClient, key: string): Promise<string> {
    const r = await c.query('SELECT account_id FROM account_mappings WHERE key=$1', [key]);
    if (!r.rowCount) throw new ConflictException(`Ledger account mapping '${key}' is not configured (run the default chart setup again)`);
    return r.rows[0].account_id as string;
  }
  private key(v: any): string {
    if (typeof v !== 'string' || !v || v.length > 100) throw new BadRequestException('idempotencyKey is required (max 100 chars)');
    return v;
  }
  private async settings(c: PoolClient) {
    const s = (await one(c, 'SELECT settings FROM companies WHERE id=app.current_company()'))?.settings ?? {};
    return { rate: String(s.sales_tax_pct ?? 0), inclusive: s.prices_include_tax === true, service: String(s.service_charge_pct ?? 0),
      deductOn: (s.restaurant_deduct_on === 'served' ? 'served' : 'accepted') as 'accepted' | 'served' };
  }
  private async sum(c: PoolClient, xs: string[]): Promise<string> {
    return (await one(c, 'SELECT COALESCE(sum(x::numeric),0)::text AS s FROM unnest($1::text[]) x', [xs])).s;
  }

  // ---------- tables and reservations ----------
  async createTable(c: PoolClient, userId: string | undefined, i: any) {
    try {
      const r = await one(c, `INSERT INTO restaurant_tables (company_id,branch_id,code,seats,area) VALUES (app.current_company(),$1,$2,$3,$4) RETURNING *`,
        [uuid(i?.branchId, 'branchId'), i?.code, i?.seats, i?.area ?? null]);
      await this.audit.log(c, userId, 'table.create', 'restaurant_tables', r.id, undefined, r);
      return r;
    } catch (e) { mapPgError(e); }
  }
  /** Status is derived from live orders and bookings, never stored, so it cannot go stale. */
  async listTables(c: PoolClient) {
    return (await c.query(`
      SELECT t.id, t.code, t.seats, t.area, t.is_active,
             CASE WHEN EXISTS (SELECT 1 FROM restaurant_orders o WHERE o.table_id=t.id AND o.status='open') THEN 'occupied'
                  WHEN EXISTS (SELECT 1 FROM table_reservations r WHERE r.table_id=t.id AND r.status='booked' AND r.reserved_for BETWEEN now() - interval '30 minutes' AND now() + interval '2 hours') THEN 'reserved'
                  ELSE 'available' END AS status
        FROM restaurant_tables t WHERE t.is_active ORDER BY t.code`)).rows;
  }
  async createReservation(c: PoolClient, userId: string | undefined, i: any) {
    const tableId = uuid(i?.tableId, 'tableId');
    if (!i?.reservedFor || Number.isNaN(Date.parse(i.reservedFor))) throw new BadRequestException('reservedFor must be a valid date-time');
    if (await one(c, `SELECT 1 FROM table_reservations WHERE table_id=$1 AND status='booked' AND reserved_for BETWEEN $2::timestamptz - interval '2 hours' AND $2::timestamptz + interval '2 hours'`, [tableId, i.reservedFor]))
      throw new ConflictException('This table already has a booking within 2 hours of that time');
    try {
      const r = await one(c, `INSERT INTO table_reservations (company_id,table_id,guest_name,phone,party_size,reserved_for,created_by) VALUES (app.current_company(),$1,$2,$3,$4,$5,$6) RETURNING *`,
        [tableId, i.guestName, i.phone ?? null, i.partySize, i.reservedFor, userId ?? null]);
      await this.audit.log(c, userId, 'reservation.create', 'table_reservations', r.id, undefined, r);
      return r;
    } catch (e) { mapPgError(e); }
  }
  async cancelReservation(c: PoolClient, userId: string | undefined, id: string) {
    const r = await one(c, 'SELECT status FROM table_reservations WHERE id=$1 FOR UPDATE', [uuid(id, 'id')]);
    if (!r) throw new NotFoundException();
    if (r.status !== 'booked') throw new ConflictException(`Reservation is ${r.status}`);
    await c.query(`UPDATE table_reservations SET status='cancelled' WHERE id=$1`, [id]);
    await this.audit.log(c, userId, 'reservation.cancel', 'table_reservations', id, { status: 'booked' }, { status: 'cancelled' });
    return { id, status: 'cancelled' };
  }

  // ---------- menu ----------
  async createMenuItem(c: PoolClient, userId: string | undefined, i: any) {
    try {
      const r = await one(c, `INSERT INTO menu_items (company_id,product_id,name,category,station,price) VALUES (app.current_company(),$1,$2,$3,COALESCE($4,'hot'),$5) RETURNING *`,
        [uuid(i?.productId, 'productId'), i?.name, i?.category ?? null, i?.station ?? null, decimal(i?.price, 'price', { places: 2 })]);
      await this.audit.log(c, userId, 'menu.create', 'menu_items', r.id, undefined, r);
      return r;
    } catch (e) { mapPgError(e); }
  }
  async addModifier(c: PoolClient, userId: string | undefined, menuItemId: string, i: any) {
    try {
      const r = await one(c, `INSERT INTO menu_modifiers (company_id,menu_item_id,name,price_delta,product_id,quantity) VALUES (app.current_company(),$1,$2,$3,$4,$5) RETURNING *`,
        [uuid(menuItemId, 'menuItemId'), i?.name, decimal(i?.priceDelta ?? '0', 'priceDelta', { places: 2 }), i?.productId ? uuid(i.productId, 'productId') : null, decimal(i?.quantity ?? '0', 'quantity')]);
      await this.audit.log(c, userId, 'menu.modifier', 'menu_modifiers', r.id, undefined, r);
      return r;
    } catch (e) { mapPgError(e); }
  }
  async listMenu(c: PoolClient) {
    return (await c.query(`SELECT m.id, m.name, m.category, m.station, m.price::text AS price,
        COALESCE((SELECT json_agg(json_build_object('id', x.id, 'name', x.name, 'priceDelta', x.price_delta::text)) FROM menu_modifiers x WHERE x.menu_item_id=m.id AND x.is_active), '[]') AS modifiers
        FROM menu_items m WHERE m.is_active ORDER BY m.category, m.name`)).rows;
  }

  // ---------- orders ----------
  private async addLinesTo(c: PoolClient, orderId: string, lines: any[]) {
    if (!Array.isArray(lines) || lines.length < 1 || lines.length > 100) throw new BadRequestException('1 to 100 order lines are required');
    let n = (await one(c, 'SELECT COALESCE(max(line_no),0) AS n FROM restaurant_order_lines WHERE order_id=$1', [orderId])).n as number;
    for (const l of lines) {
      const mi = await one(c, 'SELECT id, product_id, name, station, price::text AS price, is_active FROM menu_items WHERE id=$1', [uuid(l?.menuItemId, 'menuItemId')]);
      if (!mi) throw new BadRequestException('Unknown menu item');
      if (!mi.is_active) throw new ConflictException(`${mi.name} is not on the menu`);
      const qty = decimal(l.quantity, 'quantity', { positive: true });
      const ids: string[] = (l.modifierIds ?? []).map((m: any) => uuid(m, 'modifierId'));
      const mods = ids.length ? (await c.query(`SELECT id, name, price_delta::text AS price_delta, product_id, quantity::text AS quantity FROM menu_modifiers WHERE id = ANY($1::uuid[]) AND menu_item_id=$2 AND is_active`, [ids, mi.id])).rows : [];
      if (mods.length !== new Set(ids).size) throw new BadRequestException('A modifier does not belong to this menu item');
      const modTotal = await this.sum(c, mods.map((m: any) => m.price_delta));
      const net = (await one(c, 'SELECT round($1::numeric*($2::numeric+$3::numeric),2)::text AS n', [qty, mi.price, modTotal])).n;
      try {
        await c.query(`INSERT INTO restaurant_order_lines (company_id,order_id,line_no,menu_item_id,product_id,item_name,quantity,unit_price,modifiers,modifier_total,line_net,station,notes)
                       VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12)`,
          [orderId, ++n, mi.id, mi.product_id, mi.name, qty, mi.price, JSON.stringify(mods), modTotal, net, mi.station, l.notes ?? null]);
      } catch (e) { mapPgError(e); }
    }
  }

  /** Placing an order sends every line to its kitchen station (status 'new'). */
  async placeOrder(c: PoolClient, userId: string | undefined, i: any): Promise<any> {
    const wh = uuid(i?.warehouseId, 'warehouseId'), idem = this.key(i?.idempotencyKey);
    const dup = await one(c, 'SELECT id, order_no FROM restaurant_orders WHERE idempotency_key=$1', [idem]);
    if (dup) return { id: dup.id as string, orderNo: dup.order_no as string, duplicate: true };
    const type = i.orderType ?? 'dine_in';
    if (!['dine_in', 'takeaway', 'delivery'].includes(type)) throw new BadRequestException('orderType must be dine_in, takeaway or delivery');
    if (type === 'dine_in' && !i.tableId) throw new BadRequestException('A dine-in order needs a table');
    let id = '', no = '';
    try {
      no = (await one(c, `SELECT app.next_doc_no('rord','RO-') AS n`)).n;
      id = (await one(c, `INSERT INTO restaurant_orders (company_id,order_no,table_id,warehouse_id,order_type,idempotency_key,guests,created_by)
                          VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7) RETURNING id`, [no, i.tableId ? uuid(i.tableId, 'tableId') : null, wh, type, idem, i.guests ?? null, userId ?? null])).id;
    } catch (e) { mapPgError(e); }
    await this.addLinesTo(c, id, i.lines);
    await this.audit.log(c, userId, 'rorder.create', 'restaurant_orders', id, undefined, { no, type });
    return { id, orderNo: no, duplicate: false };
  }
  async addLines(c: PoolClient, userId: string | undefined, orderId: string, i: any) {
    const o = await one(c, 'SELECT status FROM restaurant_orders WHERE id=$1 FOR UPDATE', [uuid(orderId, 'orderId')]);
    if (!o) throw new NotFoundException();
    if (o.status !== 'open') throw new ConflictException(`Order is ${o.status}`);
    await this.addLinesTo(c, orderId, i?.lines);
    await this.audit.log(c, userId, 'rorder.add', 'restaurant_orders', orderId, undefined, { lines: i.lines.length });
    return { id: orderId };
  }
  async getOrder(c: PoolClient, id: string) {
    const o = await one(c, 'SELECT * FROM restaurant_orders WHERE id=$1', [uuid(id, 'id')]);
    if (!o) throw new NotFoundException();
    return { ...o, lines: (await c.query('SELECT * FROM restaurant_order_lines WHERE order_id=$1 ORDER BY line_no', [id])).rows };
  }

  /** Split bill: moves chosen lines to a NEW order on the same table so each guest can pay separately. */
  async splitOrder(c: PoolClient, userId: string | undefined, orderId: string, i: any): Promise<any> {
    const idem = this.key(i?.idempotencyKey);
    const dup = await one(c, 'SELECT id, order_no FROM restaurant_orders WHERE idempotency_key=$1', [idem]);
    if (dup) return { id: dup.id as string, orderNo: dup.order_no as string, duplicate: true };
    const o = await one(c, 'SELECT status, table_id, warehouse_id, order_type FROM restaurant_orders WHERE id=$1 FOR UPDATE', [uuid(orderId, 'orderId')]);
    if (!o) throw new NotFoundException();
    if (o.status !== 'open') throw new ConflictException(`Order is ${o.status}`);
    const ids: string[] = (i?.lineIds ?? []).map((x: any) => uuid(x, 'lineId'));
    if (!ids.length) throw new BadRequestException('lineIds are required');
    const mv = await c.query(`SELECT id FROM restaurant_order_lines WHERE id = ANY($1::uuid[]) AND order_id=$2 AND status<>'cancelled' ORDER BY line_no FOR UPDATE`, [ids, orderId]);
    if (mv.rowCount !== new Set(ids).size) throw new BadRequestException('Every line must belong to this order and not be cancelled');
    const left = await one(c, `SELECT count(*)::int AS n FROM restaurant_order_lines WHERE order_id=$1 AND status<>'cancelled' AND id <> ALL($2::uuid[])`, [orderId, ids]);
    if (left.n < 1) throw new BadRequestException('Leave at least one line on the original order');
    const no = (await one(c, `SELECT app.next_doc_no('rord','RO-') AS n`)).n;
    const nid = (await one(c, `INSERT INTO restaurant_orders (company_id,order_no,table_id,warehouse_id,order_type,idempotency_key,created_by)
                               VALUES (app.current_company(),$1,$2,$3,$4,$5,$6) RETURNING id`, [no, o.table_id, o.warehouse_id, o.order_type, idem, userId ?? null])).id as string;
    for (const [k, r] of mv.rows.entries())
      await c.query('UPDATE restaurant_order_lines SET order_id=$2, line_no=$3 WHERE id=$1', [r.id, nid, k + 1]);
    await c.query(`UPDATE restaurant_order_lines SET line_no = line_no + 1000 WHERE order_id=$1`, [orderId]);        // renumber the rest without clashes
    await c.query(`UPDATE restaurant_order_lines l SET line_no = x.n FROM (SELECT id, row_number() OVER (ORDER BY line_no) AS n FROM restaurant_order_lines WHERE order_id=$1) x WHERE l.id=x.id`, [orderId]);
    await this.audit.log(c, userId, 'rorder.split', 'restaurant_orders', orderId, undefined, { newOrder: nid, lines: ids.length });
    return { id: nid, orderNo: no, duplicate: false };
  }

  // ---------- stock: recipe-linked deduction, reversal, waste ----------
  /** What this line consumes: the recipe (active BOM) scaled by quantity, else the product itself; plus modifier ingredients. */
  private async consumption(c: PoolClient, line: { product_id: string; quantity: string; modifiers: any[] }) {
    const ps: string[] = [], qs: string[] = [];
    const bom = await c.query(`SELECT l.component_product_id AS p, round(sum(l.quantity * $2::numeric / b.output_qty), 6)::text AS q
                                 FROM bom_lines l JOIN boms b ON b.id=l.bom_id WHERE b.product_id=$1 AND b.status='active' GROUP BY l.component_product_id`, [line.product_id, line.quantity]);
    if (bom.rowCount) for (const r of bom.rows) { ps.push(r.p); qs.push(r.q); }
    else if ((await one(c, 'SELECT track_stock FROM products WHERE id=$1', [line.product_id])).track_stock) { ps.push(line.product_id); qs.push(line.quantity); }
    for (const m of line.modifiers ?? [])
      if (m.product_id && parseFloat(m.quantity) > 0) { ps.push(m.product_id); qs.push((await one(c, 'SELECT ($1::numeric*$2::numeric)::text AS q', [m.quantity, line.quantity])).q); }
    if (!ps.length) return [];
    return (await c.query('SELECT p, sum(q::numeric)::text AS q FROM unnest($1::uuid[], $2::text[]) AS t(p, q) GROUP BY p ORDER BY p', [ps, qs])).rows as { p: string; q: string }[];
  }

  /** Takes stock out (at COST) and posts Dr COGS / Cr Inventory, or Dr Waste / Cr Inventory when the food is wasted. Never runs twice for a line. */
  private async deduct(c: PoolClient, userId: string | undefined, line: any, warehouseId: string, kind: 'deducted' | 'wasted') {
    if (line.stock_state !== 'none') return;
    let total = '0';
    for (const it of await this.consumption(c, line)) {
      const b = await one(c, 'SELECT avg_cost::text AS a FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2', [it.p, warehouseId]);
      const avg: string = b?.a ?? '0';
      const base = (await one(c, 'SELECT base_unit_id FROM products WHERE id=$1', [it.p])).base_unit_id;
      await this.inv.postMovement(c, { productId: it.p, warehouseId, unitId: base, quantity: '-' + it.q, unitCost: avg, type: kind === 'wasted' ? 'waste' : 'sale',
        refType: 'restaurant_line', refId: line.id, idempotencyKey: `rest:${line.id}:${kind}:${it.p}`, userId });
      const amt = (await one(c, 'SELECT round($1::numeric*$2::numeric,2)::text AS a', [it.q, avg])).a as string;
      await c.query('INSERT INTO restaurant_line_consumption (company_id,line_id,product_id,quantity,unit_cost,amount) VALUES (app.current_company(),$1,$2,$3,$4,$5)', [line.id, it.p, it.q, avg, amt]);
      total = (await one(c, 'SELECT ($1::numeric+$2::numeric)::text AS t', [total, amt])).t;
    }
    if (nonZero(total))
      await this.acc.createAndPost(c, { entryDate: today(), sourceType: 'restaurant_line', sourceId: line.id, idempotencyKey: `rline-je:${line.id}:${kind}`, userId,
        memo: kind === 'wasted' ? 'Food wasted' : 'Food cost', lines: [{ accountId: await this.account(c, kind === 'wasted' ? 'inventory_adjustment' : 'cogs'), debit: total }, { accountId: await this.account(c, 'inventory'), credit: total }] });
    await c.query('UPDATE restaurant_order_lines SET stock_state=$2, cogs_amount=$3 WHERE id=$1', [line.id, kind, total]);
  }

  private async lineWithOrder(c: PoolClient, lineId: string) {
    const l = await one(c, `SELECT l.*, l.quantity::text AS quantity, o.warehouse_id, o.status AS order_status FROM restaurant_order_lines l
                              JOIN restaurant_orders o ON o.id=l.order_id WHERE l.id=$1 FOR UPDATE OF l`, [uuid(lineId, 'lineId')]);
    if (!l) throw new NotFoundException();
    return l;
  }

  /** Kitchen workflow: new -> accepted -> preparing -> ready -> served, one step at a time. Deducts ingredients at the configured moment. */
  async setLineStatus(c: PoolClient, userId: string | undefined, lineId: string, status: string) {
    const l = await this.lineWithOrder(c, lineId);
    if (NEXT[l.status] !== status) throw new ConflictException(`A line that is '${l.status}' can only move to '${NEXT[l.status] ?? 'nothing'}'`);
    const st = await this.settings(c);
    await c.query(`UPDATE restaurant_order_lines SET status=$2, status_at=now() WHERE id=$1`, [lineId, status]);
    if (status === st.deductOn) await this.deduct(c, userId, l, l.warehouse_id, 'deducted');
    await this.audit.log(c, userId, 'rline.status', 'restaurant_order_lines', lineId, { status: l.status }, { status });
    return { id: lineId, status };
  }

  /**
   * Cancel a line. Not yet prepared: stock goes back at the ORIGINAL cost. Already preparing/ready: the food is wasted,
   * so stock does NOT return and its cost moves from COGS to the waste account.
   */
  async cancelLine(c: PoolClient, userId: string | undefined, lineId: string, reason: string) {
    if (!reason) throw new BadRequestException('A cancellation reason is required');
    const l = await this.lineWithOrder(c, lineId);
    if (l.order_status !== 'open') throw new ConflictException('The order is already closed');
    if (l.status === 'served') throw new ConflictException('A served line cannot be cancelled');
    if (l.status === 'cancelled') throw new ConflictException('Already cancelled');
    const prepared = ['preparing', 'ready'].includes(l.status);
    if (l.stock_state === 'deducted' && !prepared) {
      const rows = (await c.query('SELECT product_id, quantity::text AS q, unit_cost::text AS u, amount::text AS a FROM restaurant_line_consumption WHERE line_id=$1 ORDER BY product_id', [lineId])).rows;
      for (const r of rows) {
        const base = (await one(c, 'SELECT base_unit_id FROM products WHERE id=$1', [r.product_id])).base_unit_id;
        await this.inv.postMovement(c, { productId: r.product_id, warehouseId: l.warehouse_id, unitId: base, quantity: r.q, unitCost: r.u, type: 'sale_return',
          refType: 'restaurant_line', refId: lineId, idempotencyKey: `rest:${lineId}:ret:${r.product_id}`, userId });
      }
      const total = await this.sum(c, rows.map((r: any) => r.a));
      if (nonZero(total))
        await this.acc.createAndPost(c, { entryDate: today(), sourceType: 'restaurant_line', sourceId: lineId, idempotencyKey: `rline-je:${lineId}:returned`, userId, memo: 'Cancelled before preparation',
          lines: [{ accountId: await this.account(c, 'inventory'), debit: total }, { accountId: await this.account(c, 'cogs'), credit: total }] });
      await c.query(`UPDATE restaurant_order_lines SET stock_state='returned', cogs_amount=0 WHERE id=$1`, [lineId]);
    } else if (prepared && l.stock_state === 'deducted') {
      if (nonZero(l.cogs_amount))
        await this.acc.createAndPost(c, { entryDate: today(), sourceType: 'restaurant_line', sourceId: lineId, idempotencyKey: `rline-je:${lineId}:reclass`, userId, memo: 'Cancelled after preparation: wasted',
          lines: [{ accountId: await this.account(c, 'inventory_adjustment'), debit: l.cogs_amount }, { accountId: await this.account(c, 'cogs'), credit: l.cogs_amount }] });
      await c.query(`UPDATE restaurant_order_lines SET stock_state='wasted' WHERE id=$1`, [lineId]);
    } else if (prepared && l.stock_state === 'none') {
      await this.deduct(c, userId, l, l.warehouse_id, 'wasted');       // food was made but never deducted: it is waste
    }
    await c.query(`UPDATE restaurant_order_lines SET status='cancelled', cancel_reason=$2, status_at=now() WHERE id=$1`, [lineId, reason]);
    await this.audit.log(c, userId, 'rline.cancel', 'restaurant_order_lines', lineId, { status: l.status, stock: l.stock_state }, { status: 'cancelled', reason, wasted: prepared });
    return { id: lineId, status: 'cancelled', wasted: prepared };
  }

  async voidOrder(c: PoolClient, userId: string | undefined, orderId: string, reason: string) {
    const o = await one(c, 'SELECT status FROM restaurant_orders WHERE id=$1 FOR UPDATE', [uuid(orderId, 'orderId')]);
    if (!o) throw new NotFoundException();
    if (o.status !== 'open') throw new ConflictException(`Order is ${o.status}`);
    const lines = (await c.query(`SELECT id, status FROM restaurant_order_lines WHERE order_id=$1 AND status<>'cancelled' ORDER BY line_no`, [orderId])).rows;
    if (lines.some((l: any) => l.status === 'served')) throw new ConflictException('An order with served lines cannot be voided');
    for (const l of lines) await this.cancelLine(c, userId, l.id, reason);
    await c.query(`UPDATE restaurant_orders SET status='cancelled' WHERE id=$1`, [orderId]);
    await this.audit.log(c, userId, 'rorder.void', 'restaurant_orders', orderId, { status: 'open' }, { status: 'cancelled', reason });
    return { id: orderId, status: 'cancelled' };
  }

  /** The one place the bill is calculated (discount, service charge, tax inclusive or exclusive). Used by quote() and pay(), so they cannot differ. */
  private async totalsFor(c: PoolClient, orderId: string, dpct: string) {
    const st = await this.settings(c);
    return one(c, `
      WITH s AS (SELECT COALESCE(sum(line_net),0) AS net FROM restaurant_order_lines WHERE order_id=$1 AND status<>'cancelled'),
           d AS (SELECT net, round(net*$2::numeric/100,2) AS disc FROM s),
           b AS (SELECT net, disc, net-disc AS base FROM d),
           v AS (SELECT *, round(base*$3::numeric/100,2) AS svc FROM b),
           t AS (SELECT *, CASE WHEN $5::boolean THEN round((base+svc) - (base+svc)/(1+$4::numeric/100),2) ELSE round((base+svc)*$4::numeric/100,2) END AS tax,
                           CASE WHEN $5::boolean THEN round(base - base/(1+$4::numeric/100),2) ELSE 0 END AS tax_base FROM v)
      SELECT net::text, disc::text, svc::text, tax::text,
             (CASE WHEN $5::boolean THEN base+svc ELSE base+svc+tax END)::text AS total,
             (CASE WHEN $5::boolean THEN base - tax_base ELSE base END)::text AS sales_credit,
             (CASE WHEN $5::boolean THEN svc - (tax - tax_base) ELSE svc END)::text AS svc_credit FROM t`, [orderId, dpct, st.service, st.rate, st.inclusive]);
  }

  /** What the guest will be charged right now. Writes nothing. */
  async quote(c: PoolClient, orderId: string, discountPct: any, ctx: PayCtx) {
    const o = await one(c, 'SELECT status FROM restaurant_orders WHERE id=$1', [uuid(orderId, 'orderId')]);
    if (!o) throw new NotFoundException('Order not found');
    if (o.status !== 'open') throw new ConflictException(`Order is ${o.status}`);
    const dpct = discountPct === undefined || discountPct === '' || discountPct === null ? '0' : decimal(discountPct, 'discountPct', { places: 4 });
    if ((await one(c, 'SELECT $1::numeric > $2::numeric AS over', [dpct, ctx.maxDiscountPct])).over) throw new ForbiddenException(`Discount ${dpct}% exceeds your limit of ${ctx.maxDiscountPct}%`);
    if (!(await one(c, `SELECT 1 FROM restaurant_order_lines WHERE order_id=$1 AND status<>'cancelled' LIMIT 1`, [orderId]))) throw new BadRequestException('The order has no live lines');
    const t = await this.totalsFor(c, orderId, dpct);
    return { net: t.net as string, discount: t.disc as string, serviceCharge: t.svc as string, tax: t.tax as string, total: t.total as string };
  }

  async listOrders(c: PoolClient, status = 'open') {
    if (!['open', 'closed', 'cancelled'].includes(status)) throw new BadRequestException('status must be open, closed or cancelled');
    return (await c.query(`
      SELECT o.id, o.order_no, o.order_type, o.status, t.code AS table_code, o.created_at, o.total::text AS total,
             (SELECT COALESCE(sum(l.line_net),0)::text FROM restaurant_order_lines l WHERE l.order_id=o.id AND l.status<>'cancelled') AS net,
             (SELECT count(*)::int FROM restaurant_order_lines l WHERE l.order_id=o.id AND l.status<>'cancelled') AS lines
        FROM restaurant_orders o LEFT JOIN restaurant_tables t ON t.id=o.table_id WHERE o.status=$1 ORDER BY o.created_at DESC LIMIT 100`, [status])).rows;
  }

  // ---------- payment ----------
  /**
   * Settles the whole order (multi-tender allowed). Any line whose ingredients were not yet deducted is deducted first,
   * so revenue and food cost always land together. Posts Dr Cash/Bank / Cr Sales, Service Charge, VAT.
   */
  async pay(c: PoolClient, userId: string | undefined, orderId: string, i: any, ctx: PayCtx): Promise<any> {
    const idem = this.key(i?.idempotencyKey);
    const o = await one(c, 'SELECT status, warehouse_id, pay_key, total::text AS total FROM restaurant_orders WHERE id=$1 FOR UPDATE', [uuid(orderId, 'orderId')]);
    if (!o) throw new NotFoundException('Order not found');
    if (o.status === 'closed' && o.pay_key === idem) return { id: orderId, total: o.total as string, duplicate: true };
    if (o.status !== 'open') throw new ConflictException(`Order is ${o.status}`);
    if (!Array.isArray(i.payments) || i.payments.length < 1 || i.payments.length > 10) throw new BadRequestException('1 to 10 payments are required');
    const payments = i.payments.map((p: any) => {
      if (!PAY_ACCOUNT[p?.method]) throw new BadRequestException('payment method must be cash, card or transfer');
      return { method: p.method as string, amount: decimal(p.amount, 'payment amount', { positive: true, places: 2 }), reference: p.reference ?? null };
    });
    const dpct = i.discountPct === undefined ? '0' : decimal(i.discountPct, 'discountPct', { places: 4 });
    if ((await one(c, 'SELECT $1::numeric > $2::numeric AS over', [dpct, ctx.maxDiscountPct])).over) throw new ForbiddenException(`Discount ${dpct}% exceeds your limit of ${ctx.maxDiscountPct}%`);
    const live = (await c.query(`SELECT l.*, l.quantity::text AS quantity FROM restaurant_order_lines l WHERE l.order_id=$1 AND l.status<>'cancelled' ORDER BY l.line_no FOR UPDATE`, [orderId])).rows;
    if (!live.length) throw new BadRequestException('The order has no live lines to pay');
    for (const l of live) await this.deduct(c, userId, l, o.warehouse_id, 'deducted');

    const t = await this.totalsFor(c, orderId, dpct);
    const paid = await this.sum(c, payments.map((p: any) => p.amount));
    if (!(await one(c, 'SELECT $1::numeric = $2::numeric AS ok', [paid, t.total])).ok) throw new BadRequestException(`Payments (${paid}) must equal the order total (${t.total})`);

    const lines: { accountId: string; debit?: string; credit?: string }[] = [];
    for (const r of (await c.query(`SELECT k, sum(a::numeric)::text AS a FROM unnest($1::text[], $2::text[]) AS t(k, a) GROUP BY k ORDER BY k`,
      [payments.map((p: any) => PAY_ACCOUNT[p.method]), payments.map((p: any) => p.amount)])).rows) lines.push({ accountId: await this.account(c, r.k), debit: r.a });
    if (nonZero(t.sales_credit)) lines.push({ accountId: await this.account(c, 'sales'), credit: t.sales_credit });
    if (nonZero(t.svc_credit)) lines.push({ accountId: await this.account(c, 'service_charge'), credit: t.svc_credit });
    if (nonZero(t.tax)) lines.push({ accountId: await this.account(c, 'vat_output'), credit: t.tax });
    await this.acc.createAndPost(c, { entryDate: today(), sourceType: 'restaurant_order', sourceId: orderId, idempotencyKey: `rord-je:${orderId}`, userId, memo: 'Restaurant sale', lines });
    try {
      for (const [k, p] of payments.entries())
        await c.query('INSERT INTO restaurant_payments (company_id,order_id,line_no,method,amount,reference) VALUES (app.current_company(),$1,$2,$3,$4,$5)', [orderId, k + 1, p.method, p.amount, p.reference]);
    } catch (e) { mapPgError(e); }
    const cogs = (await one(c, `SELECT COALESCE(sum(cogs_amount) FILTER (WHERE stock_state='deducted'),0)::text AS c FROM restaurant_order_lines WHERE order_id=$1`, [orderId])).c;
    await c.query(`UPDATE restaurant_orders SET status='closed', pay_key=$2, net_total=$3, discount_total=$4, service_charge=$5, tax_total=$6, total=$7, cogs_total=$8, closed_at=now(), closed_by=$9 WHERE id=$1`,
      [orderId, idem, t.net, t.disc, t.svc, t.tax, t.total, cogs, userId ?? null]);
    await this.audit.log(c, userId, 'rorder.pay', 'restaurant_orders', orderId, { status: 'open' }, { status: 'closed', total: t.total });
    return { id: orderId, net: t.net as string, discount: t.disc as string, serviceCharge: t.svc as string, tax: t.tax as string, total: t.total as string, cogs: cogs as string, duplicate: false };
  }

  // ---------- kitchen display ----------
  async kitchen(c: PoolClient, station?: string) {
    return (await c.query(`
      SELECT l.id AS line_id, o.order_no, o.order_type, t.code AS table_code, l.item_name, l.quantity::text AS quantity, l.station, l.status, l.notes, l.modifiers,
             l.created_at, l.status_at
        FROM restaurant_order_lines l JOIN restaurant_orders o ON o.id=l.order_id LEFT JOIN restaurant_tables t ON t.id=o.table_id
       WHERE l.status IN ('new','accepted','preparing','ready') AND o.status <> 'cancelled' AND ($1::text IS NULL OR l.station=$1)
       ORDER BY l.created_at, l.line_no`, [station ?? null])).rows;
  }

  // ---------- waste and reporting ----------
  async recordWaste(c: PoolClient, userId: string | undefined, i: any): Promise<any> {
    const idem = this.key(i?.idempotencyKey), wh = uuid(i?.warehouseId, 'warehouseId'), pid = uuid(i?.productId, 'productId');
    if (!i.reason) throw new BadRequestException('A reason is required');
    const qty = decimal(i.quantity, 'quantity', { positive: true });
    const dup = await one(c, 'SELECT id FROM stock_waste WHERE idempotency_key=$1', [idem]);
    if (dup) return { id: dup.id as string, duplicate: true };
    const p = await one(c, 'SELECT base_unit_id FROM products WHERE id=$1', [pid]);
    if (!p) throw new BadRequestException('Unknown product');
    const avg: string = (await one(c, 'SELECT avg_cost::text AS a FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2', [pid, wh]))?.a ?? '0';
    await this.inv.postMovement(c, { productId: pid, warehouseId: wh, unitId: p.base_unit_id, quantity: '-' + qty, unitCost: avg, type: 'waste', refType: 'waste', refId: idem, idempotencyKey: `waste:${idem}`, userId });
    const amt = (await one(c, 'SELECT round($1::numeric*$2::numeric,2)::text AS a', [qty, avg])).a as string;
    const id = (await one(c, `INSERT INTO stock_waste (company_id,product_id,warehouse_id,quantity,unit_cost,amount,reason,idempotency_key,created_by) VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [pid, wh, qty, avg, amt, i.reason, idem, userId ?? null])).id as string;
    if (nonZero(amt))
      await this.acc.createAndPost(c, { entryDate: today(), sourceType: 'waste', sourceId: id, idempotencyKey: `waste-je:${id}`, userId, memo: `Waste: ${i.reason}`,
        lines: [{ accountId: await this.account(c, 'inventory_adjustment'), debit: amt }, { accountId: await this.account(c, 'inventory'), credit: amt }] });
    await this.audit.log(c, userId, 'waste.record', 'stock_waste', id, undefined, { pid, qty, amt, reason: i.reason });
    return { id, amount: amt, duplicate: false };
  }

  /** Food cost % per dish from COST of the recipe, plus wasted cost shown separately. */
  async foodCostReport(c: PoolClient, from?: string, to?: string) {
    const rows = (await c.query(`
      SELECT m.name, sum(l.quantity)::text AS qty, sum(l.line_net)::text AS revenue, sum(l.cogs_amount)::text AS cogs, (sum(l.line_net) - sum(l.cogs_amount))::text AS gross_profit,
             CASE WHEN sum(l.line_net) = 0 THEN NULL ELSE round(sum(l.cogs_amount) / sum(l.line_net) * 100, 2)::text END AS food_cost_pct
        FROM restaurant_order_lines l JOIN restaurant_orders o ON o.id=l.order_id JOIN menu_items m ON m.id=l.menu_item_id
       WHERE o.status='closed' AND l.status <> 'cancelled' AND l.stock_state='deducted'
         AND ($1::date IS NULL OR o.closed_at::date >= $1::date) AND ($2::date IS NULL OR o.closed_at::date <= $2::date)
       GROUP BY m.id ORDER BY m.name`, [from ?? null, to ?? null])).rows;
    const w = await one(c, `SELECT (COALESCE((SELECT sum(cogs_amount) FROM restaurant_order_lines WHERE stock_state='wasted'),0)
                                  + COALESCE((SELECT sum(amount) FROM stock_waste),0))::text AS w`);
    return { rows, wasteCost: w.w as string };
  }
}
