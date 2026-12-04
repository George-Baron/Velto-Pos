import { BadRequestException, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { AuditService } from '../common/audit.service';
import { decimal } from '../common/validate';

@Injectable()
export class SettingsService {
  constructor(private audit: AuditService) {}
  /** Whitelisted company settings that drive procurement rules. */
  async update(c: PoolClient, userId: string | undefined, b: any) {
    const patch: Record<string, unknown> = {};
    if (b?.allow_self_approval !== undefined) {
      if (typeof b.allow_self_approval !== 'boolean') throw new BadRequestException('allow_self_approval must be true or false');
      patch.allow_self_approval = b.allow_self_approval;
    }
    if (b?.restaurant_deduct_on !== undefined) {
      if (!['accepted', 'served'].includes(b.restaurant_deduct_on)) throw new BadRequestException("restaurant_deduct_on must be 'accepted' or 'served'");
      patch.restaurant_deduct_on = b.restaurant_deduct_on;
    }
    if (b?.prices_include_tax !== undefined) {
      if (typeof b.prices_include_tax !== 'boolean') throw new BadRequestException('prices_include_tax must be true or false');
      patch.prices_include_tax = b.prices_include_tax;
    }
    for (const k of ['receipt_tolerance_pct', 'invoice_price_tolerance_pct', 'invoice_qty_tolerance_pct', 'sales_tax_pct', 'service_charge_pct'])
      if (b?.[k] !== undefined) {
        const v = decimal(b[k], k, { places: 4 });
        if (Number(v) > 100) throw new BadRequestException(`${k} cannot exceed 100`);
        patch[k] = Number(v);
      }
    if (!Object.keys(patch).length) throw new BadRequestException('No valid settings supplied');
    const r = await c.query(`UPDATE companies SET settings = settings || $1::jsonb WHERE id=app.current_company() RETURNING settings`, [JSON.stringify(patch)]);
    await this.audit.log(c, userId, 'settings.update', 'companies', 'self', undefined, patch);
    return r.rows[0].settings;
  }
}
