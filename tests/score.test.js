/** The streak (services/streak.js) and the streak and XP at the top of Home (services/points.js scoreFor). Disposable schema. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `score_test_${process.pid}_${Date.now()}`;
const bootstrap = new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL });
const pool = new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL, options: `-c search_path=${schema},public` });
const query = (sql, args) => pool.query(sql, args);
const file = require.resolve('../services/db');
require.cache[file] = { id: file, filename: file, loaded: true, exports: { query } };
const points = require('../services/points');
const streak = require('../services/streak');
const { addDays } = require('../controllers/validate');

let today;
before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) await query("insert into members (user_id,name,email,role,email_verified) values ($1,$1,$1 || '@example.com','member',true)", [id]);
  today = await require('../services/progress').gymToday();
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

const day = (ago) => addDays(today, -ago);
const walk = (id, ago, steps) => query('insert into step_logs (user_id, local_day, steps) values ($1, $2, $3) on conflict (user_id, local_day) do update set steps = excluded.steps', [id, day(ago), steps]);
const drink = (id, ago, ml) => query('insert into water_logs (user_id, local_day, amount_ml) values ($1, $2, $3)', [id, day(ago), ml]);
const train = (id, ago) => query("insert into workout_logs (user_id, title, started_at, duration_min, calories, local_day) values ($1, 'Legs', now(), 30, 100, $2)", [id, day(ago)]);
const eat = (id, ago, type) => query('insert into meals (user_id, meal_type, local_day, eaten_at) values ($1, $2, $3, now())', [id, type, day(ago)]);
const plan = async (id, ago, slot) => (await query("insert into diet_items (member_id, plan_day, meal_slot, title, created_by) values ($1, $2, $3, 'Idli', 'l5-coach') returning id", [id, day(ago), slot])).rows[0].id;
const tick = (id, item) => query('insert into diet_completions (item_id, member_id) values ($1, $2)', [item, id]);
const aim = (id, steps, waterMl) => query('insert into client_targets (member_id, steps, water_ml, updated_by) values ($1, $2, $3, $1) on conflict (member_id) do update set steps = excluded.steps, water_ml = excluded.water_ml', [id, steps, waterMl]);
const done = async (id) => Object.fromEntries((await streak.daysDone(id, today)).map((d) => [d.day, d.done]));

test('a new member starts from zero', async () => {
  assert.deepEqual(await points.scoreFor('m1'), { streak: 0, xp: 0 });
  const page = await streak.pageFor('m1');
  assert.deepEqual(page, { today, streak: 0, best: 0, days: [] });
});

test('XP is every point ever earned; a check-in earns points but is not a finished thing', async () => {
  await query('insert into member_points (member_id, day, points) values ($1, $2, 120), ($1, $3, 80), ($4, $2, 999)', ['m1', day(40), day(20), 'm2']);
  await query('insert into daily_checkins (member_id, local_day) values ($1, $2)', ['m1', day(1)]);
  assert.deepEqual(await points.scoreFor('m1'), { streak: 0, xp: 210 });
  assert.deepEqual(await points.scoreFor('m1'), { streak: 0, xp: 210 }, 'looking again adds nothing');
});

test('one whole thing makes the day count; a part of it does not', async () => {
  await aim('m3', 8000, 2500);
  await walk('m3', 1, 8000);
  await walk('m3', 2, 7999);
  await drink('m3', 3, 2000); await drink('m3', 3, 500);
  await drink('m3', 4, 2000);
  await train('m3', 5);
  for (const type of ['breakfast', 'lunch', 'dinner']) await eat('m3', 6, type);
  for (const type of ['breakfast', 'lunch', 'snack']) await eat('m3', 7, type);
  assert.deepEqual(await done('m3'), { [day(1)]: ['steps'], [day(3)]: ['water'], [day(5)]: ['workout'], [day(6)]: ['food'] });
});

test('with a diet plan, food is finished when every planned meal is ticked, supplements aside', async () => {
  const [breakfast, lunch] = [await plan('m4', 0, 'breakfast'), await plan('m4', 0, 'lunch')];
  await plan('m4', 0, 'supplement');
  await tick('m4', breakfast);
  // Logging three meals does not stand in for the plan.
  for (const type of ['breakfast', 'lunch', 'dinner']) await eat('m4', 0, type);
  assert.deepEqual(await done('m4'), {});
  await tick('m4', lunch);
  assert.deepEqual(await done('m4'), { [today]: ['food'] });
});

test('days in a row: today not finished yet does not end it, a missed day does, and the best is kept', async () => {
  await aim('m5', 5000, 2500);
  for (const ago of [1, 2, 4, 5, 6]) await walk('m5', ago, 6000);
  assert.equal((await points.scoreFor('m5')).streak, 2);
  let page = await streak.pageFor('m5');
  assert.deepEqual([page.streak, page.best, page.days.includes(today)], [2, 3, false]);
  await walk('m5', 0, 3000);
  page = await streak.pageFor('m5');
  assert.deepEqual([page.streak, page.days.includes(today)], [2, false], 'part of the way is not enough');
  await walk('m5', 0, 5000);
  page = await streak.pageFor('m5');
  assert.deepEqual([page.streak, page.best, page.days.includes(today)], [3, 3, true]);
});

test('a target raised later does not take away days whose points were already full', async () => {
  await points.refresh('m5', day(1), today);
  await points.refresh('m5', today, today);
  await aim('m5', 10000, 2500);
  assert.deepEqual(Object.keys(await done('m5')), [today, day(1)], 'older days had no saved points here');
});
