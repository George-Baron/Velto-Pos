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
const PAY_ACCOUNT: Record<string, string> = { cash: 'cash', card: 'bank', transfer: 'bank', credit: 'accounts_receivable' };

export interface SaleCtx { allowPriceOverride: boolean; maxDiscountPct: string }
type Calc = { idx: number; productId: string; unitId: string; qty: string; price: string; dpct: string; disc: string; tax: string; net: string; gross: string;
  bq: string; avg: string; cogs: string; stocked: boolean; baseUnit: string };

@Injectable()
export class SalesService {
  constructor(private inv: InventoryService, private acc: AccountingService, private audit: AuditService) {}

  private async account(c: PoolClient, key: string): Promise<string> {
    const r = await c.query('SELECT account_id FROM account_mappings WHERE key=$1', [key]);
    if (!r.rowCount) throw new ConflictException(`Ledger account mapping '${key}' is not configured (run the default chart setup again)`);
    return r.rows[0].account_id as string;
  }
  private key(v: any): string {
    if (typeof v !== 'string' || !v || v.length > 100) throw new BadRequestException('idempotencyKey is required (max 100 chars)');
    return v;
  }
  private async taxSettings(c: PoolClient) {
    const s = (await one(c, 'SELECT settings FROM companies WHERE id=app.current_company()'))?.settings ?? {};
    return { rate: String(s.sales_tax_pct ?? 0), inclusive: s.prices_include_tax === true };
  }
  private async openShiftOrThrow(c: PoolClient, shiftId: string) {
    const s = await one(c, 'SELECT status FROM pos_shifts WHERE id=$1', [uuid(shiftId, 'shiftId')]);
    if (!s) throw new BadRequestException('Unknown shift');
    if (s.status !== 'open') throw new ConflictException('Shift is closed');
  }

  // ---------- cashier shifts ----------
  async openShift(c: PoolClient, userId: string | undefined, i: any) {
    const wh = uuid(i?.warehouseId, 'warehouseId'), float = decimal(i?.openingFloat ?? '0', 'openingFloat', { places: 2 });
    try {
      const no = (await one(c, `SELECT app.next_doc_no('shift','SH-') AS n`)).n;
      const r = await one(c, `INSERT INTO pos_shifts (company_id,shift_no,warehouse_id,opened_by,opening_float) VALUES (app.current_company(),$1,$2,$3,$4) RETURNING id`, [no, wh, userId, float]);
      await this.audit.log(c, userId, 'shift.open', 'pos_shifts', r.id, undefined, { no, float });
      return { id: r.id as string, shiftNo: no };
    } catch (e: any) {
      if (e?.constraint === 'one_open_shift_per_user') throw new ConflictException('You already have an open shift');
      mapPgError(e);
    }
  }

  /** Expected cash = opening float + cash taken - cash refunded during the shift. Variance is recorded, never hidden. */
  async closeShift(c: PoolClient, userId: string | undefined, id: string, i: any) {
    const counted = decimal(i?.countedCash, 'countedCash', { places: 2 });
    const s = await one(c, 'SELECT status FROM pos_shifts WHERE id=$1 FOR UPDATE', [uuid(id, 'id')]);
    if (!s) throw new NotFoundException();
    if (s.status !== 'open') throw new ConflictException('Shift is already closed');
    const r = await one(c, `SELECT (opening_float
         + COALESCE((SELECT sum(p.amount) FROM sale_payments p JOIN sales x ON x.id=p.sale_id WHERE x.shift_id=$1 AND p.method='cash'),0)
         - COALESCE((SELECT sum(gross_total) FROM sale_returns WHERE shift_id=$1 AND refund_method='cash'),0))::text AS expected FROM pos_shifts WHERE id=$1`, [id]);
    const v = (await one(c, 'SELECT ($1::numeric - $2::numeric)::text AS v', [counted, r.expected])).v as string;
    await c.query(`UPDATE pos_shifts SET status='closed', closed_at=now(), closed_by=$2, counted_cash=$3, expected_cash=$4, variance=$5 WHERE id=$1`, [id, userId ?? null, counted, r.expected, v]);
    await this.audit.log(c, userId, 'shift.close', 'pos_shifts', id, { status: 'open' }, { counted, expected: r.expected, variance: v });
    return { id, expectedCash: r.expected as string, countedCash: (await one(c, 'SELECT counted_cash::text AS c FROM pos_shifts WHERE id=$1', [id])).c as string, variance: v };
  }

