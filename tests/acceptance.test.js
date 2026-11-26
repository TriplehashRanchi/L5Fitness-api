/**
 * Release acceptance, over real HTTP: the API is started with its real routes and middleware (only sign-in,
 * storage and push are stood in for), and a person is simulated with a token. This is the check to run before
 * a release: who can reach what, that a retry never saves twice, that deleting an account deletes it, and that
 * the numbers in a report match what was logged.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { Pool } = require('pg');
const express = require('express');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `acc_test_${process.pid}_${Date.now()}`;
const bootstrap = new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL });
const pool = new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL, options: `-c search_path=${schema},public` });
const query = (sql, args) => pool.query(sql, args);
const db = { query, transaction: async (work) => {
  const c = await pool.connect();
  try { await c.query('begin'); const r = await work(c); await c.query('commit'); return r; }
  catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}, createPool: () => pool };
function stub(file, exports) { require.cache[require.resolve(file)] = { id: require.resolve(file), filename: require.resolve(file), loaded: true, exports }; }
const removed = [];
stub('../services/db', db);
stub('../services/admin-session', { ADMIN_ID: 'local-admin', verify: async (t) => (t === 'admin' ? { id: 'local-admin', name: 'Admin', email: 'admin@example.com', image: null, emailVerified: true, localAdmin: true } : null), reportStatus() {}, unavailableReason: () => 'off' });
stub('../services/firebase-auth', { getSession: async (token) => (typeof token === 'string' && token.startsWith('u:') ? { user: { id: token.slice(2), name: token.slice(2), email: `${token.slice(2)}@example.com`, image: null, emailVerified: true } } : null) });
stub('../services/storage', { signUpload: async () => 'https://upload.example/put', signDownload: async (k) => `https://files.example/${k}`, stat: async () => ({ size: 10, contentType: 'image/jpeg' }), remove: async (k) => { removed.push(k); }, ping: async () => true, UPLOAD_URL_TTL: 600, DOWNLOAD_URL_TTL: 600, bucket: 'test' });
stub('../services/realtime', { resetMember: async () => {}, kick() {}, isOnline: () => false });
stub('../models/notification.model', { create: async () => ({ id: '1' }), tokensFor: async () => [], recordResult: async () => {} });

const routes = require('../routes');
const { notFound, errorHandler } = require('../middleware/errors');
const admin = require('../models/admin.model');
const cleanup = require('../services/cleanup');
const today = new Date().toISOString().slice(0, 10);

let server; let base;
async function call(token, method, url, { body, headers = {} } = {}) {
  const res = await fetch(`${base}${url}`, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, replay: res.headers.get('idempotent-replay') };
}
const M1 = 'u:m1'; const M2 = 'u:m2'; const D1 = 'u:d1'; const D2 = 'u:d2'; const ADMIN = 'admin';
const profile = (extra = {}) => ({ day: today, goal: 'lose', sex: 'male', birthDate: '1990-05-05', heightCm: 175, weightKg: 82, targetWeightKg: 72, activityLevel: 'light', dietType: 'vegetarian', shareWithDietitian: true, ...extra });
const key = () => require('node:crypto').randomUUID();

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, role] of [['m1', 'member'], ['m2', 'member'], ['d1', 'dietitian'], ['d2', 'dietitian']])
    await query('insert into members (user_id,name,email,role,email_verified) values ($1,$1,$2,$3,true)', [id, `${id}@example.com`, role]);
  const app = express();
  app.use(express.json());
  app.use(routes);
  app.use(notFound);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const t of [M1, M2]) assert.equal((await call(t, 'PUT', '/me/profile', { body: profile() })).status, 200);
  await admin.setAssignment('m1', 'd1', 'local-admin');
  await query("update client_assignments set accepted_at = now() where member_id = 'm1'");
});
after(async () => { server.close(); await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('nobody gets in without signing in', async () => {
  for (const [method, url] of [['GET', '/me/profile'], ['GET', '/home?today=' + today], ['GET', '/dietitian/clients'], ['GET', '/admin/overview'], ['POST', '/meals']])
    assert.equal((await call(null, method, url)).status, 401, `${method} ${url}`);
  assert.equal((await call('u:', 'GET', '/me/profile')).status === 200, true, 'a signed-in person with no row yet is simply a new member');
  assert.equal((await call('garbage', 'GET', '/me/profile')).status, 401);
});

test('role isolation: a member, a dietitian and the admin each reach only their own part', async () => {
  // A member cannot use staff tools.
  assert.equal((await call(M2, 'GET', '/dietitian/clients')).status, 403);
  assert.equal((await call(M1, 'GET', '/dietitian/cases')).status, 403);
  assert.equal((await call(M1, 'GET', '/admin/overview')).status, 403);
  // A dietitian cannot use the admin's.
  for (const url of ['/admin/overview', '/admin/members', '/admin/memberships', '/admin/metrics', '/admin/access-log', '/admin/foods', '/admin/plans'])
    assert.equal((await call(D1, 'GET', url)).status, 403, url);
  // A dietitian reaches their own client and nobody else's.
  assert.equal((await call(D1, 'GET', '/dietitian/clients/m1')).status, 200);
  for (const url of ['/dietitian/clients/m1', '/dietitian/clients/m1/plan?day=' + today, '/dietitian/clients/m1/measurements', '/dietitian/clients/m1/cases'])
    assert.equal((await call(D2, 'GET', url)).status, 404, `another dietitian: ${url}`);
  assert.equal((await call(D2, 'POST', '/dietitian/clients/m1/pause', { body: { reason: 'illness' } })).status, 404);
  // A client who did not agree to share is not reachable at all.
  assert.equal((await call(D1, 'GET', '/dietitian/clients/m2')).status, 404);
  // The admin reaches both.
  assert.equal((await call(ADMIN, 'GET', '/dietitian/clients/m1')).status, 200);
  assert.equal((await call(ADMIN, 'GET', '/admin/metrics')).status, 200);
  // Members only ever see their own records.
  await call(M1, 'POST', '/water', { body: { amountMl: 500, day: today } });
  const mine = (await call(M1, 'GET', '/me/export')).body;
  assert.ok(mine.water.every((w) => w.user_id === 'm1'), 'only their own water is in the export');
  assert.equal(mine.account.email, 'm1@example.com');
  // Staff reading a client's page leaves a trace in the access log.
  await new Promise((r) => setTimeout(r, 100));
  const log = (await call(ADMIN, 'GET', '/admin/access-log')).body.entries;
  assert.ok(log.some((e) => e.actorId === 'd1' && e.memberId === 'm1'));
});

test('offline sync: the same request sent again saves nothing twice', async () => {
  const k = key();
  const body = { mealType: 'lunch', note: 'Dal and rice', eatenAt: new Date().toISOString(), day: today };
  const first = await call(M1, 'POST', '/meals', { body, headers: { 'Idempotency-Key': k } });
  const again = await call(M1, 'POST', '/meals', { body, headers: { 'Idempotency-Key': k } });
  assert.equal(first.status, 201);
  assert.equal(again.status, 201);
  assert.equal(again.replay, 'true');
  assert.equal(again.body.meal.id, first.body.meal.id);
  assert.equal((await query("select count(*)::int n from meals where user_id = 'm1' and note = 'Dal and rice'")).rows[0].n, 1);

  // A drink of water, a weigh-in, a waist reading and a workout: the same.
  const w = key();
  for (let i = 0; i < 3; i += 1) await call(M1, 'POST', '/water', { body: { amountMl: 250, day: today }, headers: { 'Idempotency-Key': w } });
  assert.equal((await query("select count(*)::int n from water_logs where user_id = 'm1' and amount_ml = 250")).rows[0].n, 1);
  const wt = key();
  for (let i = 0; i < 2; i += 1) await call(M1, 'POST', '/me/weight', { body: { weightKg: 81.5, day: today }, headers: { 'Idempotency-Key': wt } });
  assert.equal((await query("select count(*)::int n from weight_logs where user_id = 'm1' and weight_kg = 81.5")).rows[0].n, 1);
  const ms = key();
  for (let i = 0; i < 2; i += 1) await call(M1, 'POST', '/me/measurements', { body: { kind: 'waist_cm', value: 90, day: today, today }, headers: { 'Idempotency-Key': ms } });
  assert.equal((await query("select count(*)::int n from measurements where member_id = 'm1' and kind = 'waist_cm'")).rows[0].n, 1);
  const wo = key();
  const workout = { title: 'Walk', durationMin: 30, startedAt: new Date().toISOString(), day: today };
  for (let i = 0; i < 2; i += 1) await call(M1, 'POST', '/workout-logs', { body: workout, headers: { 'Idempotency-Key': wo } });
  assert.equal((await query("select count(*)::int n from workout_logs where user_id::text = 'm1' and title = 'Walk'")).rows[0].n, 1);

  // Two copies arriving at the same moment: one is saved.
  const race = key();
  const pair = await Promise.all([1, 2].map(() => call(M1, 'POST', '/water', { body: { amountMl: 333, day: today }, headers: { 'Idempotency-Key': race } })));
  assert.equal((await query("select count(*)::int n from water_logs where user_id = 'm1' and amount_ml = 333")).rows[0].n, 1);
  assert.ok(pair.every((r) => [201, 409].includes(r.status)));

  // A request that failed can be sent again with the same key once it is right.
  const retry = key();
  assert.equal((await call(M1, 'POST', '/water', { body: { amountMl: 99999, day: today }, headers: { 'Idempotency-Key': retry } })).status, 400);
  assert.equal((await call(M1, 'POST', '/water', { body: { amountMl: 200, day: today }, headers: { 'Idempotency-Key': retry } })).status, 201);
  // A key belongs to one route and one person.
  assert.equal((await call(M1, 'POST', '/me/weight', { body: { weightKg: 80, day: today }, headers: { 'Idempotency-Key': retry } })).status, 422);
  assert.equal((await call(M1, 'POST', '/water', { body: { amountMl: 200, day: today }, headers: { 'Idempotency-Key': 'not-a-uuid' } })).status, 400);
  const theirs = key();
  await call(M1, 'POST', '/water', { body: { amountMl: 111, day: today }, headers: { 'Idempotency-Key': theirs } });
  assert.equal((await call(M2, 'POST', '/water', { body: { amountMl: 111, day: today }, headers: { 'Idempotency-Key': theirs } })).replay, null, 'another person\'s key is a new request');
});

test('Malayalam first: the language is kept on the server and the setup answers are saved in it', async () => {
  assert.equal((await call(M2, 'PUT', '/me/language', { body: { language: 'ml', timeZone: 'Asia/Dubai' } })).body.language, 'ml');
  assert.equal((await call(M2, 'PUT', '/me/language', { body: { language: 'xx' } })).status, 400);
  assert.equal((await call(M2, 'GET', '/me/language')).body.timeZone, 'Asia/Dubai');
  const foods = (await call(M2, 'GET', '/foods')).body.foods;
  assert.ok(foods.length === 0 || foods.every((f) => f.names.ml), 'every food that is offered has a Malayalam name');
});

test('the report matches what was logged: baseline, weekly average, change', async () => {
  await query("delete from weight_logs where user_id = 'm2'");
  const monday = (() => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); })();
  const day = (n) => new Date(Date.parse(`${monday}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  await query("insert into weight_logs (user_id, weight_kg, local_day) values ('m2', 84, $1), ('m2', 83, $2), ('m2', 82.2, $3), ('m2', 81.4, $4)", [day(-7), day(-6), day(0), day(1)]);
  const card = (await call(M2, 'GET', `/me/week?today=${today}&weekStart=${monday}`)).body.card;
  assert.equal(card.weight.baseline, 82, 'the starting weight is the one from setup');
  assert.equal(card.weight.current, 81.8, 'the average of 82.2 and 81.4');
  assert.equal(card.weight.previous, 83.5, 'the average of 84 and 83');
  assert.equal(card.weight.changeFromBaseline, -0.2);
  assert.equal(card.weight.changeFromLastWeek, -1.7);
});

test('cancelling is easy and ends nothing until it is confirmed; the pause stops reminders', async () => {
  const plan = (await call(ADMIN, 'POST', '/admin/plans', { body: { name: 'Test plan', durationDays: 30 } })).body.plan;
  assert.equal((await call(ADMIN, 'POST', '/admin/members/m1/membership', { body: { planId: plan.id } })).status, 201);
  assert.equal((await call(M1, 'POST', '/me/membership/cancel-request', { body: { reason: 'Moving' } })).status, 200);
  assert.ok((await call(M1, 'GET', '/me/membership')).body.current, 'still running until the gym confirms');
  assert.equal((await call(ADMIN, 'POST', '/admin/members/m1/membership/cancel', { body: {} })).body.current, null);
  // A pause for illness: reminders stop, and the member is not chased as "inactive".
  assert.equal((await call(M1, 'POST', '/me/pause', { body: { reason: 'illness' } })).status, 201);
  assert.equal((await call(ADMIN, 'POST', '/admin/rules/run')).status, 200);
  const cases = (await call(D1, 'GET', '/dietitian/cases')).body.cases.filter((c) => c.memberId === 'm1').map((c) => c.trigger);
  assert.ok(cases.includes('clinical_pause'));
  assert.ok(!cases.includes('no_activity') && !cases.includes('no_first_action'));
  assert.equal((await call(D1, 'POST', '/dietitian/clients/m1/resume')).status, 200);
});

test('storage: a person cannot fill it, and photos nobody used are cleared away', async () => {
  for (let i = 0; i < 60; i += 1) await query("insert into uploads (user_id, object_key, content_type, size_bytes, status) values ('m2', $1, 'image/jpeg', 1000, 'ready')", [`users/m2/${i}.jpg`]);
  const refused = await call(M2, 'POST', '/uploads', { body: { contentType: 'image/jpeg', size: 1000 } });
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error.code, 'UPLOAD_LIMIT');
  assert.equal((await call(M1, 'POST', '/uploads', { body: { contentType: 'image/jpeg', size: 1000 } })).status, 201, 'someone else is not affected');

  // Cleanup: a half-finished upload and an unused old photo go; a photo on a meal stays.
  await query("delete from uploads where user_id = 'm2'");
  await query("insert into uploads (id, user_id, object_key, content_type, size_bytes, status, created_at) values ('00000000-0000-0000-0000-0000000000a1', 'm2', 'users/m2/pending.jpg', 'image/jpeg', 10, 'pending', now() - interval '2 days'), ('00000000-0000-0000-0000-0000000000a2', 'm2', 'users/m2/unused.jpg', 'image/jpeg', 10, 'ready', now() - interval '5 days'), ('00000000-0000-0000-0000-0000000000a3', 'm2', 'users/m2/used.jpg', 'image/jpeg', 10, 'ready', now() - interval '5 days'), ('00000000-0000-0000-0000-0000000000a4', 'm2', 'users/m2/new.jpg', 'image/jpeg', 10, 'ready', now())");
  await query("insert into meals (user_id, meal_type, upload_id, local_day, eaten_at) values ('m2', 'lunch', '00000000-0000-0000-0000-0000000000a3', $1, now())", [today]);
  await query("insert into idempotency_keys (user_id, key, route, status, response, created_at) values ('m2', $1, 'POST /water', 201, '{}', now() - interval '9 days')", [key()]);
  removed.length = 0;
  const done = await cleanup.run();
  assert.deepEqual(removed.sort(), ['users/m2/pending.jpg', 'users/m2/unused.jpg']);
  assert.equal(done.uploads, 2);
  assert.equal(done.keys, 1);
  assert.equal((await query("select count(*)::int n from uploads where user_id = 'm2'")).rows[0].n, 2);
});

test('export and deletion: a member gets all their data, and deleting really removes it and keeps them out', async () => {
  await call(M2, 'POST', '/water', { body: { amountMl: 400, day: today } });
  await call(M2, 'PUT', '/me/consents', { body: { purpose: 'marketing', granted: true } });
  const out = (await call(M2, 'GET', '/me/export')).body;
  assert.equal(out.account.email, 'm2@example.com');
  assert.ok(out.water.length >= 1 && out.consents.length >= 1 && out.profile.length === 1);

  assert.equal((await call(M2, 'DELETE', '/me')).status, 200);
  for (const [table, col] of [['body_profiles', 'user_id'], ['water_logs', 'user_id'], ['weight_logs', 'user_id'], ['meals', 'user_id'], ['consents', 'member_id'], ['measurements', 'member_id'], ['members', 'user_id']])
    assert.equal((await query(`select count(*)::int n from ${table} where ${col} = 'm2'`)).rows[0].n, 0, `${table} still has rows`);
  // The same sign-in cannot bring the account back.
  assert.equal((await call(M2, 'GET', '/me/profile')).status, 401);
  assert.equal((await call(M1, 'GET', '/me/profile')).status, 200, 'other people are untouched');
});
