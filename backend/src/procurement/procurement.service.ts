import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { AccountingService } from '../accounting/accounting.service';
import { AuditService } from '../common/audit.service';
import { mapPgError } from '../common/pgerrors';
import { decimal, uuid } from '../common/validate';
import { InventoryService } from '../inventory/inventory.service';

const one = async (c: PoolClient, sql: string, p: any[] = []) => (await c.query(sql, p)).rows[0];
/** Signed amount string -> ledger side. Amounts stay strings (NUMERIC in the DB), never floats. */
const side = (amt: string) => (amt.startsWith('-') ? { credit: amt.slice(1) } : { debit: amt });
const nonZero = (s: string) => parseFloat(s) !== 0;

@Injectable()
export class ProcurementService {
  constructor(private inv: InventoryService, private acc: AccountingService, private audit: AuditService) {}

  // ---------- helpers ----------
  private async settings(c: PoolClient) {
    const s = (await one(c, 'SELECT settings FROM companies WHERE id=app.current_company()'))?.settings ?? {};
    return { allowSelfApproval: s.allow_self_approval === true, receiptTol: String(s.receipt_tolerance_pct ?? 0),
      priceTol: String(s.invoice_price_tolerance_pct ?? 0), qtyTol: String(s.invoice_qty_tolerance_pct ?? 0) };
  }
  private sod(createdBy: string | null, userId: string | undefined, allowSelf: boolean) {
    if (!allowSelf && createdBy && createdBy === userId)
      throw new ForbiddenException('Segregation of duties: you cannot approve a document you created (see company setting allow_self_approval)');
  }
  private async withinLimit(c: PoolClient, amount: string, limit: string | null | undefined) {
    if (limit === null || limit === undefined) return;
    if (!(await one(c, 'SELECT $1::numeric <= $2::numeric AS ok', [amount, limit])).ok)
      throw new ForbiddenException(`Amount ${amount} exceeds your approval limit of ${limit}`);
  }
  private async account(c: PoolClient, key: string): Promise<string> {
    const r = await c.query('SELECT account_id FROM account_mappings WHERE key=$1', [key]);
    if (!r.rowCount) throw new ConflictException(`Ledger account mapping '${key}' is not configured (run the default chart setup)`);
    return r.rows[0].account_id as string;
  }
  private arr(v: any, max = 200): any[] {
    if (!Array.isArray(v) || v.length < 1 || v.length > max) throw new BadRequestException(`1 to ${max} lines are required`);
    return v;
  }
  private key(v: any): string {
    if (typeof v !== 'string' || !v || v.length > 100) throw new BadRequestException('idempotencyKey is required (max 100 chars)');
    return v;
  }
  private async lock(c: PoolClient, table: string, id: string, cols = 'status, created_by') {
    const r = await one(c, `SELECT ${cols} FROM ${table} WHERE id=$1 FOR UPDATE`, [uuid(id, 'id')]);
    if (!r) throw new NotFoundException();
    return r;
  }

  // ---------- requisitions ----------
  async createRequisition(c: PoolClient, userId: string | undefined, i: any) {
    const lines = this.arr(i?.lines).map((l: any) => ({ productId: uuid(l.productId, 'productId'), unitId: uuid(l.unitId, 'unitId'),
      qty: decimal(l.quantity, 'quantity', { positive: true }), cost: l.estimatedUnitCost === undefined ? null : decimal(l.estimatedUnitCost, 'estimatedUnitCost', { places: 4 }) }));
    let id = '', no = '';
    try {
      no = (await one(c, `SELECT app.next_doc_no('pr','PR-') AS n`)).n;
      id = (await one(c, `INSERT INTO purchase_requisitions (company_id,pr_no,department,needed_by,memo,created_by)
                          VALUES (app.current_company(),$1,$2,$3,$4,$5) RETURNING id`, [no, i.department ?? null, i.neededBy ?? null, i.memo ?? null, userId ?? null])).id;
      for (const [idx, l] of lines.entries()) {
        await this.inv.resolveBase(c, l.productId, l.unitId, l.qty);   // validates product + unit conversion
        await c.query(`INSERT INTO purchase_requisition_lines (company_id,requisition_id,line_no,product_id,unit_id,quantity,estimated_unit_cost)
                       VALUES (app.current_company(),$1,$2,$3,$4,$5,$6)`, [id, idx + 1, l.productId, l.unitId, l.qty, l.cost]);
      }
    } catch (e) { mapPgError(e); }
    await this.audit.log(c, userId, 'requisition.create', 'purchase_requisitions', id, undefined, { no, lines: lines.length });
    return { id, prNo: no };
  }

