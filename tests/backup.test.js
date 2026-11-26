/** The restore drill's checker: it passes a good copy, tolerates newer rows on the live side, and fails a bad one. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { compare } = require('../scripts/backup-verify');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const live = `bk_live_${process.pid}_${Date.now()}`;
const copy = `bk_copy_${process.pid}_${Date.now()}`;
const root = new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL });
const open = (schema) => new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL, options: `-c search_path=${schema}` });
let a; let b;
const run = (p) => async (sql) => (await p.query(sql)).rows;

before(async () => {
  for (const s of [live, copy]) await root.query(`create schema ${s}`);
  a = open(live); b = open(copy);
  for (const p of [a, b]) await p.query('create table schema_migrations (name text primary key); create table members (id int primary key); create table meals (id int primary key)');
  await a.query("insert into schema_migrations values ('001'), ('002'); insert into members select generate_series(1, 5); insert into meals select generate_series(1, 20)");
  await b.query("insert into schema_migrations values ('001'), ('002'); insert into members select generate_series(1, 5); insert into meals select generate_series(1, 18)");
});
after(async () => { await a.end(); await b.end(); for (const s of [live, copy]) await root.query(`drop schema ${s} cascade`); await root.end(); });

test('a copy that is missing only the newest rows is accepted', async () => {
  const r = await compare(run(a), run(b));
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows.find((x) => x.table === 'meals'), { table: 'meals', live: 20, copy: 18, problem: null });
});

test('a copy with a missing table, a missing migration or extra rows is refused', async () => {
  await b.query('drop table meals');
  let r = await compare(run(a), run(b));
  assert.equal(r.ok, false);
  assert.equal(r.rows.find((x) => x.table === 'meals').problem, 'missing from the copy');

  await b.query('create table meals (id int primary key)');
  await b.query("insert into meals select generate_series(1, 25); delete from schema_migrations where name = '002'");
  r = await compare(run(a), run(b));
  assert.match(r.rows.find((x) => x.table === 'meals').problem, /more rows/);
  assert.match(r.rows.find((x) => x.table === 'migrations applied').problem, /002/);
});
