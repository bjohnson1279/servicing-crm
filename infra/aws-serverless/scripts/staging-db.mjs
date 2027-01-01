// Prepares a staging database. Run from infra/aws-serverless; see README.md.
//   node scripts/staging-db.mjs migrate   apply the migrations this database does not have yet
//   node scripts/staging-db.mjs accounts  make the demo accounts usable and safe to email
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const MIGRATIONS = new URL('../../../shared/database/', import.meta.url);
const ADMIN_ID = '22222222-2222-2222-2222-222222222221';
const CUSTOMER_ID = '22222222-2222-2222-2222-222222222226';

/** Includes 003, the demo company: staging is expected to hold demo data only. */
export async function migrate(db, log = console.log) {
  const { rows: [state] } = await db.query(
    `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS tracked, to_regclass('public.tenants') IS NOT NULL AS used`);
  if (state.used && !state.tracked) {
    throw new Error('This database already has CRM tables that this script did not create. Use a new, empty database.');
  }
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const applied = new Set((await db.query('SELECT name FROM schema_migrations')).rows.map(row => row.name));
  const missing = (await readdir(MIGRATIONS)).filter(name => name.endsWith('.sql') && !applied.has(name)).sort();
  for (const name of missing) {
    const sql = await readFile(new URL(name, MIGRATIONS), 'utf8');
    try {
      // Two files hold their own BEGIN and COMMIT. They still apply as a whole.
      await db.query('BEGIN');
      await db.query(sql);
      await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw new Error(`${name}: ${error.message}`);
    }
  }
  log(missing.length ? `Applied ${missing.length} migrations, up to ${missing.at(-1)}` : 'Nothing to apply');
  return missing;
}

/** The same format as the API's shared/auth/password.ts. */
export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `pbkdf2_sha256:600000:${salt}:${pbkdf2Sync(password, salt, 600000, 32, 'sha256').toString('hex')}`;
}

export async function prepareAccounts(db, { staffEmail, staffPassword, customerEmail, timezone }, log = console.log) {
  const email = (name, value) => {
    if (!/^[^\s@]+@[^\s@]+$/.test(value ?? '')) throw new Error(`Set ${name} to an email address you can read`);
    return value.trim().toLowerCase();
  };
  const staff = email('STAFF_EMAIL', staffEmail);
  const customer = email('CUSTOMER_EMAIL', customerEmail);
  if (staff === customer) throw new Error('STAFF_EMAIL and CUSTOMER_EMAIL must differ, for example you+customer@...');
  if ((staffPassword ?? '').length < 12) throw new Error('Set STAFF_PASSWORD to at least 12 characters');
  if (!(await db.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [timezone])).rowCount) {
    throw new Error('Set TIMEZONE to a name such as America/Denver');
  }
  await db.query('BEGIN');
  try {
    // The demo addresses could belong to strangers, so mail must never reach them.
    await db.query(`UPDATE users SET email = split_part(email, '@', 1) || '@example.test'
      WHERE id NOT IN ($1, $2) AND email ~ '@(acmeservices|gmail|bigcorp)\\.com$'`, [ADMIN_ID, CUSTOMER_ID]);
    const admin = await db.query('UPDATE users SET email = $2, password_hash = $3 WHERE id = $1', [ADMIN_ID, staff, hashPassword(staffPassword)]);
    const person = await db.query('UPDATE users SET email = $2 WHERE id = $1', [CUSTOMER_ID, customer]);
    if (!admin.rowCount || !person.rowCount) throw new Error('The demo accounts are missing. Run "migrate" first.');
    await db.query(`UPDATE tenants SET recurring_timezone = $2::text, callback_timezone = $2::text
      WHERE id = (SELECT tenant_id FROM users WHERE id = $1)`, [ADMIN_ID, timezone]);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  }
  log(`Staff sign-in: ${staff}\nCustomer sign-in: ${customer}\nTime zone: ${timezone}`);
}

async function main(command) {
  const run = {
    migrate,
    accounts: db => prepareAccounts(db, {
      staffEmail: process.env.STAFF_EMAIL, staffPassword: process.env.STAFF_PASSWORD,
      customerEmail: process.env.CUSTOMER_EMAIL, timezone: process.env.TIMEZONE,
    }),
  }[command];
  if (!run) throw new Error('Usage: node scripts/staging-db.mjs migrate|accounts');
  if (!process.env.MIGRATION_DATABASE_URL) throw new Error('Set MIGRATION_DATABASE_URL to the direct (not pooled) database URL');
  const db = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await db.connect();
  try { await run(db); } finally { await db.end(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
