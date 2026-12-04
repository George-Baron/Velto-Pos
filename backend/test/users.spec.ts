/** User management and sign-in security: lockout, forced password change, MFA, suspension, session invalidation, history. */
import { Reflector } from '@nestjs/core';
import * as jwt from 'jsonwebtoken';
import { migrate } from '../scripts/migrate';
import { DbService } from '../src/db/db.service';
import { AuthService, ROLE_PERMS } from '../src/auth/auth.service';
import { AuthGuard } from '../src/auth/guards';
import { AuditService } from '../src/common/audit.service';
import { UsersService } from '../src/users/users.service';
import { base32Decode, base32Encode, decryptSecret, encryptSecret, totp } from '../src/users/totp';

const ADMIN = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/velto';
process.env.DATABASE_URL ??= 'postgres://velto_app:velto_app_dev@localhost:5432/velto';
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-1234';

const db = new DbService(), auth = new AuthService(db), audit = new AuditService(), users = new UsersService(audit);
const rnd = () => Math.random().toString(36).slice(2, 10);
const PW = 'correct-horse-battery';

type Co = { companyId: string; userId: string; slug: string; email: string };
async function seed(): Promise<Co> {
  const slug = 'co-' + rnd(), email = `admin${rnd()}@t.com`;
  const r = await auth.registerCompany({ slug, name: 'Sec Co', industry: 'other', email, fullName: 'Admin', password: PW });
  return { ...r, slug, email };
}
const asAdmin = (co: Co) => ({ companyId: co.companyId, userId: co.userId });
const mk = (co: Co, roles: string[], extra: any = {}) => db.withTenant(asAdmin(co), c => users.create(c, co.userId, true, { email: `u${rnd()}@t.com`, fullName: 'Staff', roles, ...extra }));
const login = (co: Co, email: string, pw: string, code?: string) => auth.login(co.slug, email, pw, { code, ip: '127.0.0.1', ua: 'jest' });
const wrong = async (co: Co, email: string, n: number) => { for (let i = 0; i < n; i++) await expect(login(co, email, 'definitely-wrong-1')).rejects.toThrow(/Invalid credentials/); };
const tok = (co: Co, userId: string, iat?: number) => jwt.sign({ sub: userId, cid: co.companyId, ...(iat ? { iat } : {}) }, process.env.JWT_SECRET!, { expiresIn: '1h' });
const guard = new AuthGuard(db, new Reflector());
const pass = (token: string, path = '/sales') => {
  const req: any = { headers: { authorization: `Bearer ${token}` }, path };
  return guard.canActivate({ switchToHttp: () => ({ getRequest: () => req }), getHandler: () => function handler() { /* no required permission */ } } as any).then(() => req);
};

let A: Co;
beforeAll(async () => { await migrate(ADMIN); A = await seed(); });
afterAll(async () => { await db.close(); });

describe('two-factor building blocks', () => {
  it('generates the official RFC 6238 test codes', () => {
    const s = Buffer.from('12345678901234567890');
    for (const [t, code] of [[59, '94287082'], [1111111109, '07081804'], [1234567890, '89005924'], [2000000000, '69279037']] as [number, string][])
      expect(totp(s, Math.floor(t / 30), 8)).toBe(code);
  });
  it('round-trips base32, encrypts secrets at rest, and detects tampering', () => {
    const secret = Buffer.from('12345678901234567890');
    expect(base32Decode(base32Encode(secret)).equals(secret)).toBe(true);
    const a = encryptSecret(secret), b = encryptSecret(secret);
    expect(a.equals(b)).toBe(false); expect(decryptSecret(a).equals(secret)).toBe(true);
    a[a.length - 1] ^= 1; expect(() => decryptSecret(a)).toThrow();
  });
});

