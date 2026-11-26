/** The rules engine, cases and the lifecycle. Disposable schema, like coaching.test.js. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `case_test_${process.pid}_${Date.now()}`;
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
const caseController = require('../controllers/case.controller');
const diet = require('../controllers/diet.controller');
const rules = require('../services/rules');
const cases = require('../models/case.model');
const today = new Date().toISOString().slice(0, 10);
const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
const dayAgo = (days) => ago(days).slice(0, 10);

function req(id, { role = 'dietitian', member = 'm1', caseId, body = {}, query = {} } = {}) {
  return { user: { id, name: id }, staff: { role }, params: { id: caseId ?? member }, query: { day: today, today, ...query }, body };
}
async function invoke(fn, request) {
  let data; let status = 200;
  const response = { json: (v) => { data = v; }, status: (v) => { status = v; return response; }, set: () => response, end: () => {} };
  await fn(request, response);
  return { data, status };
}
const form = (extra = {}) => ({ day: today, goal: 'lose', sex: 'male', birthDate: '1990-05-05', heightCm: 175, weightKg: 80, targetWeightKg: 72,
  activityLevel: 'light', dietType: 'vegetarian', shareWithDietitian: true, ...extra });
const open = async (member = 'm1') => (await cases.list({ memberId: member, state: 'active' })).map((c) => c.trigger).sort();
const reset = async () => {
  await query("delete from cases where member_id = 'm1'");
  await query("delete from water_logs where user_id = 'm1'");
  // Only the weight they gave at setup, three days ago.
  await query("delete from weight_logs where user_id = 'm1'");
  await query("insert into weight_logs (user_id, weight_kg, local_day, created_at) values ('m1', 80, $1, now() - interval '3 days')", [dayAgo(3)]);
  await query("delete from diet_items where member_id = 'm1'");
  await query("delete from health_pauses where member_id = 'm1'");
  await query("update body_profiles set screening_reviewed_at = null, takes_medication = null where user_id = 'm1'");
  await query("update client_assignments set accepted_at = now() - interval '2 days' where member_id = 'm1'");
  await query("update body_profiles set completed_at = now() - interval '3 days' where user_id = 'm1'");
};
const water = (daysAgo) => query("insert into water_logs (user_id, amount_ml, local_day, created_at) values ('m1', 250, $1, $2)", [dayAgo(daysAgo), ago(daysAgo)]);

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, role] of [['m1', 'member'], ['m2', 'member'], ['d1', 'dietitian'], ['d2', 'dietitian']])
    await query('insert into members (user_id,name,email,role) values ($1,$1,$1,$2)', [id, role]);
  await invoke(profile.saveProfile, req('m1', { role: 'member', body: form() }));
  await admin.setAssignment('m1', 'd1', 'local-admin');
  await query("update client_assignments set accepted_at = now() where member_id = 'm1'");
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('business days skip the weekend', () => {
  assert.equal(rules.addBusinessDays(new Date('2026-11-27T10:00:00Z'), 1).toISOString(), '2026-11-30T10:00:00.000Z'); // Friday -> Monday
  assert.equal(rules.addBusinessDays(new Date('2026-11-25T10:00:00Z'), 1).toISOString(), '2026-11-26T10:00:00.000Z');
});

test('no first action opens one case, never a duplicate, and closes itself once they act', async () => {
  await reset();
  const first = await rules.evaluate({ memberId: 'm1' });
  assert.deepEqual(await open(), ['no_first_action']);
  assert.equal(first.opened, 1);
  const again = await rules.evaluate({ memberId: 'm1' });
  assert.equal(again.opened, 0, 'the same reason is not opened twice');
  const c = (await cases.list({ memberId: 'm1' }))[0];
  assert.equal(c.ownerId, 'd1');
  assert.equal(c.status, 'assigned');
  assert.equal(c.severity, 'low');

  await water(0);
  const done = await rules.evaluate({ memberId: 'm1' });
  assert.equal(done.closed, 1);
  assert.deepEqual(await open(), []);
  const resolved = (await cases.list({ memberId: 'm1', state: 'resolved' }))[0];
  assert.equal(resolved.outcome, 'condition_cleared');
});

test('3 quiet days, under half the plan and no weight progress each open their own case', async () => {
  await reset();
  await water(4);
  // Six planned items in the last 6 days, one done.
  for (let i = 1; i <= 6; i += 1) await query("insert into diet_items (member_id, plan_day, meal_slot, title, created_by) values ('m1', $1, 'lunch', 'dal', 'd1')", [dayAgo(i)]);
  await query("insert into diet_completions (item_id, member_id, completed_at) select id, 'm1', now() - interval '5 days' from diet_items where member_id = 'm1' limit 1");
  // Weighed in 18 days ago and again 4 days ago, same weight, while trying to lose.
  await query("insert into weight_logs (user_id, weight_kg, local_day, created_at) values ('m1', 80, $1, $2), ('m1', 80, $3, $4)", [dayAgo(18), ago(18), dayAgo(4), ago(4)]);
  await rules.evaluate({ memberId: 'm1' });
  const got = await open();
  assert.ok(got.includes('no_activity'));
  assert.ok(got.includes('low_adherence'));
  assert.ok(got.includes('no_progress'));
  assert.ok(!got.includes('no_agreed_action'), 'the 3-day case replaces the 2-day one');
  const lifecycle = (await query("select state from member_lifecycle where member_id = 'm1'")).rows[0].state;
  assert.equal(lifecycle, 'at_risk');

  // They come back and do the plan: everything closes and the stage reads reactivated.
  await water(0);
  await query("insert into diet_completions (item_id, member_id) select id, 'm1' from diet_items where member_id = 'm1' on conflict do nothing");
  await query("delete from weight_logs where user_id = 'm1' and local_day = $1", [dayAgo(18)]);
  await query("delete from member_lifecycle where false");
  await rules.evaluate({ memberId: 'm1' });
  assert.deepEqual(await open(), []);
  assert.equal((await query("select state from member_lifecycle where member_id = 'm1'")).rows[0].state, 'reactivated');
});

test('a pause keeps only the clinical case, and restarting closes it', async () => {
  await reset();
  await water(5);
  await invoke(clinical.startMine, req('m1', { role: 'member', body: { reason: 'illness' } }));
  await rules.evaluate({ memberId: 'm1' });
  assert.deepEqual(await open(), ['clinical_pause'], 'an illness is not chased as "no activity"');
  assert.equal((await query("select state from member_lifecycle where member_id = 'm1'")).rows[0].state, 'paused');

  const c = (await cases.list({ memberId: 'm1' }))[0];
  assert.equal(c.severity, 'high');
  await assert.rejects(invoke(caseController.act, req('d1', { caseId: c.id, body: { action: 'resolve', outcome: 'other' } })), { code: 'CASE_AUTOMATIC' });

  await invoke(clinical.resumeClient, req('d1'));
  await rules.evaluate({ memberId: 'm1' });
  assert.ok(!(await open()).includes('clinical_pause'));
});

test('health answers to review open a case that closes when they are reviewed', async () => {
  await reset();
  await water(0);
  await invoke(profile.saveProfile, req('m1', { role: 'member', body: form({ takesMedication: true }) }));
  await rules.evaluate({ memberId: 'm1' });
  assert.deepEqual(await open(), ['health_review']);
  await invoke(clinical.reviewScreening, req('d1'));
  await rules.evaluate({ memberId: 'm1' });
  assert.deepEqual(await open(), []);
});

test('working a case: contact needs a channel and words, waiting needs a date, the log keeps everything', async () => {
  await reset();
  await rules.evaluate({ memberId: 'm1' });
  const c = (await cases.list({ memberId: 'm1' }))[0];
  const act = (user, body, role = 'dietitian') => invoke(caseController.act, req(user, { role, caseId: c.id, body }));

  await assert.rejects(act('d2', { action: 'note', body: 'hi' }), { code: 'CASE_NOT_FOUND' });
  await assert.rejects(act('d1', { action: 'contacted', body: 'spoke' }), { code: 'INVALID_VALUE' });
  await assert.rejects(act('d1', { action: 'contacted', channel: 'call' }), { code: 'INVALID_VALUE' });
  await assert.rejects(act('d1', { action: 'waiting' }), { code: 'INVALID_DATE' });
  await assert.rejects(act('d1', { action: 'assign', ownerId: 'd2' }), { code: 'FORBIDDEN' });

  const next = dayAgo(-3);
  const contacted = (await act('d1', { action: 'contacted', channel: 'call', body: 'Was travelling, will restart Monday', followUpOn: next })).data;
  assert.equal(contacted.case.status, 'contacted');
  assert.equal(contacted.case.followUpOn, next);
  assert.ok(contacted.case.firstContactAt);
  await act('d1', { action: 'waiting', followUpOn: next });
  await act('d1', { action: 'note', body: 'Asked for a lighter plan' });
  const handed = (await act('local-admin', { action: 'assign', ownerId: 'd2' }, 'admin')).data;
  assert.equal(handed.case.ownerId, 'd2');
  await assert.rejects(act('d1', { action: 'note', body: 'mine?' }), { code: 'CASE_NOT_FOUND' });

  await assert.rejects(act('d2', { action: 'resolve', outcome: 'cured' }), { code: 'INVALID_VALUE' });
  const ended = (await act('d2', { action: 'resolve', outcome: 'back_on_track', body: 'Doing the plan again' })).data;
  assert.equal(ended.case.status, 'resolved');
  assert.deepEqual(ended.events.map((e) => e.kind), ['opened', 'contacted', 'waiting', 'note', 'assigned', 'resolved']);
  await assert.rejects(act('d2', { action: 'note', body: 'late' }), { code: 'CASE_CLOSED' });
  await query("update cases set owner_id = 'd1' where id = $1", [c.id]);
});

test('cases nobody touched in time escalate; the one-business-day measure counts contact in time', async () => {
  await reset();
  await rules.evaluate({ memberId: 'm1' });
  const c = (await cases.list({ memberId: 'm1' }))[0];
  await query("update cases set due_at = now() - interval '3 days' where id = $1", [c.id]);
  const r = await rules.evaluate({ memberId: 'm1' });
  assert.equal(r.escalated, 1);
  assert.equal((await cases.get(c.id)).status, 'escalated');
  const stats = await cases.stats({});
  assert.equal(stats.overdue, 1);
  assert.equal(stats.escalated, 1);
  assert.equal(stats.slaPercent, 0);

  // A reply in time counts for the measure.
  await query("update cases set first_contact_at = due_at - interval '1 hour' where id = $1", [c.id]);
  assert.equal((await cases.stats({})).slaPercent, 100);
});

test('a dietitian sees only their own queue; a coach can override the stage with a reason', async () => {
  await reset();
  await rules.evaluate({ memberId: 'm1' });
  assert.equal((await invoke(caseController.list, req('d1', { query: {} }))).data.cases.length, 1);
  assert.equal((await invoke(caseController.list, req('d2', { query: {} }))).data.cases.length, 0);
  assert.equal((await invoke(caseController.list, req('local-admin', { role: 'admin', query: {} }))).data.cases.length, 1);

  await assert.rejects(invoke(caseController.setLifecycle, req('d2', { body: { state: 'active', reason: 'doing fine' } })), { code: 'CLIENT_NOT_FOUND' });
  await assert.rejects(invoke(caseController.setLifecycle, req('d1', { body: { state: 'active', reason: 'no' } })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(caseController.setLifecycle, req('d1', { body: { state: 'flying', reason: 'because I say so' } })), { code: 'INVALID_VALUE' });
  const set = (await invoke(caseController.setLifecycle, req('d1', { body: { state: 'maintenance', reason: 'Reached the goal weight in person', days: 7 } }))).data.lifecycle;
  assert.equal(set.state, 'maintenance');
  assert.equal(set.override.reason, 'Reached the goal weight in person');

  // The rules keep their own answer underneath, and the override shows on the client's page and in the list.
  await rules.evaluate({ memberId: 'm1' });
  const detail = (await invoke(diet.clientDetail, req('d1'))).data;
  assert.equal(detail.lifecycle.state, 'maintenance');
  assert.notEqual(detail.lifecycle.auto, 'maintenance');
  assert.equal((await invoke(diet.listClients, req('d1'))).data.clients.find((x) => x.id === 'm1').lifecycle, 'maintenance');
  const cleared = (await invoke(caseController.clearLifecycle, req('d1'))).data.lifecycle;
  assert.equal(cleared.override, null);
});

test('very old quiet members are "churned", not chased with cases', async () => {
  await reset();
  await query("update client_assignments set accepted_at = now() - interval '90 days' where member_id = 'm1'");
  await query("update body_profiles set completed_at = now() - interval '90 days' where user_id = 'm1'");
  await query("update weight_logs set created_at = now() - interval '90 days' where user_id = 'm1'");
  await query("delete from member_lifecycle where member_id = 'm1'");
  await rules.evaluate({ memberId: 'm1' });
  assert.deepEqual(await open(), []);
  assert.equal((await query("select state from member_lifecycle where member_id = 'm1'")).rows[0].state, 'churned');
});
