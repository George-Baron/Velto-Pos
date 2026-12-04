import { Client } from 'pg';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

/** Creates the non-superuser role the API connects as (RLS only protects tenants if the API is NOT a superuser). */
async function ensureAppRole(c: Client) {
  const pw = process.env.APP_DB_PASSWORD ?? 'velto_app_dev'; // dev default; set a strong secret in production
  const exists = await c.query(`SELECT 1 FROM pg_roles WHERE rolname='velto_app'`);
  if (!exists.rowCount) {
    await c.query(`CREATE ROLE velto_app LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${(c as any).escapeLiteral(pw)}`);
    console.log('created role velto_app');
  }
}

// Runs ../db/migrations/*.sql once each, in order, as the ADMIN (owner) role.
export async function migrate(adminUrl = process.env.DATABASE_ADMIN_URL!) {
  const c = new Client({ connectionString: adminUrl });
  await c.connect();
  await ensureAppRole(c);
  await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())');
  const dir = [join(__dirname, '..', '..', 'db', 'migrations'), join(__dirname, '..', '..', '..', 'db', 'migrations')].find(existsSync)!;   // ts-node and compiled layouts
  for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    const done = await c.query('SELECT 1 FROM schema_migrations WHERE name=$1', [f]);
    if (done.rowCount) continue;
    await c.query(readFileSync(join(dir, f), 'utf8')); // each file has its own BEGIN/COMMIT
    await c.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
    console.log('applied', f);
  }
  await c.end();
}
if (require.main === module) migrate().catch(e => { console.error(e); process.exit(1); });