describe('creating and managing users', () => {
  it('creates a user with a one-time temporary password, never exposing hashes', async () => {
    const u = await mk(A, ['Cashier']);
    expect(u.temporaryPassword).toHaveLength(12);
    const list = await db.withTenant(asAdmin(A), c => users.list(c)), row = list.find((x: any) => x.id === u.id);
    expect(row).toMatchObject({ roles: ['Cashier'], status: 'active', must_change_password: true });
    expect(JSON.stringify(list)).not.toMatch(/password_hash|argon2/);
  });
  it('rejects duplicate emails, weak passwords, unknown roles and bad emails', async () => {
    const u = await mk(A, ['Waiter'], { email: `dupe${rnd()}@t.com` }); const email = (await db.withTenant(asAdmin(A), c => users.list(c))).find((x: any) => x.id === u.id).email;
    await expect(mk(A, ['Waiter'], { email })).rejects.toThrow(/Duplicate/);
    await expect(mk(A, ['Waiter'], { password: 'short' })).rejects.toThrow(/Password must be/);
    await expect(mk(A, ['Space Pilot'])).rejects.toThrow(/Unknown role/);
    await expect(mk(A, ['Waiter'], { email: 'not-an-email' })).rejects.toThrow(/valid email/);
  });
  it('only an administrator can create or change administrators', async () => {
    await expect(db.withTenant(asAdmin(A), c => users.create(c, A.userId, false, { email: `x${rnd()}@t.com`, fullName: 'X', roles: ['Company Administrator'] }))).rejects.toThrow(/Only an administrator/);
    const staff = await mk(A, ['Cashier']), boss = await mk(A, ['Company Administrator']);
    await expect(db.withTenant(asAdmin(A), c => users.setRoles(c, A.userId, false, boss.id, ['Cashier']))).rejects.toThrow(/Only an administrator/);
    await expect(db.withTenant(asAdmin(A), c => users.setRoles(c, A.userId, false, staff.id, ['Company Administrator']))).rejects.toThrow(/Only an administrator/);
    await expect(db.withTenant(asAdmin(A), c => users.resetPassword(c, A.userId, false, boss.id))).rejects.toThrow(/Only an administrator/);
    await db.withTenant(asAdmin(A), c => users.setRoles(c, A.userId, true, staff.id, ['Cashier', 'Waiter']));
    expect((await db.withTenant(asAdmin(A), c => users.list(c))).find((x: any) => x.id === staff.id).roles).toEqual(['Cashier', 'Waiter']);
  });
  it('never leaves the company without an administrator', async () => {
    const B = await seed();
    await expect(db.withTenant(asAdmin(B), c => users.setRoles(c, B.userId, true, B.userId, ['Cashier']))).rejects.toThrow(/last administrator/);
    const boss2 = await mk(B, ['Company Administrator']);
    await db.withTenant(asAdmin(B), c => users.setStatus(c, B.userId, boss2.id, 'suspended'));
    await expect(db.withTenant(asAdmin(B), c => users.setStatus(c, boss2.id, B.userId, 'suspended'))).rejects.toThrow(/last administrator/);
    await expect(db.withTenant(asAdmin(B), c => users.setStatus(c, B.userId, B.userId, 'suspended'))).rejects.toThrow(/your own status/);
  });
});

