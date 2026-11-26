/** Consent, export, the access log, admin two-step codes and the gym-day windows. Disposable schema. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `priv_test_${process.pid}_${Date.now()}`;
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
stub('../models/notification.model', { create: async () => ({ id: '1' }), tokensFor: async () => [], recordResult: async () => {} });
const admin = require('../models/admin.model');
const profile = require('../controllers/profile.controller');
const privacy = require('../controllers/privacy.controller');
const diet = require('../controllers/diet.controller');
const coach = require('../controllers/coach.controller');
const clinical = require('../controllers/clinical.controller');
const members = require('../models/member.model');
const { auditMember } = require('../middleware/audit');
const today = new Date().toISOString().slice(0, 10);

function req(id, { role = 'dietitian', member = 'm1', body = {}, query = {} } = {}) {
  return { user: { id, name: id }, staff: { role }, params: { id: member }, query: { day: today, today, weekStart: today, ...query }, body };
}
async function invoke(fn, request) {
  let data; let status = 200;
  const response = { json: (v) => { data = v; }, status: (v) => { status = v; return response; }, set: () => response, end: () => {} };
  await fn(request, response);
  return { data, status };
}
const form = (extra = {}) => ({ day: today, goal: 'maintain', sex: 'male', birthDate: '1990-05-05', heightCm: 175, weightKg: 70, targetWeightKg: 70,
  activityLevel: 'light', dietType: 'vegetarian', shareWithDietitian: true, medicalNotes: 'asthma', ...extra });
const settle = () => new Promise((r) => setTimeout(r, 60));

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, role] of [['m1', 'member'], ['d1', 'dietitian'], ['d2', 'dietitian']])
    await query('insert into members (user_id,name,email,role) values ($1,$1,$1,$2)', [id, role]);
  await invoke(profile.saveProfile, req('m1', { role: 'member', body: form({ takesMedication: true }) }));
  await admin.setAssignment('m1', 'd1', 'local-admin');
  await query("update client_assignments set accepted_at = now() where member_id = 'm1'");
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('consents: never asked is unknown, every change is kept, saying the same thing twice is not a change', async () => {
  let c = (await invoke(privacy.myConsents, req('m1', { role: 'member' }))).data;
  assert.equal(c.consents.wearables, null);
  await assert.rejects(invoke(privacy.setConsent, req('m1', { role: 'member', body: { purpose: 'selling', granted: true } })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(privacy.setConsent, req('m1', { role: 'member', body: { purpose: 'wearables', granted: 'yes' } })), { code: 'INVALID_VALUE' });
  await invoke(privacy.setConsent, req('m1', { role: 'member', body: { purpose: 'marketing', granted: true } }));
  await invoke(privacy.setConsent, req('m1', { role: 'member', body: { purpose: 'marketing', granted: true } }));
  await invoke(privacy.setConsent, req('m1', { role: 'member', body: { purpose: 'marketing', granted: false } }));
  c = (await invoke(privacy.myConsents, req('m1', { role: 'member' }))).data;
  assert.equal(c.consents.marketing.granted, false);
  assert.equal((await query("select count(*)::int n from consents where member_id='m1' and purpose='marketing'")).rows[0].n, 2);
});

test('taking back wearables stops step sync; taking back health data hides it from staff and the export keeps it', async () => {
  await invoke(coach.saveSteps, req('m1', { role: 'member', body: { entries: [{ day: today, steps: 1000 }] } }));
  await invoke(privacy.setConsent, req('m1', { role: 'member', body: { purpose: 'wearables', granted: false } }));
  await assert.rejects(invoke(coach.saveSteps, req('m1', { role: 'member', body: { entries: [{ day: today, steps: 2000 }] } })), { code: 'CONSENT_WITHDRAWN' });
  await invoke(privacy.setConsent, req('m1', { role: 'member', body: { purpose: 'wearables', granted: true } }));
  await invoke(coach.saveSteps, req('m1', { role: 'member', body: { entries: [{ day: today, steps: 3000 }] } }));

  let detail = (await invoke(diet.clientDetail, req('d1'))).data;
  assert.equal(detail.profile.medicalNotes, 'asthma');
  assert.equal(detail.healthWithheld, false);
  await invoke(privacy.setConsent, req('m1', { role: 'member', body: { purpose: 'health_data', granted: false } }));
  detail = (await invoke(diet.clientDetail, req('d1'))).data;
  assert.equal(detail.healthWithheld, true);
  assert.equal(detail.profile.medicalNotes, null);
  assert.equal(detail.profile.takesMedication, null);
  assert.deepEqual(detail.profile.reviewReasons, []);

  const mine = (await invoke(privacy.exportMine, req('m1', { role: 'member' }))).data;
  assert.equal(mine.profile[0].medical_notes, 'asthma', 'the member always gets their own data');
  assert.equal(mine.steps.length, 1);
  assert.equal(mine.consents.length >= 4, true);
  await assert.rejects(invoke(privacy.exportMine, req('m1', { role: 'member' })), { code: 'TOO_MANY_ATTEMPTS' });
});

test('the access log records staff looks and changes, once per quiet period for reads', async () => {
  await query('delete from access_log');
  const run = async (user, method, path) => {
    const r = { ...req(user), method, path };
    let finish; const res = { statusCode: 200, on: (e, f) => { finish = f; } };
    auditMember('client')(r, res, () => {});
    finish();
    await settle();
  };
  await run('d1', 'GET', '/');
  await run('d1', 'GET', '/');                // the same look again: still one row
  await run('d1', 'GET', '/plan');
  await run('d1', 'POST', '/plan');
  await run('d1', 'POST', '/plan');           // changes are always recorded
  const rows = (await invoke(privacy.accessLogList, { query: {}, user: { id: 'local-admin' } })).data.entries;
  assert.equal(rows.length, 4);
  assert.equal(rows.find((r) => r.action === 'GET client').memberName, 'm1');
  assert.equal(rows.filter((r) => r.action === 'POST client/plan').length, 2);
  const failed = { ...req('d2'), method: 'GET', path: '/' };
  let finish; auditMember('client')(failed, { statusCode: 404, on: (e, f) => { finish = f; } }, () => {}); finish(); await settle();
  assert.equal((await invoke(privacy.accessLogList, { query: {}, user: {} })).data.entries.length, 4, 'a refused request is not an access');
  const page = (await invoke(privacy.accessLogList, { query: { limit: '2', actor: 'd1' }, user: {} })).data;
  assert.equal(page.entries.length, 2);
  assert.ok(page.next);
});

test('admin two-step code (RFC 6238) and the gym-day windows', async () => {
  const totp = require('../services/totp');
  const secret = totp.newSecret();
  assert.equal(totp.verify(secret, totp.codeAt(secret, Math.floor(Date.now() / 30_000))), true);
  assert.equal(totp.verify(secret, '000000'), totp.codeAt(secret, Math.floor(Date.now() / 30_000)) === '000000' || totp.codeAt(secret, Math.floor(Date.now() / 30_000) - 1) === '000000' || totp.codeAt(secret, Math.floor(Date.now() / 30_000) + 1) === '000000');
  assert.equal(totp.verify(secret, 'abcdef'), false);
  assert.equal(totp.verify(secret, undefined), false);

  // The seven-day windows use the gym's date. A plan item for the gym's today must count.
  const { rows } = await query("select (now() at time zone 'Asia/Kolkata')::date::text as d");
  await query("insert into diet_items (member_id, plan_day, meal_slot, title, created_by) values ('m1', $1, 'lunch', 'dal', 'd1')", [rows[0].d]);
  assert.equal((await diet.__adherenceForTest?.('m1')) ?? (await require('../models/diet.model').adherence('m1')).planned, 1);
  assert.equal((await members.listClients({})).find((c) => c.id === 'm1').planned7, 1);
});