  // ---------- sale ----------
  /**
   * One atomic transaction: prices come from the product (server side), stock is deducted at COST,
   * COGS and revenue are posted, payments must equal the total. Any failure rolls everything back.
   */
  async createSale(c: PoolClient, userId: string | undefined, i: any, ctx: SaleCtx): Promise<any> {
    const wh = uuid(i?.warehouseId, 'warehouseId'), idem = this.key(i?.idempotencyKey);
    const dup = await one(c, 'SELECT id, sale_no, total::text AS total FROM sales WHERE idempotency_key=$1', [idem]);
    if (dup) return { id: dup.id as string, saleNo: dup.sale_no as string, total: dup.total as string, duplicate: true };
    const channel = i.channel ?? 'retail';
    if (!['retail', 'wholesale'].includes(channel)) throw new BadRequestException("channel must be 'retail' or 'wholesale'");
    const customerId = i.customerId ? uuid(i.customerId, 'customerId') : null;
    if (i.shiftId) await this.openShiftOrThrow(c, i.shiftId);
    if (!Array.isArray(i.lines) || i.lines.length < 1 || i.lines.length > 200) throw new BadRequestException('1 to 200 lines are required');
    if (!Array.isArray(i.payments) || i.payments.length < 1 || i.payments.length > 10) throw new BadRequestException('1 to 10 payments are required');
    const payments = i.payments.map((p: any) => {
      if (!PAY_ACCOUNT[p?.method]) throw new BadRequestException('payment method must be cash, card, transfer or credit');
      return { method: p.method as string, amount: decimal(p.amount, 'payment amount', { positive: true, places: 2 }), reference: p.reference ?? null };
    });
    const priced = await this.priceLines(c, wh, channel, i.lines, ctx);
    const { calcs, tax } = priced;
    const p0 = await one(c, `SELECT (SELECT sum(x::numeric) FROM unnest($1::text[]) x)::text AS paid, (SELECT sum(x::numeric) FROM unnest($2::text[]) x)::text AS credit`,
      [payments.map((p: any) => p.amount), payments.filter((p: any) => p.method === 'credit').map((p: any) => p.amount)]);
    const t = { net: priced.net, tax: priced.taxTotal, gross: priced.gross, cogs: priced.cogs, paid: p0.paid as string, credit: p0.credit as string | null };
    if ((await one(c, 'SELECT $1::numeric = $2::numeric AS ok', [t.gross, t.paid])).ok !== true)
      throw new BadRequestException(`Payments (${t.paid}) must equal the sale total (${t.gross})`);

    if (t.credit !== null) {
      if (!customerId) throw new BadRequestException('A credit sale needs a customer');
      await this.assertCredit(c, customerId, t.credit);
    }
    let id = '', no = '';
    try {
      no = (await one(c, `SELECT app.next_doc_no('sale','S-') AS n`)).n;
      id = (await one(c, `INSERT INTO sales (company_id,sale_no,customer_id,warehouse_id,shift_id,channel,net_total,tax_total,total,cogs_total,idempotency_key,created_by)
                          VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [no, customerId, wh, i.shiftId ?? null, channel, t.net, t.tax, t.gross, t.cogs, idem, userId ?? null])).id;
      for (const x of calcs)
        await c.query(`INSERT INTO sale_lines (company_id,sale_id,line_no,product_id,unit_id,quantity,base_qty,unit_price,discount_pct,discount_amount,tax_rate,line_net,tax_amount,line_gross,unit_cost,cogs_amount,stocked)
                       VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [id, x.idx + 1, x.productId, x.unitId, x.qty, x.bq, x.price, x.dpct, x.disc, tax.rate, x.net, x.tax, x.gross, x.avg, x.cogs, x.stocked]);
      for (const [idx, p] of payments.entries())
        await c.query('INSERT INTO sale_payments (company_id,sale_id,line_no,method,amount,reference) VALUES (app.current_company(),$1,$2,$3,$4,$5)', [id, idx + 1, p.method, p.amount, p.reference]);
    } catch (e) { mapPgError(e); }

    // stock out at COST, in fixed (product) order so concurrent sales cannot deadlock
    for (const x of [...calcs].filter(x => x.stocked).sort((a, b) => a.productId.localeCompare(b.productId) || a.idx - b.idx))
      await this.inv.postMovement(c, { productId: x.productId, warehouseId: wh, unitId: x.baseUnit, quantity: '-' + x.bq, unitCost: x.avg, type: 'sale',
        refType: 'sale', refId: id, idempotencyKey: `sale:${id}:${x.idx}`, userId });

    const lines: { accountId: string; debit?: string; credit?: string }[] = [];
    const byAcc = (await c.query(`SELECT CASE method WHEN 'cash' THEN 'cash' WHEN 'credit' THEN 'accounts_receivable' ELSE 'bank' END AS k, sum(amount)::text AS a
                                    FROM sale_payments WHERE sale_id=$1 GROUP BY 1 ORDER BY 1`, [id])).rows;
    for (const r of byAcc) lines.push({ accountId: await this.account(c, r.k), debit: r.a });
    if (nonZero(t.net)) lines.push({ accountId: await this.account(c, 'sales'), credit: t.net });
    if (nonZero(t.tax)) lines.push({ accountId: await this.account(c, 'vat_output'), credit: t.tax });
    if (nonZero(t.cogs)) lines.push({ accountId: await this.account(c, 'cogs'), debit: t.cogs }, { accountId: await this.account(c, 'inventory'), credit: t.cogs });
    if (lines.length >= 2) await this.acc.createAndPost(c, { entryDate: today(), sourceType: 'sale', sourceId: id, idempotencyKey: `sale-je:${id}`, userId, memo: `Sale ${no}`, lines });
    await this.audit.log(c, userId, 'sale.create', 'sales', id, undefined, { no, total: t.gross, lines: calcs.length });
    return { id, saleNo: no, net: t.net as string, tax: t.tax as string, total: t.gross as string, cogs: t.cogs as string, duplicate: false };
  }

  /** Prices every line on the server (price list, unit factor, discount, tax, cost). Used by both quote and sale so they can never disagree. */
  private async priceLines(c: PoolClient, wh: string, channel: string, lines: any[], ctx: SaleCtx) {
    const tax = await this.taxSettings(c);
    const calcs: Calc[] = [];
    for (const [idx, l] of lines.entries()) {
      const productId = uuid(l?.productId, 'productId');
      const p = await one(c, `SELECT base_unit_id, track_stock, is_active, retail_price::text AS rp, wholesale_price::text AS wp FROM products WHERE id=$1`, [productId]);
      if (!p) throw new BadRequestException('Unknown product');
      if (!p.is_active) throw new ConflictException('Product is inactive');
      const unitId = l.unitId ? uuid(l.unitId, 'unitId') : p.base_unit_id;
      let factor = '1';
      if (unitId !== p.base_unit_id) {
        const f = await one(c, 'SELECT factor::text AS f FROM product_units WHERE product_id=$1 AND unit_id=$2', [productId, unitId]);
        if (!f) throw new BadRequestException('No conversion defined for this unit');
        factor = f.f;
      }
      const basePrice = channel === 'wholesale' && parseFloat(p.wp) > 0 ? p.wp : p.rp;
      let override: string | null = null;
      if (l.unitPrice !== undefined) {
        if (!ctx.allowPriceOverride) throw new ForbiddenException('You do not have permission to override prices');
        override = decimal(l.unitPrice, 'unitPrice', { places: 4 });
      }
      const dpct = l.discountPct === undefined ? '0' : decimal(l.discountPct, 'discountPct', { places: 4 });
      if ((await one(c, 'SELECT $1::numeric > $2::numeric AS over', [dpct, ctx.maxDiscountPct])).over)
        throw new ForbiddenException(`Discount ${dpct}% exceeds your limit of ${ctx.maxDiscountPct}%`);
      const qty = decimal(l.quantity, 'quantity', { positive: true });
      const stocked = !!p.track_stock;
      const avg: string = stocked ? ((await one(c, 'SELECT avg_cost::text AS a FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2', [productId, wh]))?.a ?? '0') : '0';
      const k = await one(c, `
        WITH t1 AS (SELECT $1::numeric qty, COALESCE($3::numeric, round($2::numeric*$4::numeric,4)) price, $5::numeric dpct, $6::numeric rate, $7::boolean incl, $4::numeric factor, $8::numeric avgc),
        t2 AS (SELECT *, round(qty*price,2) AS g FROM t1),
        t3 AS (SELECT *, round(g*dpct/100,2) AS disc FROM t2),
        t4 AS (SELECT *, g-disc AS base FROM t3),
        t5 AS (SELECT *, CASE WHEN incl THEN round(base - base/(1+rate/100),2) ELSE round(base*rate/100,2) END AS tx FROM t4)
        SELECT price::text, disc::text, tx::text AS tax, (CASE WHEN incl THEN base-tx ELSE base END)::text AS net, (CASE WHEN incl THEN base ELSE base+tx END)::text AS gross,
               (qty*factor)::text AS bq, round(qty*factor*avgc,2)::text AS cogs FROM t5`,
        [qty, basePrice, override, factor, dpct, tax.rate, tax.inclusive, avg]);
      calcs.push({ idx, productId, unitId, qty, price: k.price, dpct, disc: k.disc, tax: k.tax, net: k.net, gross: k.gross, bq: k.bq, avg, cogs: stocked ? k.cogs : '0', stocked, baseUnit: p.base_unit_id });
    }
    const t = await one(c, `SELECT (SELECT sum(x::numeric) FROM unnest($1::text[]) x)::text AS net, (SELECT sum(x::numeric) FROM unnest($2::text[]) x)::text AS tax,
                                   (SELECT sum(x::numeric) FROM unnest($3::text[]) x)::text AS gross, (SELECT sum(x::numeric) FROM unnest($4::text[]) x)::text AS cogs`,
      [calcs.map(x => x.net), calcs.map(x => x.tax), calcs.map(x => x.gross), calcs.map(x => x.cogs)]);
    return { calcs, tax, net: t.net as string, taxTotal: t.tax as string, gross: t.gross as string, cogs: t.cogs as string };
  }

  /** What would this cart cost? Nothing is written. Cost figures are not returned (cashiers must not see them). */
  async quote(c: PoolClient, i: any, ctx: SaleCtx) {
    const wh = uuid(i?.warehouseId, 'warehouseId'), channel = i?.channel ?? 'retail';
    if (!['retail', 'wholesale'].includes(channel)) throw new BadRequestException("channel must be 'retail' or 'wholesale'");
    if (!Array.isArray(i?.lines) || i.lines.length < 1 || i.lines.length > 200) throw new BadRequestException('1 to 200 lines are required');
    const r = await this.priceLines(c, wh, channel, i.lines, ctx);
    return { net: r.net, tax: r.taxTotal, total: r.gross, taxRate: r.tax.rate, pricesIncludeTax: r.tax.inclusive,
      lines: r.calcs.map(x => ({ productId: x.productId, quantity: x.qty, unitPrice: x.price, discount: x.disc, net: x.net, tax: x.tax, gross: x.gross })) };
  }

  private async customerOutstanding(c: PoolClient, customerId: string): Promise<string> {
    return (await one(c, `SELECT (COALESCE((SELECT sum(p.amount) FROM sale_payments p JOIN sales s ON s.id=p.sale_id WHERE s.customer_id=$1 AND p.method='credit'),0)
        - COALESCE((SELECT sum(amount) FROM customer_receipts WHERE customer_id=$1),0)
        - COALESCE((SELECT sum(r.gross_total) FROM sale_returns r JOIN sales s ON s.id=r.sale_id WHERE s.customer_id=$1 AND r.refund_method='credit'),0))::text AS o`, [customerId])).o;
  }
  private async assertCredit(c: PoolClient, customerId: string, amount: string) {
    const cu = await one(c, 'SELECT is_active, credit_limit::text AS lim FROM customers WHERE id=$1 FOR UPDATE', [customerId]);   // serialises concurrent credit sales
    if (!cu) throw new BadRequestException('Unknown customer');
    if (!cu.is_active) throw new ConflictException('Customer is inactive');
    const out = await this.customerOutstanding(c, customerId);
    if (!(await one(c, 'SELECT ($1::numeric + $2::numeric) <= $3::numeric AS ok', [out, amount, cu.lim])).ok)
      throw new ConflictException(`Credit limit exceeded: outstanding ${out} + ${amount} is over the limit of ${cu.lim}`);
  }
  async customerBalance(c: PoolClient, customerId: string) {
    uuid(customerId, 'customerId');
    const cu = await one(c, 'SELECT credit_limit::text AS lim FROM customers WHERE id=$1', [customerId]);
    if (!cu) throw new NotFoundException();
    return { customerId, outstanding: await this.customerOutstanding(c, customerId), creditLimit: cu.lim as string };
  }

  // ---------- refunds / returns ----------
  async refund(c: PoolClient, userId: string | undefined, saleId: string, i: any): Promise<any> {
    const idem = this.key(i?.idempotencyKey);
    const dup = await one(c, 'SELECT id, return_no, gross_total::text AS g FROM sale_returns WHERE idempotency_key=$1', [idem]);
    if (dup) return { id: dup.id as string, returnNo: dup.return_no as string, gross: dup.g as string, duplicate: true };
    const method = i.refundMethod;
    if (!['cash', 'bank', 'credit'].includes(method)) throw new BadRequestException("refundMethod must be 'cash', 'bank' or 'credit'");
    const sale = await one(c, 'SELECT warehouse_id, customer_id FROM sales WHERE id=$1', [uuid(saleId, 'saleId')]);
    if (!sale) throw new NotFoundException('Sale not found');
    if (method === 'credit' && !sale.customer_id) throw new BadRequestException('A credit refund needs a sale linked to a customer');
    if (i.shiftId) await this.openShiftOrThrow(c, i.shiftId);
    if (!Array.isArray(i.lines) || i.lines.length < 1) throw new BadRequestException('At least one line is required');
    const req = i.lines.map((l: any) => ({ id: uuid(l.saleLineId, 'saleLineId'), q: decimal(l.quantity, 'quantity', { positive: true }) }));
    if (new Set(req.map((r: any) => r.id)).size !== req.length) throw new BadRequestException('A sale line can appear only once per refund');

    const rows: any[] = [];
    for (const r of req) {
      await c.query('SELECT 1 FROM sale_lines WHERE id=$1 AND sale_id=$2 FOR UPDATE', [r.id, saleId]);     // serialise concurrent refunds of the same line
      const k = await one(c, `
        SELECT s.product_id, s.stocked, s.unit_cost::text AS unit_cost, (s.quantity - COALESCE(pr.q,0))::text AS remaining,
               ($3::numeric > s.quantity - COALESCE(pr.q,0)) AS over,
               CASE WHEN $3::numeric = s.quantity - COALESCE(pr.q,0) THEN s.line_net - COALESCE(pr.net,0) ELSE round(s.line_net*$3::numeric/s.quantity,2) END::text AS net,
               CASE WHEN $3::numeric = s.quantity - COALESCE(pr.q,0) THEN s.tax_amount - COALESCE(pr.tax,0) ELSE round(s.tax_amount*$3::numeric/s.quantity,2) END::text AS tax,
               CASE WHEN $3::numeric = s.quantity - COALESCE(pr.q,0) THEN s.cogs_amount - COALESCE(pr.cogs,0) ELSE round(s.cogs_amount*$3::numeric/s.quantity,2) END::text AS cogs,
               round($3::numeric*s.base_qty/s.quantity,6)::text AS bq
          FROM sale_lines s LEFT JOIN (SELECT sale_line_id, sum(quantity) q, sum(net) net, sum(tax) tax, sum(cogs) cogs FROM sale_return_lines GROUP BY sale_line_id) pr ON pr.sale_line_id=s.id
         WHERE s.id=$1 AND s.sale_id=$2`, [r.id, saleId, r.q]);
      if (!k) throw new BadRequestException('Sale line does not belong to this sale');
      if (k.over) throw new ConflictException(`Cannot refund ${r.q}: only ${k.remaining} remains refundable on this line`);
      rows.push({ ...r, ...k });
    }
    const t = await one(c, `SELECT (SELECT sum(x::numeric) FROM unnest($1::text[]) x)::text AS net, (SELECT sum(x::numeric) FROM unnest($2::text[]) x)::text AS tax,
                                   (SELECT sum(x::numeric) FROM unnest($3::text[]) x)::text AS cogs`, [rows.map(r => r.net), rows.map(r => r.tax), rows.map(r => r.cogs)]);
    const gross = (await one(c, 'SELECT ($1::numeric + $2::numeric)::text AS g', [t.net, t.tax])).g as string;
    let id = '', no = '';
    try {
      no = (await one(c, `SELECT app.next_doc_no('ret','R-') AS n`)).n;
      id = (await one(c, `INSERT INTO sale_returns (company_id,return_no,sale_id,refund_method,net_total,tax_total,gross_total,cogs_total,reason,shift_id,idempotency_key,created_by)
                          VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [no, saleId, method, t.net, t.tax, gross, t.cogs, i.reason ?? null, i.shiftId ?? null, idem, userId ?? null])).id;
      for (const [idx, r] of rows.entries())
        await c.query(`INSERT INTO sale_return_lines (company_id,return_id,line_no,sale_line_id,quantity,net,tax,gross,cogs)
                       VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$5::numeric+$6::numeric,$7)`, [id, idx + 1, r.id, r.q, r.net, r.tax, r.cogs]);
    } catch (e) { mapPgError(e); }
    for (const [idx, r] of [...rows.entries()].sort((a, b) => a[1].product_id.localeCompare(b[1].product_id))) {
      if (!r.stocked) continue;
      const base = (await one(c, 'SELECT base_unit_id FROM products WHERE id=$1', [r.product_id])).base_unit_id;
      await this.inv.postMovement(c, { productId: r.product_id, warehouseId: sale.warehouse_id, unitId: base, quantity: r.bq, unitCost: r.unit_cost, type: 'sale_return',
        refType: 'sale_return', refId: id, idempotencyKey: `ret:${id}:${idx}`, userId });
    }
    const lines: { accountId: string; debit?: string; credit?: string }[] = [];
    if (nonZero(t.net)) lines.push({ accountId: await this.account(c, 'sales'), debit: t.net });
    if (nonZero(t.tax)) lines.push({ accountId: await this.account(c, 'vat_output'), debit: t.tax });
    lines.push({ accountId: await this.account(c, method === 'credit' ? 'accounts_receivable' : method), credit: gross });
    if (nonZero(t.cogs)) lines.push({ accountId: await this.account(c, 'inventory'), debit: t.cogs }, { accountId: await this.account(c, 'cogs'), credit: t.cogs });
    await this.acc.createAndPost(c, { entryDate: today(), sourceType: 'sale_return', sourceId: id, idempotencyKey: `ret-je:${id}`, userId, memo: `Refund ${no}`, lines });
    await this.audit.log(c, userId, 'sale.refund', 'sale_returns', id, undefined, { no, saleId, gross, method });
    return { id, returnNo: no, net: t.net as string, tax: t.tax as string, gross, duplicate: false };
  }

  // ---------- customer receipts (settle credit sales) ----------
  async receipt(c: PoolClient, userId: string | undefined, i: any): Promise<any> {
    const customerId = uuid(i?.customerId, 'customerId'), idem = this.key(i?.idempotencyKey);
    const dup = await one(c, 'SELECT id, receipt_no FROM customer_receipts WHERE idempotency_key=$1', [idem]);
    if (dup) return { id: dup.id as string, receiptNo: dup.receipt_no as string, duplicate: true };
    if (!['cash', 'bank'].includes(i.method)) throw new BadRequestException("method must be 'cash' or 'bank'");
    const amount = decimal(i.amount, 'amount', { positive: true, places: 2 });
    await one(c, 'SELECT 1 FROM customers WHERE id=$1 FOR UPDATE', [customerId]);
    const out = await this.customerOutstanding(c, customerId);
    if ((await one(c, 'SELECT $1::numeric > $2::numeric AS over', [amount, out])).over) throw new ConflictException(`Receipt ${amount} exceeds the outstanding balance of ${out}`);
    let id = '', no = '';
    try {
      no = (await one(c, `SELECT app.next_doc_no('rcpt','RC-') AS n`)).n;
      id = (await one(c, `INSERT INTO customer_receipts (company_id,receipt_no,customer_id,receipt_date,method,amount,reference,idempotency_key,created_by)
                          VALUES (app.current_company(),$1,$2,COALESCE($3::date,current_date),$4,$5,$6,$7,$8) RETURNING id`, [no, customerId, i.date ?? null, i.method, amount, i.reference ?? null, idem, userId ?? null])).id;
    } catch (e) { mapPgError(e); }
    await this.acc.createAndPost(c, { entryDate: i.date ?? today(), sourceType: 'customer_receipt', sourceId: id, idempotencyKey: `rcpt-je:${id}`, userId, memo: `Receipt ${no}`,
      lines: [{ accountId: await this.account(c, i.method), debit: amount }, { accountId: await this.account(c, 'accounts_receivable'), credit: amount }] });
    await this.audit.log(c, userId, 'receipt.create', 'customer_receipts', id, undefined, { no, customerId, amount });
    return { id, receiptNo: no, duplicate: false };
  }

  // ---------- reporting ----------
  /** Revenue and COGS net of returns; margin computed from COST, not from price lists. */
  async salesByProduct(c: PoolClient, from?: string, to?: string) {
    return (await c.query(`
      WITH sold AS (SELECT l.product_id, sum(l.base_qty) qty, sum(l.line_net) net, sum(l.cogs_amount) cogs FROM sale_lines l JOIN sales s ON s.id=l.sale_id
                     WHERE ($1::date IS NULL OR s.created_at::date >= $1::date) AND ($2::date IS NULL OR s.created_at::date <= $2::date) GROUP BY l.product_id),
           ret AS (SELECT l.product_id, sum(r.net) net, sum(r.cogs) cogs FROM sale_return_lines r JOIN sale_lines l ON l.id=r.sale_line_id JOIN sale_returns h ON h.id=r.return_id
                    WHERE ($1::date IS NULL OR h.created_at::date >= $1::date) AND ($2::date IS NULL OR h.created_at::date <= $2::date) GROUP BY l.product_id)
      SELECT p.code, p.name, sold.qty::text AS qty_sold, (sold.net - COALESCE(ret.net,0))::text AS revenue, (sold.cogs - COALESCE(ret.cogs,0))::text AS cogs,
             ((sold.net - COALESCE(ret.net,0)) - (sold.cogs - COALESCE(ret.cogs,0)))::text AS gross_profit,
             CASE WHEN sold.net - COALESCE(ret.net,0) = 0 THEN NULL
                  ELSE round(((sold.net - COALESCE(ret.net,0)) - (sold.cogs - COALESCE(ret.cogs,0))) / (sold.net - COALESCE(ret.net,0)) * 100, 2)::text END AS margin_pct
        FROM sold JOIN products p ON p.id=sold.product_id LEFT JOIN ret ON ret.product_id=sold.product_id ORDER BY p.code`, [from ?? null, to ?? null])).rows;
  }
}
