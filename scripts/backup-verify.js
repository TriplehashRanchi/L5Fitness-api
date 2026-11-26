/**
 * Checks a restored copy of the database against the live one, by counting rows, never by reading anyone's data.
 * Used in the restore drill (see docs/OPERATIONS.md):
 *
 *   1. restore a copy (a Neon branch made from an earlier moment)
 *   2. npm run backup:verify -- "<the restored copy's connection string>"
 *
 * It reports every table, how many rows the live database has and how many the copy has, and fails when a table
 * is missing from the copy, a migration is missing, or the copy has MORE rows than the live database (which
 * would mean it is not a copy of this one). Fewer rows are normal: they are what was written after the restore point.
 */

/** Rows per table in the schema this connection works in. `run` is a function (sql) => rows. */
async function counts(run) {
  const tables = await run("select table_name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE' order by 1");
  const out = {};
  for (const { table_name: t } of tables) out[t] = (await run(`select count(*)::int as n from "${t}"`))[0].n;
  return out;
}

/** Compares the two. Returns { rows: [{ table, live, copy, problem }], ok }. */
async function compare(runLive, runCopy) {
  const [live, copy] = await Promise.all([counts(runLive), counts(runCopy)]);
  const rows = Object.keys(live).sort().map((table) => {
    let problem = null;
    if (!(table in copy)) problem = 'missing from the copy';
    else if (copy[table] > live[table]) problem = 'the copy has more rows than the live database';
    return { table, live: live[table], copy: copy[table] ?? null, problem };
  });
  const [liveMig, copyMig] = await Promise.all([
    runLive('select name from schema_migrations').catch(() => []),
    runCopy('select name from schema_migrations').catch(() => []),
  ]);
  const have = new Set(copyMig.map((m) => m.name));
  const missing = liveMig.map((m) => m.name).filter((n) => !have.has(n));
  if (missing.length) rows.push({ table: 'migrations applied', live: liveMig.length, copy: copyMig.length, problem: `the copy lacks migrations: ${missing.join(', ')}` });
  return { rows, ok: rows.every((r) => !r.problem) };
}

module.exports = { counts, compare };

if (require.main === module) {
  (async () => {
    const copyUrl = process.argv[2];
    if (!copyUrl) {
      console.error('Usage: npm run backup:verify -- "<connection string of the restored copy>"');
      process.exit(2);
    }
    const env = require('../config/env');
    const db = require('../services/db');
    const live = db.createPool(env.databaseUrlDirect, { max: 1 });
    const copy = db.createPool(copyUrl, { max: 1 });
    try {
      const result = await compare(async (sql) => (await live.query(sql)).rows, async (sql) => (await copy.query(sql)).rows);
      for (const r of result.rows) console.log(`${r.problem ? 'FAIL' : '  ok'}  ${r.table.padEnd(28)} live ${String(r.live).padStart(7)}   copy ${String(r.copy ?? '-').padStart(7)}${r.problem ? `   ${r.problem}` : ''}`);
      console.log(result.ok ? '\nThe copy matches the live database (it may lack the newest rows, which is expected).' : '\nThe copy does NOT match. Do not rely on this backup until it is explained.');
      process.exitCode = result.ok ? 0 : 1;
    } finally {
      await Promise.all([live.end(), copy.end()]);
    }
  })().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
