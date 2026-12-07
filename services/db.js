/**
 * Postgres connection pool.
 *
 * Driver: node-postgres (`pg`). This API is a long-running Node server, so one pool is created
 * at start-up and reused by every request. The database is whatever DATABASE_URL / DATABASE_URL_POOLED
 * point at: the gym's own Postgres on the VPS (Coolify), or Neon.
 */
const { Pool } = require('pg');

const env = require('../config/env');

/**
 * TLS follows the URL. `sslmode=disable` (the Postgres container next to the API on the same server, reached
 * over the private Docker network) connects without TLS. Anything else (Neon hands out `sslmode=require`) is
 * asked for by name as full certificate verification: `pg` treats `require` that way today but warns that
 * it will weaken in pg v9.
 */
function withTls(connectionString) {
  const url = new URL(connectionString);
  if (url.searchParams.get('sslmode') === 'disable') return url.toString();
  url.searchParams.set('sslmode', 'verify-full');
  return url.toString();
}

function createPool(connectionString, options = {}) {
  const pool = new Pool({
    connectionString: withTls(connectionString),
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...options,
  });
  // An idle client can be dropped (a restart of the database, or Neon scaling to zero). Without this
  // listener that would crash the process; the pool just opens a new connection on the next query.
  pool.on('error', (err) => console.error('[db] idle client error:', err.message));
  return pool;
}

const pool = createPool(env.databaseUrlPooled);

/** Run one query. Always use $1, $2… placeholders for values. */
const query = (text, params) => pool.query(text, params);

/**
 * Run several statements as one all-or-nothing unit. A transaction must stay on ONE connection,
 * so use the `client` passed in for every statement inside (never `query`/`pool` from above).
 */
async function transaction(work) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await work(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function ping() {
  const started = Date.now();
  await pool.query('select 1');
  return Date.now() - started;
}

module.exports = { pool, query, transaction, ping, createPool };