describe('signing in', () => {
  it('forces a new user to change the temporary password, and the old one stops working', async () => {
    const u = await mk(A, ['Cashier']), email = (await db.withTenant(asAdmin(A), c => users.list(c))).find((x: any) => x.id === u.id).email;
    const first = await login(A, email, u.temporaryPassword!);
    expect(first.mustChangePassword).toBe(true); expect(first.token).toBeTruthy();
    const me = { companyId: A.companyId, userId: u.id };
    await expect(db.withTenant(me, c => users.changePassword(c, u.id, 'wrong-current-pw', 'a-brand-new-password'))).rejects.toThrow(/current password is incorrect/);
    await expect(db.withTenant(me, c => users.changePassword(c, u.id, u.temporaryPassword, u.temporaryPassword))).rejects.toThrow(/different/);
    await db.withTenant(me, c => users.changePassword(c, u.id, u.temporaryPassword, 'a-brand-new-password'));
    await expect(login(A, email, u.temporaryPassword!)).rejects.toThrow(/Invalid credentials/);
    expect((await login(A, email, 'a-brand-new-password')).mustChangePassword).toBe(false);
  });
  it('locks an account after 5 wrong passwords, records every attempt, and an administrator reset unlocks it', async () => {
    const u = await mk(A, ['Cashier'], { password: 'initial-password-1' }), email = (await db.withTenant(asAdmin(A), c => users.list(c))).find((x: any) => x.id === u.id).email;
    await wrong(A, email, 5);
    await expect(login(A, email, 'initial-password-1')).rejects.toThrow(/Invalid credentials/);       // correct password, but locked
    expect((await db.withTenant(asAdmin(A), c => users.list(c))).find((x: any) => x.id === u.id).locked).toBe(true);
    await db.withTenant(asAdmin(A), c => users.resetPassword(c, A.userId, true, u.id, 'replacement-password-2'));
    expect((await login(A, email, 'replacement-password-2')).token).toBeTruthy();
    const reasons = (await db.withTenant(asAdmin(A), c => users.logins(c, u.id))).map((r: any) => r.reason);
    expect(reasons.filter((r: string) => r === 'wrong password')).toHaveLength(5); expect(reasons).toContain('account locked'); expect(reasons).toContain('ok');
  });
  it('a successful sign-in resets the failure count', async () => {
    const u = await mk(A, ['Cashier'], { password: 'initial-password-1' }), email = (await db.withTenant(asAdmin(A), c => users.list(c))).find((x: any) => x.id === u.id).email;
    await wrong(A, email, 3); await login(A, email, 'initial-password-1'); await wrong(A, email, 3);
    expect((await login(A, email, 'initial-password-1')).token).toBeTruthy();
  });
  it('treats unknown users, wrong passwords and suspended users identically', async () => {
    const u = await mk(A, ['Cashier'], { password: 'initial-password-1' }), email = (await db.withTenant(asAdmin(A), c => users.list(c))).find((x: any) => x.id === u.id).email;
    const outcome = (p: Promise<any>) => p.then(() => 'ok', (e: Error) => e.message);          // handle the rejection immediately
    const msgs: string[] = await Promise.all([outcome(login(A, 'nobody@t.com', 'whatever-long-pass')), outcome(login(A, email, 'wrong-password-123'))]);
    await db.withTenant(asAdmin(A), c => users.setStatus(c, A.userId, u.id, 'suspended'));
    msgs.push(await login(A, email, 'initial-password-1').then(() => 'ok', (e: Error) => e.message));
    expect(new Set(msgs).size).toBe(1); expect(msgs[0]).toMatch(/Invalid credentials/);
    await db.withTenant(asAdmin(A), c => users.setStatus(c, A.userId, u.id, 'active'));
    expect((await login(A, email, 'initial-password-1')).token).toBeTruthy();
  });
  it('keeps login history append-only and private to each company', async () => {
    await expect(db.withTenant(asAdmin(A), c => c.query('UPDATE login_history SET success=true'))).rejects.toThrow(/append-only/);
    await expect(db.withTenant(asAdmin(A), c => c.query('DELETE FROM login_history'))).rejects.toThrow(/append-only/);
    const B = await seed();
    expect(await db.withTenant(asAdmin(B), async c => (await c.query(`SELECT count(*)::int n FROM login_history WHERE email <> $1`, [B.email])).rows[0].n)).toBe(0);
  });
});

