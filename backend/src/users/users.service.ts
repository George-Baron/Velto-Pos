import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import * as argon2 from 'argon2';
import { randomBytes } from 'crypto';
import { PoolClient } from 'pg';
import { AuditService } from '../common/audit.service';
import { mapPgError } from '../common/pgerrors';
import { uuid } from '../common/validate';
import { base32Encode, decryptSecret, encryptSecret, newSecret, verifyTotp } from './totp';

const one = async (c: PoolClient, sql: string, p: any[] = []) => (await c.query(sql, p)).rows[0];
const ADMIN = 'Company Administrator';

@Injectable()
export class UsersService {
  constructor(private audit: AuditService) {}

  private pw(v: any): string {
    if (typeof v !== 'string' || v.length < 10 || v.length > 200) throw new BadRequestException('Password must be 10 to 200 characters');
    return v;
  }
  private temp = () => randomBytes(9).toString('base64url');            // 12 characters, shown once
  private async roleIds(c: PoolClient, names: any): Promise<{ id: string; name: string }[]> {
    if (!Array.isArray(names) || names.length < 1 || names.length > 10 || names.some(n => typeof n !== 'string')) throw new BadRequestException('1 to 10 role names are required');
    const r = await c.query('SELECT id, name FROM roles WHERE name = ANY($1::text[])', [names]);
    if (r.rowCount !== new Set(names).size) throw new BadRequestException('Unknown role');
    return r.rows;
  }
  private async activeAdmins(c: PoolClient): Promise<number> {
    return (await one(c, `SELECT count(DISTINCT u.id)::int AS n FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id WHERE u.status='active' AND r.name=$1`, [ADMIN])).n;
  }
  private async isAdmin(c: PoolClient, userId: string): Promise<boolean> {
    return !!(await one(c, `SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=$1 AND r.name=$2`, [userId, ADMIN]));
  }
  private async target(c: PoolClient, id: string) {
    const u = await one(c, 'SELECT id, status FROM users WHERE id=$1 FOR UPDATE', [uuid(id, 'userId')]);
    if (!u) throw new NotFoundException('User not found');
    return u;
  }

  async list(c: PoolClient) {
    return (await c.query(`SELECT u.id, u.full_name, u.email, u.status, u.last_login_at, u.mfa_enabled, u.must_change_password, (u.locked_until > now()) AS locked,
        COALESCE((SELECT array_agg(r.name ORDER BY r.name) FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=u.id), '{}') AS roles
        FROM users u ORDER BY u.full_name`)).rows;
  }
  async roles(c: PoolClient) {
    return (await c.query('SELECT r.name, (SELECT count(*)::int FROM role_permissions rp WHERE rp.role_id=r.id) AS permissions FROM roles r ORDER BY r.name')).rows;
  }

