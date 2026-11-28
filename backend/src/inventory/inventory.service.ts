import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';

export interface MovementInput {
  productId: string; warehouseId: string; unitId: string;
  quantity: string;   // decimal STRING, signed, expressed in unitId (never a JS float)
  unitCost: string;   // cost per unitId
  type: string; refType: string; refId: string; idempotencyKey: string; userId?: string;
}

@Injectable()
export class InventoryService {
  /** Convert a quantity in any defined unit to the product's BASE unit using NUMERIC math. */
  async resolveBase(c: PoolClient, productId: string, unitId: string, quantity: string) {
    const p = await c.query('SELECT base_unit_id, track_stock FROM products WHERE id=$1', [productId]);
    if (!p.rowCount) throw new BadRequestException('Unknown product');
    if (!p.rows[0].track_stock) throw new BadRequestException('Product is not stock-tracked');
    const baseUnitId = p.rows[0].base_unit_id as string;
    let factor = '1';
    if (baseUnitId !== unitId) {
      const f = await c.query('SELECT factor::text FROM product_units WHERE product_id=$1 AND unit_id=$2', [productId, unitId]);
      if (!f.rowCount) throw new BadRequestException('No conversion defined for this unit');
      factor = f.rows[0].factor;
    }
    const q = await c.query('SELECT ($1::numeric*$2::numeric)::text AS q', [quantity, factor]);
    return { baseUnitId, quantity: q.rows[0].q as string };
  }

  /** Call inside DbService.withTenant so it shares the caller's transaction. */
  async postMovement(c: PoolClient, m: MovementInput) {
    const dup = await c.query('SELECT id FROM stock_movements WHERE idempotency_key=$1', [m.idempotencyKey]);
    if (dup.rowCount) return { id: dup.rows[0].id as string, duplicate: true };

    const p = await c.query('SELECT base_unit_id, track_stock FROM products WHERE id=$1', [m.productId]);
    if (!p.rowCount) throw new BadRequestException('Unknown product');
    if (!p.rows[0].track_stock) throw new BadRequestException('Product is not stock-tracked');

    const f = p.rows[0].base_unit_id === m.unitId
      ? { rows: [{ factor: '1' }] }
      : await c.query('SELECT factor FROM product_units WHERE product_id=$1 AND unit_id=$2', [m.productId, m.unitId]);
    if (!f.rows.length) throw new BadRequestException('No conversion defined for this unit');
    try {
      // NUMERIC math in SQL: carton x 24 -> pieces, cost per carton / 24 -> cost per piece
      const r = await c.query(
        `INSERT INTO stock_movements (company_id,product_id,warehouse_id,movement_type,quantity,unit_cost,ref_type,ref_id,idempotency_key,created_by)
         VALUES (app.current_company(),$1,$2,$3,($4::numeric*$5::numeric),($6::numeric/$5::numeric),$7,$8,$9,$10) RETURNING id`,
        [m.productId, m.warehouseId, m.type, m.quantity, f.rows[0].factor, m.unitCost, m.refType, m.refId, m.idempotencyKey, m.userId ?? null]);
      return { id: r.rows[0].id as string, duplicate: false };
    } catch (e: any) {
      if (e.code === '23514') throw new ConflictException(e.message);
      if (e.code === '23505') throw new ConflictException('Duplicate request');
      throw e;
    }
  }
}