describe('two-factor sign-in', () => {
  it('requires a valid authenticator code, rejects a replayed code, and an administrator can switch it off', async () => {
    const C = await seed(), me = asAdmin(C);
    const setup = await db.withTenant(me, c => users.mfaSetup(c, C.userId)), secret = base32Decode(setup.secret), step = Math.floor(Date.now() / 30000);
    expect(setup.otpauthUrl).toMatch(/^otpauth:\/\/totp\/Velto-POS:/);
    await expect(db.withTenant(me, c => users.mfaConfirm(c, C.userId, '000000'))).rejects.toThrow(/not valid/);
    expect((await login(C, C.email, PW)).token).toBeTruthy();                                // not yet on: normal sign-in
    await db.withTenant(me, c => users.mfaConfirm(c, C.userId, totp(secret, step)));
    const r0 = await login(C, C.email, PW); expect(r0).toEqual({ mfaRequired: true });        // password alone gets no token
    await expect(login(C, C.email, PW, '123456')).rejects.toThrow(/Invalid credentials/);
    const good = totp(secret, step + 1);
    expect((await login(C, C.email, PW, good)).token).toBeTruthy();
    await expect(login(C, C.email, PW, good)).rejects.toThrow(/Invalid credentials/);          // the same code cannot be used twice
    await db.withTenant(me, c => users.mfaDisable(c, C.userId, C.userId));
    expect((await login(C, C.email, PW)).token).toBeTruthy();
  });
  it('stores the secret encrypted, never in clear text', async () => {
    const C = await seed(), setup = await db.withTenant(asAdmin(C), c => users.mfaSetup(c, C.userId));
    const raw: Buffer = await db.withTenant(asAdmin(C), async c => (await c.query('SELECT mfa_secret_enc FROM users WHERE id=$1', [C.userId])).rows[0].mfa_secret_enc);
    expect(raw.includes(base32Decode(setup.secret))).toBe(false); expect(raw.length).toBeGreaterThan(28);
  });
});

describe('the request guard', () => {
  it('accepts a good token and rejects forged tokens', async () => {
    const C = await seed();
    expect((await pass(tok(C, C.userId))).user.perms).toContain('*');
    await expect(pass(tok(C, C.userId) + 'x')).rejects.toThrow();
    await expect(pass(jwt.sign({ sub: C.userId, cid: C.companyId }, 'some-other-secret-some-other-secret-1'))).rejects.toThrow();
    await expect(guard.canActivate({ switchToHttp: () => ({ getRequest: () => ({ headers: {}, path: '/' }) }), getHandler: () => function h() { /* none */ } } as any)).rejects.toThrow();
  });
  it('stops a suspended user immediately, even with a valid token', async () => {
    const C = await seed(), u = await mk(C, ['Cashier']); const t = tok(C, u.id);
    await pass(t, '/me');                                         // a new user may only reach /me until they change the temporary password
    await db.withTenant(asAdmin(C), c => users.setStatus(c, C.userId, u.id, 'suspended'));
    await expect(pass(t, '/me')).rejects.toThrow();
  });
  it('rejects tokens issued before a password change or reset', async () => {
    const C = await seed(), u = await mk(C, ['Cashier'], { password: 'initial-password-1' });
    await db.withTenant(asAdmin(C), c => users.resetPassword(c, C.userId, true, u.id, 'replacement-password-2'));
    const old = tok(C, u.id, Math.floor(Date.now() / 1000) - 60);
    await expect(pass(old, '/me')).rejects.toThrow();
    await pass(tok(C, u.id), '/me');
  });
  it('lets a user with a pending password change reach only /me and the change-password route', async () => {
    const C = await seed(), u = await mk(C, ['Cashier']); const t = tok(C, u.id);
    await expect(pass(t, '/sales')).rejects.toThrow(/change your password/);
    await expect(pass(t, '/inventory/valuation')).rejects.toThrow(/change your password/);
    await pass(t, '/me'); await pass(t, '/account/change-password');
  });
  it('maps the new restaurant staff roles', () => {
    expect(ROLE_PERMS['Waiter']).toContain('org.warehouses.view');
    expect(ROLE_PERMS['Cashier']).not.toContain('users.manage');
  });
});