  async submitRequisition(c: PoolClient, userId: string | undefined, id: string) {
    const r = await this.lock(c, 'purchase_requisitions', id);
    if (r.status !== 'draft') throw new ConflictException(`Requisition is ${r.status}, not draft`);
    await c.query(`UPDATE purchase_requisitions SET status='submitted' WHERE id=$1`, [id]);
    await this.audit.log(c, userId, 'requisition.submit', 'purchase_requisitions', id, { status: 'draft' }, { status: 'submitted' });
    return { id, status: 'submitted' };
  }

  async decideRequisition(c: PoolClient, userId: string | undefined, id: string, b: { approve: boolean; note?: string }) {
    const r = await this.lock(c, 'purchase_requisitions', id);
    if (r.status !== 'submitted') throw new ConflictException(`Requisition is ${r.status}; only submitted requisitions can be decided`);
    this.sod(r.created_by, userId, (await this.settings(c)).allowSelfApproval);
    if (!b?.approve && !b?.note) throw new BadRequestException('A rejection reason (note) is required');
    const status = b.approve ? 'approved' : 'rejected';
    await c.query(`UPDATE purchase_requisitions SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1`, [id, status, userId ?? null, b.note ?? null]);
    await this.audit.log(c, userId, `requisition.${status}`, 'purchase_requisitions', id, { status: 'submitted' }, { status, note: b.note });
    return { id, status };
  }

