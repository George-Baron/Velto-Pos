import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
@Injectable()
export class AuditService {
  async log(c: PoolClient, userId: string | undefined, action: string, entity: string, entityId: string, before: unknown, after: unknown) {
    await c.query(
      `INSERT INTO audit_log (company_id,user_id,action,entity,entity_id,before,after)
       VALUES (app.current_company(),$1,$2,$3,$4,$5::jsonb,$6::jsonb)`,
      [userId ?? null, action, entity, entityId,
       before === undefined ? null : JSON.stringify(before), after === undefined ? null : JSON.stringify(after)]);
  }
}