  async create(c: PoolClient, actorId: string | undefined, actorIsAdmin: boolean, i: any) {
    const email = typeof i?.email === 'string' ? i.email.trim().toLowerCase() : '';
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) throw new BadRequestException('A valid email is required');
    if (typeof i.fullName !== 'string' || !i.fullName.trim()) throw new BadRequestException('fullName is required');
    const roles = await this.roleIds(c, i.roles);
    if (roles.some(r => r.name === ADMIN) && !actorIsAdmin) throw new ForbiddenException('Only an administrator can create another administrator');
    const generated = i.password === undefined; const password = generated ? this.temp() : this.pw(i.password);
    let id = '';
    try {
      id = (await one(c, `INSERT INTO users (company_id,email,full_name,password_hash,must_change_password) VALUES (app.current_company(),$1,$2,$3,true) RETURNING id`,
        [email, i.fullName.trim(), await argon2.hash(password, { type: argon2.argon2id })])).id;
      for (const r of roles) await c.query('INSERT INTO user_roles (company_id,user_id,role_id) VALUES (app.current_company(),$1,$2)', [id, r.id]);
    } catch (e) { mapPgError(e); }
    await this.audit.log(c, actorId, 'user.create', 'users', id, undefined, { email, roles: roles.map(r => r.name) });
    return { id, email, ...(generated ? { temporaryPassword: password } : {}) };
  }

  async setRoles(c: PoolClient, actorId: string | undefined, actorIsAdmin: boolean, userId: string, names: any) {
    const u = await this.target(c, userId); const roles = await this.roleIds(c, names);
    const wasAdmin = await this.isAdmin(c, userId), willBeAdmin = roles.some(r => r.name === ADMIN);
    if ((wasAdmin || willBeAdmin) && !actorIsAdmin) throw new ForbiddenException('Only an administrator can change administrator roles');
    if (wasAdmin && !willBeAdmin && u.status === 'active' && (await this.activeAdmins(c)) <= 1) throw new ConflictException('You cannot remove the last administrator');
    await c.query('DELETE FROM user_roles WHERE user_id=$1', [userId]);
    for (const r of roles) await c.query('INSERT INTO user_roles (company_id,user_id,role_id) VALUES (app.current_company(),$1,$2)', [userId, r.id]);
    await this.audit.log(c, actorId, 'user.roles', 'users', userId, undefined, { roles: roles.map(r => r.name) });
    return { id: userId, roles: roles.map(r => r.name) };
  }

  async setStatus(c: PoolClient, actorId: string | undefined, userId: string, status: any) {
    if (!['active', 'suspended'].includes(status)) throw new BadRequestException("status must be 'active' or 'suspended'");
    if (userId === actorId) throw new ForbiddenException('You cannot change your own status');
    const u = await this.target(c, userId);
    if (status === 'suspended' && u.status === 'active' && (await this.isAdmin(c, userId)) && (await this.activeAdmins(c)) <= 1) throw new ConflictException('You cannot suspend the last administrator');
    await c.query(`UPDATE users SET status=$2, failed_logins=0, locked_until=NULL WHERE id=$1`, [userId, status]);
    await this.audit.log(c, actorId, `user.${status}`, 'users', userId, { status: u.status }, { status });
    return { id: userId, status };
  }

  /** Admin sets a new password: the user must change it at next sign-in, any lockout is cleared, and all their old sessions stop working. */
  async resetPassword(c: PoolClient, actorId: string | undefined, actorIsAdmin: boolean, userId: string, newPassword?: any) {
    await this.target(c, userId);
    if ((await this.isAdmin(c, userId)) && !actorIsAdmin) throw new ForbiddenException('Only an administrator can reset an administrator');
    const generated = newPassword === undefined; const password = generated ? this.temp() : this.pw(newPassword);
    await c.query(`UPDATE users SET password_hash=$2, must_change_password=true, password_changed_at=now(), failed_logins=0, locked_until=NULL WHERE id=$1`, [userId, await argon2.hash(password, { type: argon2.argon2id })]);
    await this.audit.log(c, actorId, 'user.password_reset', 'users', userId, undefined, undefined);
    return { id: userId, ...(generated ? { temporaryPassword: password } : {}) };
  }

  async changePassword(c: PoolClient, userId: string, current: any, next: any) {
    const u = await one(c, 'SELECT password_hash FROM users WHERE id=$1 FOR UPDATE', [userId]);
    if (!u || typeof current !== 'string' || !(await argon2.verify(u.password_hash, current))) throw new UnauthorizedException('Your current password is incorrect');
    this.pw(next); if (next === current) throw new BadRequestException('The new password must be different');
    await c.query(`UPDATE users SET password_hash=$2, must_change_password=false, password_changed_at=now() WHERE id=$1`, [userId, await argon2.hash(next, { type: argon2.argon2id })]);
    await this.audit.log(c, userId, 'user.password_change', 'users', userId, undefined, undefined);
    return { ok: true, signInAgain: true };
  }

  // ---- two-factor sign-in (authenticator app) ----
  async mfaSetup(c: PoolClient, userId: string) {
    const u = await one(c, 'SELECT email, mfa_enabled FROM users WHERE id=$1 FOR UPDATE', [userId]);
    if (u.mfa_enabled) throw new ConflictException('Two-factor sign-in is already on');
    const secret = newSecret();
    await c.query('UPDATE users SET mfa_secret_enc=$2, mfa_last_step=NULL WHERE id=$1', [userId, encryptSecret(secret)]);
    const b32 = base32Encode(secret);
    return { secret: b32, otpauthUrl: `otpauth://totp/Velto-POS:${encodeURIComponent(u.email)}?secret=${b32}&issuer=Velto-POS` };
  }
  async mfaConfirm(c: PoolClient, userId: string, code: any) {
    const u = await one(c, 'SELECT mfa_secret_enc, mfa_enabled FROM users WHERE id=$1 FOR UPDATE', [userId]);
    if (u.mfa_enabled) throw new ConflictException('Two-factor sign-in is already on');
    if (!u.mfa_secret_enc) throw new BadRequestException('Start the setup first');
    const step = verifyTotp(decryptSecret(u.mfa_secret_enc), String(code ?? ''));
    if (step === null) throw new BadRequestException('That code is not valid. Check the time on your phone and try again.');
    await c.query('UPDATE users SET mfa_enabled=true, mfa_last_step=$2 WHERE id=$1', [userId, step]);
    await this.audit.log(c, userId, 'user.mfa_on', 'users', userId, undefined, undefined);
    return { mfaEnabled: true };
  }
  async mfaDisable(c: PoolClient, actorId: string | undefined, userId: string) {
    await this.target(c, userId);
    await c.query('UPDATE users SET mfa_enabled=false, mfa_secret_enc=NULL, mfa_last_step=NULL WHERE id=$1', [userId]);
    await this.audit.log(c, actorId, 'user.mfa_off', 'users', userId, undefined, undefined);
    return { id: userId, mfaEnabled: false };
  }

  async logins(c: PoolClient, userId?: string) {
    return (await c.query(`SELECT email, success, reason, ip, created_at FROM login_history WHERE ($1::uuid IS NULL OR user_id=$1) ORDER BY created_at DESC LIMIT 100`, [userId ? uuid(userId, 'userId') : null])).rows;
  }
}
