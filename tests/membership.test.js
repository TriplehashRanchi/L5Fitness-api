/** Plans, memberships, renewals and the pilot metrics. Disposable schema. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `mem_test_${process.pid}_${Date.now()}`;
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
const mc = require('../controllers/membership.controller');
const clinical = require('../controllers/clinical.controller');
const diet = require('../controllers/diet.controller');
const rules = require('../services/rules');
const cases = require('../models/case.model');
const metrics = require('../services/metrics');
const { addDays } = require('../controllers/validate');

const today = new Date().toISOString().slice(0, 10);
const gymToday = async () => (await query("select (now() at time zone 'Asia/Kolkata')::date::text d")).rows[0].d;

function req(id, { role = 'admin', member = 'm1', body = {}, query: q = {}, params = {} } = {}) {
  return { user: { id, name: id }, staff: { role }, params: { id: member, ...params }, query: { today, ...q }, body: { today, ...body } };
}
async function invoke(fn, request) {
  let data; let status = 200;
  const response = { json: (v) => { data = v; }, status: (v) => { status = v; return response; }, set: () => response, end: () => {} };
  await fn(request, response);
  return { data, status };
}
const form = (extra = {}) => ({ day: today, goal: 'lose', sex: 'male', birthDate: '1990-05-05', heightCm: 175, weightKg: 82, targetWeightKg: 72,
  activityLevel: 'light', dietType: 'vegetarian', shareWithDietitian: true, ...extra });
const settle = () => new Promise((r) => setTimeout(r, 60));
let plan90;

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, role] of [['m1', 'member'], ['d1', 'dietitian']]) await query('insert into members (user_id,name,email,role) values ($1,$1,$1,$2)', [id, role]);
  await invoke(profile.saveProfile, req('m1', { role: 'member', body: form() }));
  await admin.setAssignment('m1', 'd1', 'local-admin');
  await query("update client_assignments set accepted_at = now() - interval '20 days' where member_id = 'm1'");
  await query("update body_profiles set completed_at = now() - interval '20 days' where user_id = 'm1'");
  await query("insert into water_logs (user_id, amount_ml, local_day) values ('m1', 500, $1)", [today]);
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('plans are written by the admin and checked', async () => {
  await assert.rejects(invoke(mc.createPlan, req('local-admin', { body: { name: '', durationDays: 90 } })), { code: 'INVALID_NAME' });
  await assert.rejects(invoke(mc.createPlan, req('local-admin', { body: { name: 'X', durationDays: 0 } })), { code: 'INVALID_NUMBER' });
  await assert.rejects(invoke(mc.createPlan, req('local-admin', { body: { name: 'X', durationDays: 30, priceInr: -5 } })), { code: 'INVALID_NUMBER' });
  plan90 = (await invoke(mc.createPlan, req('local-admin', { body: { name: '90-day coaching', durationDays: 90, priceInr: 15000, inclusions: 'Weekly review, workouts', refundTerms: 'Within 7 days', pauseTerms: 'Health pauses add days' } }))).data.plan;
  assert.equal(plan90.durationDays, 90);
  const edited = (await invoke(mc.updatePlan, req('local-admin', { params: { id: plan90.id }, body: { name: '90-day coaching', durationDays: 90, priceInr: 16000, inclusions: 'Weekly review, workouts', refundTerms: 'Within 7 days', pauseTerms: 'Health pauses add days', active: true } }))).data.plan;
  assert.equal(edited.priceInr, 16000);
  await assert.rejects(invoke(mc.updatePlan, req('local-admin', { params: { id: '00000000-0000-0000-0000-000000000000' }, body: { name: 'X', durationDays: 5 } })), { code: 'PLAN_NOT_FOUND' });
});

test('a membership starts today, a renewal follows the day after, overlaps are refused', async () => {
  await assert.rejects(invoke(mc.assign, req('local-admin', { body: { planId: 'nope' } })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(mc.assign, req('local-admin', { member: 'd1', body: { planId: plan90.id } })), { code: 'MEMBER_NOT_FOUND' });
  const t = await gymToday();
  const first = (await invoke(mc.assign, req('local-admin', { body: { planId: plan90.id, note: 'Paid at the desk' } }))).data.membership;
  assert.equal(first.startsOn, t);
  assert.equal(first.endsOn, addDays(t, 89));
  assert.equal(first.daysLeft, 89);
  const renewal = (await invoke(mc.assign, req('local-admin', { body: { planId: plan90.id } }))).data.membership;
  assert.equal(renewal.startsOn, addDays(t, 90));
  await assert.rejects(invoke(mc.assign, req('local-admin', { body: { planId: plan90.id, startsOn: addDays(t, 10) } })), { code: 'OVERLAP' });

  const mine = (await invoke(mc.mine, req('m1', { role: 'member' }))).data;
  assert.equal(mine.current.planName, '90-day coaching');
  assert.equal(mine.next.startsOn, addDays(t, 90));
  assert.equal(mine.terms.refundTerms, 'Within 7 days', 'terms are shown to the member');

  const detail = (await invoke(diet.clientDetail, req('d1', { role: 'dietitian' }))).data;
  assert.equal(detail.membership.current.planName, '90-day coaching');
  assert.equal(detail.membership.current.price, undefined, 'the dietitian does not see prices');
  await query("delete from memberships where member_id = 'm1' and starts_on > $1", [t]);
});

test('a pause for health adds its days to the membership; a break for another reason does not', async () => {
  const t = await gymToday();
  const before = (await invoke(mc.mine, req('m1', { role: 'member' }))).data.current.endsOn;
  assert.equal(before, addDays(t, 89));
  await query("insert into health_pauses (member_id, reason, started_by, started_at) values ('m1', 'illness', 'm1', now() - interval '5 days')");
  await invoke(clinical.resumeClient, req('d1', { role: 'dietitian' }));
  let now = (await invoke(mc.mine, req('m1', { role: 'member' }))).data.current;
  assert.equal(now.endsOn, addDays(t, 94));
  assert.equal(now.pausedDays, 5);

  await query("insert into health_pauses (member_id, reason, started_by, started_at) values ('m1', 'other', 'm1', now() - interval '4 days')");
  await invoke(clinical.resumeClient, req('d1', { role: 'dietitian' }));
  now = (await invoke(mc.mine, req('m1', { role: 'member' }))).data.current;
  assert.equal(now.endsOn, addDays(t, 94), 'a break that is not for health does not extend it');
});

test('renewal_due opens two weeks before the end, never while unwell, and closes when they renew', async () => {
  const t = await gymToday();
  const open = async () => (await cases.list({ memberId: 'm1' })).map((c) => c.trigger);
  await rules.evaluate({ memberId: 'm1' });
  assert.ok(!(await open()).includes('renewal_due'), 'far from the end: nothing');

  await query("update memberships set ends_on = $1 where member_id = 'm1'", [addDays(t, 10)]);
  await rules.evaluate({ memberId: 'm1' });
  const c = (await cases.list({ memberId: 'm1' })).find((x) => x.trigger === 'renewal_due');
  assert.ok(c);
  assert.equal(c.severity, 'low');
  assert.equal(c.ownerId, 'd1');

  // The member is unwell: no sales conversation, whatever the date says.
  await query("insert into health_pauses (member_id, reason, started_by) values ('m1', 'illness', 'm1')");
  await rules.evaluate({ memberId: 'm1' });
  assert.ok(!(await open()).includes('renewal_due'));
  await query("delete from health_pauses where member_id = 'm1'");

  // Asking to cancel also stops the chasing.
  await rules.evaluate({ memberId: 'm1' });
  assert.ok((await open()).includes('renewal_due'));
  sent.length = 0;
  await invoke(mc.requestCancel, req('m1', { role: 'member', body: { reason: 'Moving abroad' } }));
  await settle();
  assert.ok(sent.some((n) => n.title.includes('asked to cancel')), 'the dietitian is told');
  await rules.evaluate({ memberId: 'm1' });
  assert.ok(!(await open()).includes('renewal_due'));
  assert.ok((await invoke(mc.mine, req('m1', { role: 'member' }))).data.current.cancelRequestedAt);
  await query("update memberships set cancel_requested_at = null, cancel_reason = null where member_id = 'm1'");

  // Renewing closes it.
  await invoke(mc.assign, req('local-admin', { body: { planId: plan90.id } }));
  await rules.evaluate({ memberId: 'm1' });
  assert.ok(!(await open()).includes('renewal_due'));
});

test('the renewals list shows what a sales person may see and only offers to people who are doing well and agreed', async () => {
  const t = await gymToday();
  await query("delete from memberships where member_id = 'm1' and starts_on > $1", [t]);
  await query("update memberships set ends_on = $1 where member_id = 'm1'", [addDays(t, 9)]);
  const row = async () => (await invoke(mc.renewals, req('local-admin', { query: { within: '30' } }))).data.renewals.find((r) => r.memberId === 'm1');

  let r = await row();
  assert.equal(r.daysLeft, 9);
  assert.equal(r.offer.eligible, false);
  assert.equal(r.offer.why, 'Has not agreed to offers');
  assert.equal(Object.keys(r).some((k) => /medical|health|screening|weight|pause|clinical/i.test(k)), false, 'no health data in the sales view');

  await query("insert into consents (member_id, purpose, version, granted) values ('m1', 'marketing', 'x', true)");
  r = await row();
  assert.equal(r.offer.eligible, false);
  assert.equal(r.offer.why, 'Not enough progress to show yet');

  // 10 of 10 planned meals ticked over the last four weeks, and they are active.
  for (let i = 1; i <= 10; i += 1) await query("insert into diet_items (member_id, plan_day, meal_slot, title, created_by) values ('m1', $1, 'lunch', 'dal', 'd1')", [addDays(t, -i)]);
  await query("insert into diet_completions (item_id, member_id) select id, 'm1' from diet_items where member_id = 'm1'");
  await rules.evaluate({ memberId: 'm1' });
  r = await row();
  assert.equal(r.planPercent, 100);
  assert.equal(r.offer.eligible, true);

  // Unwell: care comes first, and the reason does not say why.
  await query("insert into health_pauses (member_id, reason, started_by) values ('m1', 'illness', 'm1')");
  r = await row();
  assert.equal(r.offer.eligible, false);
  assert.equal(r.offer.why, 'Not now: care comes first');
  await query("delete from health_pauses where member_id = 'm1'");

  // The admin can cancel at once.
  const ended = (await invoke(mc.cancel, req('local-admin', { body: { reason: 'Left the city' } }))).data;
  assert.equal(ended.current, null);
  await assert.rejects(invoke(mc.cancel, req('local-admin', {})), { code: 'NO_MEMBERSHIP' });
});

test('the pilot measures use real counts and say nothing when there is nobody to measure', async () => {
  const m = await metrics.compute();
  assert.deepEqual(m.measures.map((x) => x.key), ['activation', 'adherence', 'd30', 'sla', 'coverage', 'renewal']);
  for (const x of m.measures) assert.ok(x.value === null || (x.value >= 0 && x.value <= 100), x.key);
  assert.equal(m.measures.find((x) => x.key === 'd30').value, null, 'nobody is old enough yet');
  assert.equal(m.measures.find((x) => x.key === 'adherence').value, 100);
  assert.equal(m.measures.find((x) => x.key === 'adherence').target, 70);
  assert.equal(m.cancellations90, 1);
  assert.ok(m.stages && typeof m.cases.open === 'number');
});