  // ---------- purchase orders ----------
  async createPO(c: PoolClient, userId: string | undefined, i: any) {
    const supplierId = uuid(i?.supplierId, 'supplierId'), warehouseId = uuid(i?.warehouseId, 'warehouseId');
    const lines = this.arr(i?.lines).map((l: any) => ({ productId: uuid(l.productId, 'productId'), unitId: uuid(l.unitId, 'unitId'),
      qty: decimal(l.quantity, 'quantity', { positive: true }), price: decimal(l.unitPrice, 'unitPrice', { places: 4 }),
      tax: l.taxRate === undefined ? '0' : decimal(l.taxRate, 'taxRate', { places: 4 }) }));
    const sup = await one(c, 'SELECT is_active FROM suppliers WHERE id=$1', [supplierId]);
    if (!sup) throw new BadRequestException('Unknown supplier');
    if (!sup.is_active) throw new ConflictException('Supplier is inactive');
    if (i.requisitionId) {
      const pr = await this.lock(c, 'purchase_requisitions', i.requisitionId);
      if (pr.status !== 'approved') throw new ConflictException('Requisition must be approved before it can be converted to a purchase order');
    }
    let id = '', no = '';
    try {
      no = (await one(c, `SELECT app.next_doc_no('po','PO-') AS n`)).n;
      id = (await one(c, `INSERT INTO purchase_orders (company_id,po_no,supplier_id,warehouse_id,requisition_id,expected_date,memo,created_by)
                          VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [no, supplierId, warehouseId, i.requisitionId ?? null, i.expectedDate ?? null, i.memo ?? null, userId ?? null])).id;
      for (const [idx, l] of lines.entries()) {
        await this.inv.resolveBase(c, l.productId, l.unitId, l.qty);
        await c.query(
          `INSERT INTO purchase_order_lines (company_id,po_id,line_no,product_id,unit_id,quantity,unit_price,tax_rate,line_total,tax_amount)
           VALUES (app.current_company(),$1,$2,$3,$4,$5::numeric,$6::numeric,$7::numeric,
                   round($5::numeric*$6::numeric,2), round(round($5::numeric*$6::numeric,2)*$7::numeric/100,2))`,
          [id, idx + 1, l.productId, l.unitId, l.qty, l.price, l.tax]);
      }
      await c.query(`UPDATE purchase_orders po SET subtotal=s.sub, tax_total=s.tax, total=s.sub+s.tax
                       FROM (SELECT COALESCE(sum(line_total),0) sub, COALESCE(sum(tax_amount),0) tax FROM purchase_order_lines WHERE po_id=$1) s
                      WHERE po.id=$1`, [id]);
      if (i.requisitionId) await c.query(`UPDATE purchase_requisitions SET status='converted' WHERE id=$1`, [i.requisitionId]);
    } catch (e) { mapPgError(e); }
    const t = await one(c, 'SELECT subtotal::text s, tax_total::text t, total::text g FROM purchase_orders WHERE id=$1', [id]);
    await this.audit.log(c, userId, 'po.create', 'purchase_orders', id, undefined, { no, total: t.g });
    return { id, poNo: no, subtotal: t.s, taxTotal: t.t, total: t.g };
  }

  async submitPO(c: PoolClient, userId: string | undefined, id: string) {
    const r = await this.lock(c, 'purchase_orders', id);
    if (r.status !== 'draft') throw new ConflictException(`Purchase order is ${r.status}, not draft`);
    await c.query(`UPDATE purchase_orders SET status='pending_approval' WHERE id=$1`, [id]);
    await this.audit.log(c, userId, 'po.submit', 'purchase_orders', id, { status: 'draft' }, { status: 'pending_approval' });
    return { id, status: 'pending_approval' };
  }

  /** limit = the approver's approval limit for this permission (null = unlimited). */
  async approvePO(c: PoolClient, userId: string | undefined, id: string, limit: string | null) {
    const r = await one(c, 'SELECT status, created_by, total::text AS total FROM purchase_orders WHERE id=$1 FOR UPDATE', [uuid(id, 'id')]);
    if (!r) throw new NotFoundException();
    if (r.status !== 'pending_approval') throw new ConflictException(`Purchase order is ${r.status}; it must be pending approval`);
    this.sod(r.created_by, userId, (await this.settings(c)).allowSelfApproval);
    await this.withinLimit(c, r.total, limit);
    await c.query(`UPDATE purchase_orders SET status='approved', approved_by=$2, approved_at=now() WHERE id=$1`, [id, userId ?? null]);
    await this.audit.log(c, userId, 'po.approve', 'purchase_orders', id, { status: 'pending_approval' }, { status: 'approved', total: r.total });
    return { id, status: 'approved' };
  }

  async getOrder(c: PoolClient, id: string) {
    const po = await one(c, `SELECT po.*, s.name AS supplier_name FROM purchase_orders po JOIN suppliers s ON s.id=po.supplier_id WHERE po.id=$1`, [uuid(id, 'id')]);
    if (!po) throw new NotFoundException();
    const lines = (await c.query('SELECT * FROM purchase_order_lines WHERE po_id=$1 ORDER BY line_no', [id])).rows;
    return { ...po, lines };
  }

  // ---------- goods receipt (stock + ledger, atomic) ----------
  async receiveGoods(c: PoolClient, userId: string | undefined, i: any): Promise<any> {
    const poId = uuid(i?.poId, 'poId'), idem = this.key(i?.idempotencyKey);
    const dup = await one(c, 'SELECT id, grn_no FROM goods_received_notes WHERE idempotency_key=$1', [idem]);
    if (dup) return { id: dup.id as string, grnNo: dup.grn_no as string, duplicate: true };
    const lines = this.arr(i?.lines).map((l: any) => ({ poLineId: uuid(l.poLineId, 'poLineId'),
      received: decimal(l.quantityReceived, 'quantityReceived', { positive: true }), rejected: decimal(l.quantityRejected ?? '0', 'quantityRejected') }));
    const po = await one(c, 'SELECT status, warehouse_id FROM purchase_orders WHERE id=$1 FOR UPDATE', [poId]);
    if (!po) throw new NotFoundException('Purchase order not found');
    if (!['approved', 'partially_received'].includes(po.status)) throw new ConflictException(`Purchase order is ${po.status}; it must be approved before goods can be received`);
    const st = await this.settings(c);
    const invAcc = await this.account(c, 'inventory'), grniAcc = await this.account(c, 'grni');

    let id = '', no = '';
    try {
      no = (await one(c, `SELECT app.next_doc_no('grn','GRN-') AS n`)).n;
      id = (await one(c, `INSERT INTO goods_received_notes (company_id,grn_no,po_id,warehouse_id,received_date,delivery_ref,idempotency_key,created_by)
                          VALUES (app.current_company(),$1,$2,$3,COALESCE($4::date,current_date),$5,$6,$7) RETURNING id`,
        [no, poId, po.warehouse_id, i.receivedDate ?? null, i.deliveryRef ?? null, idem, userId ?? null])).id;
    } catch (e) { mapPgError(e); }

    for (const [idx, l] of lines.entries()) {
      const pl = await one(c, `SELECT product_id, unit_id, quantity::text q, unit_price::text p, received_qty::text r
                                 FROM purchase_order_lines WHERE id=$1 AND po_id=$2 FOR UPDATE`, [l.poLineId, poId]);
      if (!pl) throw new BadRequestException('Line does not belong to this purchase order');
      const k = await one(c, `SELECT (($1::numeric-$2::numeric) < 0) AS neg,
                                     (($1::numeric-$2::numeric) > ($3::numeric*(1+$4::numeric/100)-$5::numeric)) AS over,
                                     ($1::numeric-$2::numeric)::text AS accepted, round(($1::numeric-$2::numeric)*$6::numeric,2)::text AS val`,
        [l.received, l.rejected, pl.q, st.receiptTol, pl.r, pl.p]);
      if (k.neg) throw new BadRequestException('Rejected quantity cannot exceed received quantity');
      if (k.over) throw new ConflictException(`Over-receipt on line ${idx + 1}: ordered ${pl.q}, already received ${pl.r}, tolerance ${st.receiptTol}%`);
      try {
        await c.query(`INSERT INTO grn_lines (company_id,grn_id,line_no,po_line_id,product_id,quantity_received,quantity_rejected,unit_price,line_value)
                       VALUES (app.current_company(),$1,$2,$3,$4,$5,$6,$7,$8)`, [id, idx + 1, l.poLineId, pl.product_id, l.received, l.rejected, pl.p, k.val]);
      } catch (e) { mapPgError(e); }
      if (nonZero(k.accepted)) {
        await this.inv.postMovement(c, { productId: pl.product_id, warehouseId: po.warehouse_id, unitId: pl.unit_id, quantity: k.accepted, unitCost: pl.p,
          type: 'receipt', refType: 'grn', refId: id, idempotencyKey: `grn:${id}:${idx}`, userId });
        await c.query('UPDATE purchase_order_lines SET received_qty = received_qty + $2::numeric WHERE id=$1', [l.poLineId, k.accepted]);
      }
    }
    const value = (await one(c, 'SELECT COALESCE(sum(line_value),0)::text v FROM grn_lines WHERE grn_id=$1', [id])).v as string;
    if (nonZero(value))
      await this.acc.createAndPost(c, { entryDate: new Date().toISOString().slice(0, 10), sourceType: 'grn', sourceId: id, idempotencyKey: `grn-je:${id}`, userId,
        memo: `Goods received ${no}`, lines: [{ accountId: invAcc, debit: value }, { accountId: grniAcc, credit: value }] });
    await c.query(`UPDATE purchase_orders SET status = CASE WHEN (SELECT bool_and(received_qty >= quantity) FROM purchase_order_lines WHERE po_id=$1)
                                                         THEN 'received' ELSE 'partially_received' END WHERE id=$1`, [poId]);
    await this.audit.log(c, userId, 'grn.create', 'goods_received_notes', id, undefined, { no, poId, value });
    return { id, grnNo: no, value, duplicate: false };
  }

  // ---------- supplier invoices: three-way match ----------
  async recordInvoice(c: PoolClient, userId: string | undefined, i: any): Promise<any> {
    const supplierId = uuid(i?.supplierId, 'supplierId'), poId = uuid(i?.poId, 'poId'), idem = this.key(i?.idempotencyKey);
    if (typeof i.invoiceNo !== 'string' || !i.invoiceNo.trim()) throw new BadRequestException('invoiceNo is required');
    if (!i.invoiceDate) throw new BadRequestException('invoiceDate is required');
    const again = await one(c, 'SELECT id, status FROM supplier_invoices WHERE idempotency_key=$1', [idem]);
    if (again) return { id: again.id as string, status: again.status as string, duplicate: true };
    if (await one(c, 'SELECT 1 FROM supplier_invoices WHERE supplier_id=$1 AND invoice_no=$2', [supplierId, i.invoiceNo]))
      throw new ConflictException(`Duplicate invoice: supplier invoice number ${i.invoiceNo} was already recorded`);
    const lines = this.arr(i.lines).map((l: any) => ({ poLineId: l.poLineId ? uuid(l.poLineId, 'poLineId') : null, description: l.description ?? null,
      qty: decimal(l.quantity, 'quantity', { positive: true }), price: decimal(l.unitPrice, 'unitPrice', { places: 4 }),
      tax: l.taxRate === undefined ? '0' : decimal(l.taxRate, 'taxRate', { places: 4 }) }));
    for (const l of lines) if (!l.poLineId && !l.description) throw new BadRequestException('A line without a purchase-order line needs a description');
    const ids = lines.filter(l => l.poLineId).map(l => l.poLineId as string);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('A purchase-order line can appear only once per invoice');

    const po = await one(c, 'SELECT status, supplier_id FROM purchase_orders WHERE id=$1', [poId]);
    if (!po || po.supplier_id !== supplierId) throw new BadRequestException('Purchase order not found for this supplier');
    if (!['approved', 'partially_received', 'received'].includes(po.status)) throw new ConflictException(`Purchase order is ${po.status}; it cannot be invoiced`);
    if (ids.length) {
      const own = await c.query('SELECT id FROM purchase_order_lines WHERE id = ANY($1::uuid[]) AND po_id=$2 FOR UPDATE', [ids, poId]);
      if (own.rowCount !== ids.length) throw new BadRequestException('Invoice line references a line of another purchase order');
    }
    const st = await this.settings(c);
    const terms = (await one(c, 'SELECT payment_terms_days FROM suppliers WHERE id=$1', [supplierId])).payment_terms_days as number;
    let id = '';
    try {
      id = (await one(c, `INSERT INTO supplier_invoices (company_id,supplier_id,po_id,invoice_no,invoice_date,due_date,idempotency_key,created_by)
                          VALUES (app.current_company(),$1,$2,$3,$4::date,COALESCE($5::date,$4::date+$6::int),$7,$8) RETURNING id`,
        [supplierId, poId, i.invoiceNo, i.invoiceDate, i.dueDate ?? null, terms, idem, userId ?? null])).id;
      for (const [idx, l] of lines.entries())
        await c.query(`INSERT INTO supplier_invoice_lines (company_id,invoice_id,line_no,po_line_id,description,quantity,unit_price,tax_rate,line_total,tax_amount)
                       VALUES (app.current_company(),$1,$2,$3,$4,$5::numeric,$6::numeric,$7::numeric,
                               round($5::numeric*$6::numeric,2), round(round($5::numeric*$6::numeric,2)*$7::numeric/100,2))`,
          [id, idx + 1, l.poLineId, l.description, l.qty, l.price, l.tax]);
      await c.query(`UPDATE supplier_invoices i SET subtotal=s.sub, tax_total=s.tax, total=s.sub+s.tax
                       FROM (SELECT COALESCE(sum(line_total),0) sub, COALESCE(sum(tax_amount),0) tax FROM supplier_invoice_lines WHERE invoice_id=$1) s WHERE i.id=$1`, [id]);
    } catch (e) { mapPgError(e); }

    const flags: any[] = [];
    const chk = await c.query(
      `SELECT l.line_no, l.po_line_id, l.quantity::text AS inv_qty, l.unit_price::text AS inv_price, pl.unit_price::text AS po_price,
              (pl.received_qty - pl.invoiced_qty)::text AS available,
              (l.quantity > (pl.received_qty - pl.invoiced_qty)*(1+$2::numeric/100)) AS qty_over,
              (abs(l.unit_price - pl.unit_price) > pl.unit_price*$3::numeric/100) AS price_off
         FROM supplier_invoice_lines l LEFT JOIN purchase_order_lines pl ON pl.id=l.po_line_id WHERE l.invoice_id=$1 ORDER BY l.line_no`, [id, st.qtyTol, st.priceTol]);
    for (const r of chk.rows) {
      if (!r.po_line_id) flags.push({ type: 'unauthorised_charge', line: r.line_no });
      else {
        if (r.qty_over) flags.push({ type: 'quantity_variance', line: r.line_no, invoiced: r.inv_qty, available: r.available });
        if (r.price_off) flags.push({ type: 'price_variance', line: r.line_no, invoicePrice: r.inv_price, poPrice: r.po_price });
      }
    }
    const hdr = await one(c, 'SELECT total::text AS total, invoice_date FROM supplier_invoices WHERE id=$1', [id]);
    const sim = await one(c, 'SELECT invoice_no FROM supplier_invoices WHERE supplier_id=$1 AND id<>$2 AND total=$3::numeric AND invoice_date=$4::date LIMIT 1',
      [supplierId, id, hdr.total, i.invoiceDate]);
    if (sim) flags.push({ type: 'possible_duplicate', sameAs: sim.invoice_no });

    const status = flags.length ? 'held' : 'approved';
    await c.query('UPDATE supplier_invoices SET status=$2, match_flags=$3::jsonb WHERE id=$1', [id, status, JSON.stringify(flags)]);
    if (status === 'approved') await this.postInvoiceJournal(c, userId, id);
    await this.audit.log(c, userId, 'invoice.record', 'supplier_invoices', id, undefined, { invoiceNo: i.invoiceNo, total: hdr.total, status, flags });
    return { id, status, total: hdr.total as string, flags, duplicate: false };
  }

  /** Dr GRNI (at PO price) / Dr or Cr PPV / Dr charges / Dr VAT input  ...  Cr Accounts Payable. */
  private async postInvoiceJournal(c: PoolClient, userId: string | undefined, invoiceId: string) {
    const t = await one(c, `
      SELECT COALESCE(sum(CASE WHEN l.po_line_id IS NOT NULL THEN round(l.quantity*pl.unit_price,2) END),0)::text AS grni,
             COALESCE(sum(CASE WHEN l.po_line_id IS NOT NULL THEN l.line_total - round(l.quantity*pl.unit_price,2) END),0)::text AS ppv,
             COALESCE(sum(CASE WHEN l.po_line_id IS NULL THEN l.line_total END),0)::text AS charges,
             COALESCE(sum(l.tax_amount),0)::text AS vat, COALESCE(sum(l.line_total + l.tax_amount),0)::text AS total
        FROM supplier_invoice_lines l LEFT JOIN purchase_order_lines pl ON pl.id=l.po_line_id WHERE l.invoice_id=$1`, [invoiceId]);
    const inv = await one(c, 'SELECT invoice_date::text d, total::text AS total FROM supplier_invoices WHERE id=$1', [invoiceId]);
    if ((await one(c, 'SELECT $1::numeric = $2::numeric AS same', [t.total, inv.total])).same !== true) throw new ConflictException('Invoice totals do not reconcile');
    const lines: { accountId: string; debit?: string; credit?: string }[] = [];
    for (const [key, amt] of [['grni', t.grni], ['ppv', t.ppv], ['purchase_charges', t.charges], ['vat_input', t.vat]] as [string, string][])
      if (nonZero(amt)) lines.push({ accountId: await this.account(c, key), ...side(amt) });
    lines.push({ accountId: await this.account(c, 'accounts_payable'), credit: t.total });
    await this.acc.createAndPost(c, { entryDate: inv.d, sourceType: 'supplier_invoice', sourceId: invoiceId, idempotencyKey: `inv-je:${invoiceId}`, userId, memo: 'Supplier invoice', lines });
    await c.query(`UPDATE purchase_order_lines pl SET invoiced_qty = pl.invoiced_qty + x.q
                     FROM (SELECT po_line_id, sum(quantity) q FROM supplier_invoice_lines WHERE invoice_id=$1 AND po_line_id IS NOT NULL GROUP BY po_line_id) x
                    WHERE pl.id = x.po_line_id`, [invoiceId]);
  }

  /** Release or reject an invoice that failed the match. Approving posts the variance to the PPV/charges accounts. */
  async decideInvoice(c: PoolClient, userId: string | undefined, id: string, b: { approve: boolean; note?: string }) {
    const r = await this.lock(c, 'supplier_invoices', id);
    if (r.status !== 'held') throw new ConflictException(`Invoice is ${r.status}; only held invoices can be decided`);
    this.sod(r.created_by, userId, (await this.settings(c)).allowSelfApproval);
    if (!b?.note) throw new BadRequestException('A note explaining the decision is required');
    if (b.approve) await this.postInvoiceJournal(c, userId, id);
    const status = b.approve ? 'approved' : 'rejected';
    await c.query('UPDATE supplier_invoices SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1', [id, status, userId ?? null, b.note]);
    await this.audit.log(c, userId, `invoice.${status}`, 'supplier_invoices', id, { status: 'held' }, { status, note: b.note });
    return { id, status };
  }

  // ---------- supplier payments ----------
  async recordPayment(c: PoolClient, userId: string | undefined, i: any, limit: string | null): Promise<any> {
    const supplierId = uuid(i?.supplierId, 'supplierId'), idem = this.key(i?.idempotencyKey);
    const dup = await one(c, 'SELECT id, pay_no FROM supplier_payments WHERE idempotency_key=$1', [idem]);
    if (dup) return { id: dup.id as string, payNo: dup.pay_no as string, duplicate: true };
    if (!['bank', 'cash'].includes(i.method)) throw new BadRequestException("method must be 'bank' or 'cash'");
    const amount = decimal(i.amount, 'amount', { positive: true, places: 2 });
    if (!i.paymentDate) throw new BadRequestException('paymentDate is required');
    const allocs = this.arr(i.allocations, 100).map((a: any) => ({ invoiceId: uuid(a.invoiceId, 'invoiceId'), amount: decimal(a.amount, 'allocation amount', { positive: true, places: 2 }) }));
    if (new Set(allocs.map(a => a.invoiceId)).size !== allocs.length) throw new BadRequestException('An invoice can appear only once per payment');
    if (!(await one(c, 'SELECT ($1::numeric = (SELECT sum(x::numeric) FROM unnest($2::text[]) x)) AS ok', [amount, allocs.map(a => a.amount)])).ok)
      throw new BadRequestException('Allocations must add up exactly to the payment amount');
    await this.withinLimit(c, amount, limit);
    const bankAcc = await this.account(c, i.method), apAcc = await this.account(c, 'accounts_payable');

    let id = '', no = '';
    try {
      no = (await one(c, `SELECT app.next_doc_no('pay','PAY-') AS n`)).n;
      id = (await one(c, `INSERT INTO supplier_payments (company_id,pay_no,supplier_id,payment_date,method,amount,reference,idempotency_key,created_by)
                          VALUES (app.current_company(),$1,$2,$3::date,$4,$5,$6,$7,$8) RETURNING id`,
        [no, supplierId, i.paymentDate, i.method, amount, i.reference ?? null, idem, userId ?? null])).id;
    } catch (e) { mapPgError(e); }
    for (const a of allocs.sort((x, y) => x.invoiceId.localeCompare(y.invoiceId))) {     // fixed lock order
      const inv = await one(c, `SELECT status, supplier_id, (total-paid_amount)::text AS due FROM supplier_invoices WHERE id=$1 FOR UPDATE`, [a.invoiceId]);
      if (!inv || inv.supplier_id !== supplierId) throw new BadRequestException('Invoice not found for this supplier');
      if (!['approved', 'partially_paid'].includes(inv.status)) throw new ConflictException(`Invoice is ${inv.status}; it cannot be paid`);
      if ((await one(c, 'SELECT $1::numeric > $2::numeric AS over', [a.amount, inv.due])).over) throw new ConflictException(`Overpayment: ${a.amount} exceeds the outstanding ${inv.due}`);
      try {
        await c.query('INSERT INTO supplier_payment_allocations (company_id,payment_id,invoice_id,amount) VALUES (app.current_company(),$1,$2,$3)', [id, a.invoiceId, a.amount]);
      } catch (e) { mapPgError(e); }
      await c.query(`UPDATE supplier_invoices SET paid_amount = paid_amount + $2::numeric,
                       status = CASE WHEN paid_amount + $2::numeric = total THEN 'paid' ELSE 'partially_paid' END WHERE id=$1`, [a.invoiceId, a.amount]);
    }
    await this.acc.createAndPost(c, { entryDate: i.paymentDate, sourceType: 'supplier_payment', sourceId: id, idempotencyKey: `pay-je:${id}`, userId,
      memo: `Supplier payment ${no}`, lines: [{ accountId: apAcc, debit: amount }, { accountId: bankAcc, credit: amount }] });
    await this.audit.log(c, userId, 'payment.create', 'supplier_payments', id, undefined, { no, supplierId, amount, method: i.method });
    return { id, payNo: no, duplicate: false };
  }

  // ---------- reports ----------
  async apBalances(c: PoolClient) {
    const rows = await c.query(`
      SELECT s.id AS supplier_id, s.code, s.name, sum(i.total-i.paid_amount)::text AS balance,
             COALESCE(sum(i.total-i.paid_amount) FILTER (WHERE i.due_date >= current_date),0)::text AS not_due,
             COALESCE(sum(i.total-i.paid_amount) FILTER (WHERE current_date - i.due_date BETWEEN 1 AND 30),0)::text AS d1_30,
             COALESCE(sum(i.total-i.paid_amount) FILTER (WHERE current_date - i.due_date BETWEEN 31 AND 60),0)::text AS d31_60,
             COALESCE(sum(i.total-i.paid_amount) FILTER (WHERE current_date - i.due_date BETWEEN 61 AND 90),0)::text AS d61_90,
             COALESCE(sum(i.total-i.paid_amount) FILTER (WHERE current_date - i.due_date > 90),0)::text AS d90_plus
        FROM suppliers s JOIN supplier_invoices i ON i.supplier_id=s.id AND i.status IN ('approved','partially_paid')
       GROUP BY s.id ORDER BY s.code`);
    const total = await one(c, `SELECT COALESCE(sum(total-paid_amount),0)::text AS t FROM supplier_invoices WHERE status IN ('approved','partially_paid')`);
    return { rows: rows.rows, total: total.t as string };
  }

  async openOrders(c: PoolClient) {
    return (await c.query(`
      SELECT po.id, po.po_no, s.name AS supplier, po.status, po.total::text AS total, sum(pl.quantity - pl.received_qty)::text AS outstanding_qty
        FROM purchase_orders po JOIN suppliers s ON s.id=po.supplier_id JOIN purchase_order_lines pl ON pl.po_id=po.id
       WHERE po.status IN ('approved','partially_received') GROUP BY po.id, s.id ORDER BY po.po_no`)).rows;
  }
}
