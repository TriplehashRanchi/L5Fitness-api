/** Health screening and clinical pauses. Disposable schema, like coaching.test.js. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `clin_test_${process.pid}_${Date.now()}`;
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
stub('../models/notification.model', {
  create: async (n) => { sent.push(n); return { id: String(sent.length) }; },
  tokensFor: async () => [],
  recordResult: async () => {},
});
const admin = require('../models/admin.model');
const profile = require('../controllers/profile.controller');
const clinical = require('../controllers/clinical.controller');
const diet = require('../controllers/diet.controller');
const fitness = require('../controllers/fitness.controller');
const notifyMember = require('../services/notify-member');
const today = new Date().toISOString().slice(0, 10);

function req(id, { role = 'dietitian', member = 'm1', body = {}, query = {} } = {}) {
  return { user: { id, name: id }, staff: { role }, params: { id: member }, query: { day: today, today, weekStart: today, ...query }, body };
}
async function invoke(fn, request) {
  let data; let status = 200;
  const response = { json: (v) => { data = v; }, status: (v) => { status = v; return response; }, end: () => {} };
  await fn(request, response);
  return { data, status };
}
const form = (extra = {}) => ({ day: today, goal: 'maintain', sex: 'female', birthDate: '1990-05-05', heightCm: 165, weightKg: 62, targetWeightKg: 62,
  activityLevel: 'light', dietType: 'vegetarian', shareWithDietitian: true, ...extra });
const settle = () => new Promise((r) => setTimeout(r, 50));

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, role] of [['m1', 'member'], ['m2', 'member'], ['d1', 'dietitian'], ['d2', 'dietitian']])
    await query('insert into members (user_id,name,email,role) values ($1,$1,$1,$2)', [id, role]);
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('screening answers are optional, validated and flag a review', async () => {
  // No screening fields: all unknown, nothing to review.
  let saved = (await invoke(profile.saveProfile, req('m1', { role: 'member', body: form() }))).data.profile;
  assert.equal(saved.takesMedication, null);
  assert.deepEqual(saved.reviewReasons, []);

  await assert.rejects(invoke(profile.saveProfile, req('m1', { role: 'member', body: form({ hasInjury: 'yes' }) })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(profile.saveProfile, req('m1', { role: 'member', body: form({ pregnancyStatus: 'maybe' }) })), { code: 'INVALID_VALUE' });

  saved = (await invoke(profile.saveProfile, req('m1', { role: 'member', body: form({
    takesMedication: false, pregnancyStatus: 'pregnant', hasInjury: true, injuryNotes: 'left knee', hasRestriction: false, restrictionNotes: 'ignored' }) }))).data.profile;
  assert.equal(saved.pregnancyStatus, 'pregnant');
  assert.equal(saved.injuryNotes, 'left knee');
  assert.equal(saved.restrictionNotes, null, 'notes only count with a yes');
  assert.deepEqual(saved.reviewReasons, ['Pregnant', 'Injury']);

  // Men are not asked about pregnancy.
  const man = (await invoke(profile.saveProfile, req('m2', { role: 'member', body: form({ sex: 'male', pregnancyStatus: 'pregnant' }) }))).data.profile;
  assert.equal(man.pregnancyStatus, null);
});

test('a dietitian reviews the answers; changing them asks again; an older app keeps them', async () => {
  await admin.setAssignment('m1', 'd1', 'local-admin');
  await query("update client_assignments set accepted_at = now() where member_id = 'm1'");

  await assert.rejects(invoke(clinical.reviewScreening, req('d2')), { code: 'CLIENT_NOT_FOUND' });
  const reviewed = (await invoke(clinical.reviewScreening, req('d1'))).data.profile;
  assert.deepEqual(reviewed.reviewReasons, []);
  assert.ok(reviewed.screeningReviewedAt);

  // Same answers saved again: still reviewed.
  let again = (await invoke(profile.saveProfile, req('m1', { role: 'member', body: form({ pregnancyStatus: 'pregnant', hasInjury: true, injuryNotes: 'left knee', takesMedication: false, hasRestriction: false }) }))).data.profile;
  assert.deepEqual(again.reviewReasons, []);
  // A request without screening fields (older app) changes nothing.
  again = (await invoke(profile.saveProfile, req('m1', { role: 'member', body: form({ weightKg: 61 }) }))).data.profile;
  assert.equal(again.pregnancyStatus, 'pregnant');
  assert.deepEqual(again.reviewReasons, []);
  // A changed answer needs a new look.
  again = (await invoke(profile.saveProfile, req('m1', { role: 'member', body: form({ pregnancyStatus: 'pregnant', hasInjury: true, injuryNotes: 'both knees', takesMedication: false, hasRestriction: false }) }))).data.profile;
  assert.deepEqual(again.reviewReasons, ['Pregnant', 'Injury']);

  const list = (await invoke(diet.listClients, req('d1'))).data.clients.find((c) => c.id === 'm1');
  assert.equal(list.needsReview, true);
});

test('pause: member starts, asks to restart, only staff resume; reminders stop meanwhile', async () => {
  assert.equal((await invoke(clinical.mine, req('m1', { role: 'member' }))).data.pause, null);
  await assert.rejects(invoke(clinical.startMine, req('m1', { role: 'member', body: { reason: 'flu' } })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(clinical.requestRestart, req('m1', { role: 'member' })), { code: 'NOT_PAUSED' });
  await assert.rejects(invoke(clinical.startMine, req('d1', { role: 'dietitian' })), { code: 'FORBIDDEN' });

  sent.length = 0;
  const started = await invoke(clinical.startMine, req('m1', { role: 'member', body: { reason: 'illness', note: 'fever' } }));
  assert.equal(started.status, 201);
  assert.equal(started.data.pause.status, 'paused');
  // Pausing twice keeps the one open pause.
  const twice = await invoke(clinical.startMine, req('m1', { role: 'member', body: { reason: 'injury' } }));
  assert.equal(twice.data.pause.id, started.data.pause.id);
  await settle();
  assert.equal(sent.filter((n) => n.title.includes('paused')).length, 1, 'the dietitian hears once');

  assert.equal((await invoke(fitness.home, req('m1', { role: 'member' }))).data.pause.reason, 'illness');
  assert.equal((await invoke(diet.clientDetail, req('d1'))).data.pause.status, 'paused');

  // Plan nudges are held back; the member's own chat and pause notices are not.
  sent.length = 0;
  notifyMember.dietUpdated('m1', { id: 'd1', name: 'd1' });
  notifyMember.trainingUpdated('m1', { id: 'd1', name: 'd1' }, 'Legs');
  notifyMember.targetsUpdated('m1', { id: 'd1', name: 'd1' });
  await settle();
  assert.equal(sent.length, 0);

  const asked = await invoke(clinical.requestRestart, req('m1', { role: 'member' }));
  assert.equal(asked.data.pause.status, 'restart_requested');
  await assert.rejects(invoke(clinical.resumeClient, req('d2')), { code: 'CLIENT_NOT_FOUND' });
  assert.equal((await invoke(diet.clientDetail, req('d1'))).data.pause.status, 'restart_requested');
  assert.equal((await invoke(diet.listClients, req('d1'))).data.clients.find((c) => c.id === 'm1').pauseStatus, 'restart_requested');

  await invoke(clinical.resumeClient, req('d1'));
  assert.equal((await invoke(clinical.mine, req('m1', { role: 'member' }))).data.pause, null);
  await assert.rejects(invoke(clinical.resumeClient, req('d1')), { code: 'NOT_PAUSED' });

  sent.length = 0;
  notifyMember.targetsUpdated('m1', { id: 'd1', name: 'd1' });
  await settle();
  assert.equal(sent.length, 1, 'reminders flow again after the restart');
});

test('a dietitian can pause a client, and the pause history is kept', async () => {
  await assert.rejects(invoke(clinical.pauseClient, req('d2', { body: { reason: 'clinician' } })), { code: 'CLIENT_NOT_FOUND' });
  await invoke(clinical.pauseClient, req('d1', { body: { reason: 'clinician', note: 'doctor said rest' } }));
  assert.equal((await invoke(clinical.mine, req('m1', { role: 'member' }))).data.pause.reason, 'clinician');
  await invoke(clinical.resumeClient, req('d1'));
  const { rows } = await query("select status from health_pauses where member_id = 'm1' order by started_at");
  assert.deepEqual(rows.map((r) => r.status), ['resumed', 'resumed']);
});
