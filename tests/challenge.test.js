/** The 90-day habit challenge. Disposable schema. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `chal_test_${process.pid}_${Date.now()}`;
const bootstrap = new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL });
const pool = new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL, options: `-c search_path=${schema},public` });
const query = (sql, args) => pool.query(sql, args);
const db = { query, transaction: async (work) => {
  const c = await pool.connect();
  try { await c.query('begin'); const r = await work(c); await c.query('commit'); return r; }
  catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
} };
function stub(file, exports) { require.cache[require.resolve(file)] = { id: require.resolve(file), filename: require.resolve(file), loaded: true, exports }; }
stub('../services/db', db);
stub('../services/admin-session', { ADMIN_ID: 'local-admin', verify: async () => null });
stub('../services/firebase-auth', { getSession: async () => null });
stub('../services/storage', { signDownload: async () => null });
stub('../services/realtime', { resetMember: async () => {} });
const sent = [];
stub('../models/notification.model', { create: async (n) => { sent.push(n); return { id: String(sent.length) }; }, tokensFor: async () => [], recordResult: async () => {} });
const admin = require('../models/admin.model');
const profile = require('../controllers/profile.controller');
const challenge = require('../controllers/challenge.controller');
const { addDays } = require('../controllers/validate');

const today = new Date().toISOString().slice(0, 10);
const day = (n) => addDays(today, n);
function req(id, body = {}) {
  return { user: { id, name: id }, params: {}, query: { today }, body: { today, ...body } };
}
async function invoke(fn, request) {
  let data; let status = 200;
  const response = { json: (v) => { data = v; }, status: (v) => { status = v; return response; } };
  await fn(request, response);
  return { data, status };
}
const state = async (id) => (await invoke(challenge.mine, req(id))).data;
const form = { day: today, goal: 'lose', sex: 'male', birthDate: '1990-05-05', heightCm: 175, weightKg: 82, targetWeightKg: 72,
  activityLevel: 'light', dietType: 'vegetarian', shareWithDietitian: true };
/** Writes the habits of one day straight into the logs. */
async function did(id, on, habits) {
  if (habits.includes('meal')) await query("insert into meals (user_id, meal_type, note, local_day, eaten_at) values ($1, 'lunch', 'rice', $2, now())", [id, on]);
  if (habits.includes('water')) await query('insert into water_logs (user_id, amount_ml, local_day) values ($1, 1500, $2)', [id, on]);
  if (habits.includes('move')) await query('insert into step_logs (user_id, local_day, steps) values ($1, $2, 6000)', [id, on]);
  if (habits.includes('checkin')) await query('insert into daily_checkins (member_id, local_day, energy) values ($1, $2, 3)', [id, on]);
}
const startedDaysAgo = (id, n) => query('update challenge_entries set started_on = $2 where member_id = $1', [id, day(-n)]);

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const id of ['m1', 'm2', 'm3']) {
    await query("insert into members (user_id,name,email,role,email_verified) values ($1,$1,$2,'member',true)", [id, `${id}@example.com`]);
    await invoke(profile.saveProfile, req(id, form));
  }
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('there is no prize and no weight target, and starting does not count as a weigh-in', async () => {
  const before_ = (await query("select count(*)::int n from weight_logs where user_id = 'm1'")).rows[0].n;
  const first = await state('m1');
  assert.equal(first.entry, null);
  assert.deepEqual([first.rules.days, first.rules.goalDays, first.rules.habitsNeeded], [90, 75, 3]);
  assert.ok(!('prize' in first.rules) && !('goalKg' in first.rules));
  const started = await invoke(challenge.start, req('m1'));
  assert.equal(started.status, 201);
  assert.equal(started.data.entry.day, 1);
  assert.equal(started.data.entry.endsOn, day(89));
  assert.equal((await query("select count(*)::int n from weight_logs where user_id = 'm1'")).rows[0].n, before_);
  await assert.rejects(invoke(challenge.start, req('m1')), { code: 'ALREADY_STARTED' });
});

test('a day counts with three of the four habits, only from the start day', async () => {
  await startedDaysAgo('m1', 3);
  await did('m1', day(-4), ['meal', 'water', 'move', 'checkin']); // before it started
  await did('m1', day(-3), ['meal', 'water', 'move']);
  await did('m1', day(-2), ['meal', 'water']);                    // two are not enough
  await query('insert into water_logs (user_id, amount_ml, local_day) values ($1, 500, $2)', ['m1', day(-1)]);
  await did('m1', day(-1), ['meal', 'move']);                     // half a litre is not the water habit
  await did('m1', today, ['water', 'checkin']);
  let { entry } = await state('m1');
  assert.equal(entry.activeDays, 1);
  assert.deepEqual([...entry.todayHabits].sort(), ['checkin', 'water']);
  await did('m1', today, ['meal']);
  ({ entry } = await state('m1'));
  assert.deepEqual([entry.activeDays, entry.day, entry.reached], [2, 4, false]);
});

test('75 habit days complete it, and it cannot be started again', async () => {
  await invoke(challenge.start, req('m2'));
  await startedDaysAgo('m2', 80);
  for (let n = 80; n > 6; n -= 1) await did('m2', day(-n), ['meal', 'water', 'checkin']);
  assert.equal((await state('m2')).entry.reached, false);          // 74 days
  await did('m2', day(-1), ['meal', 'water', 'checkin']);
  const { entry, totals } = await state('m2');
  assert.deepEqual([entry.activeDays, entry.reached, entry.completedOn], [75, true, day(-1)]);
  assert.equal(totals.joined, 2);
  await assert.rejects(invoke(challenge.start, req('m2')), { code: 'ALREADY_STARTED' });
});

test('time pauses for health, not for an ordinary break', async () => {
  await invoke(challenge.start, req('m3'));
  await startedDaysAgo('m3', 20);
  await query("insert into health_pauses (member_id, reason, status, started_by, started_at, resumed_at) values ('m3', 'other', 'resumed', 'm3', now() - interval '15 days', now() - interval '12 days')");
  assert.equal((await state('m3')).entry.endsOn, day(69));
  await query("insert into health_pauses (member_id, reason, started_by, started_at) values ('m3', 'illness', 'm3', now() - interval '10 days')");
  const { entry, paused } = await state('m3');
  assert.equal(paused, true);
  assert.ok(entry.endsOn >= day(78) && entry.endsOn <= day(80), entry.endsOn);
  assert.ok(entry.day >= 10 && entry.day <= 12, String(entry.day));
});

test('an old try can be started again, but not while paused', async () => {
  await query("update challenge_entries set started_on = $1 where member_id = 'm3'", [day(-200)]);
  await assert.rejects(invoke(challenge.start, req('m3')), { code: 'PAUSED' });
  await query("delete from health_pauses where member_id = 'm3'");
  assert.equal((await invoke(challenge.start, req('m3'))).data.entry.day, 1);
});

test('the console dashboard no longer counts prize claims', async () => {
  assert.ok(!('pendingClaims' in (await admin.dashboard())));
});
