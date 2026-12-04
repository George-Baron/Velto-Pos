import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import * as jwt from 'jsonwebtoken';
import { DbService } from '../db/db.service';

export const RequirePermission = (p: string) => SetMetadata('perm', p);
export const hasPermission = (granted: string[], needed: string) =>
  granted.includes('*') || granted.includes(needed) || granted.includes(needed.split('.')[0] + '.*');

/** Highest approval limit across roles that grant `needed`. null = unlimited (or no limit configured). */
export function approvalLimitFor(grants: { permission: string; limit: string | null }[], needed: string): string | null {
  const g = grants.filter(x => hasPermission([x.permission], needed));
  if (!g.length || g.some(x => x.limit === null)) return null;
  return g.map(x => x.limit as string).reduce((a, b) => (Number(b) > Number(a) ? b : a));
}

/** While a password change is pending, only these paths work. */
const PASSWORD_CHANGE_PATHS = ['/me', '/account/change-password'];

/**
 * Verifies the JWT, then re-checks the user in the database on EVERY request:
 * suspended users stop immediately; tokens issued before a password change/reset stop working; a user who must
 * change their password can do nothing else; permissions come from the database, not from the token.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private db: DbService, private reflector: Reflector) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const h: string = req.headers['authorization'] ?? '';
    if (!h.startsWith('Bearer ')) throw new UnauthorizedException();
    let p: any;
    try { p = jwt.verify(h.slice(7), process.env.JWT_SECRET!); } catch { throw new UnauthorizedException(); }
    const rows = await this.db.withTenant({ companyId: p.cid, userId: p.sub }, async c =>
      (await c.query(
        `SELECT rp.permission, rp.approval_limit::text AS lim, u.must_change_password AS mcp, u.password_changed_at AS pca
           FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN role_permissions rp ON rp.role_id=ur.role_id
          WHERE u.id=$1 AND u.status='active'`, [p.sub])).rows);
    if (!rows.length) throw new UnauthorizedException();
    const changedAt = Math.floor(new Date(rows[0].pca).getTime() / 1000);
    if (typeof p.iat !== 'number' || p.iat < changedAt) throw new UnauthorizedException();
    const path = String(req.path ?? req.url ?? '').split('?')[0];
    if (rows[0].mcp && !PASSWORD_CHANGE_PATHS.includes(path)) throw new ForbiddenException('You must change your password before continuing');
    const grants = rows.map((x: any) => ({ permission: x.permission as string, limit: (x.lim ?? null) as string | null }));
    const perms = grants.map((g: any) => g.permission);
    const needed = this.reflector.get<string>('perm', ctx.getHandler());
    if (needed && !hasPermission(perms, needed)) throw new ForbiddenException(`Missing permission ${needed}`);
    req.user = { userId: p.sub, companyId: p.cid, perms, grants };
    return true;
  }
}
