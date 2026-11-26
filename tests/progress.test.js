/** Readings, check-ins, the weekly result card, agreed actions, summaries and quiet hours. Disposable schema. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `prog_test_${process.pid}_${Date.now()}`;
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
const admin = require('../models/admin.model');
const profile = require('../controllers/profile.controller');
const pc = require('../controllers/progress.controller');
const privacy = require('../controllers/privacy.controller');
const notifications = require('../models/notification.model');
const progress = require('../services/progress');
const { addDays } = require('../controllers/validate');

const today = new Date().toISOString().slice(0, 10);
const monday = progress.mondayOf(today);
const ago = (n) => addDays(today, -n);

function req(id, { role = 'dietitian', member = 'm1', body = {}, query = {}, params = {} } = {}) {
  return { user: { id, name: id }, staff: { role }, params: { id: member, ...params }, query: { today, ...query }, body: { today, ...body } };
}
async function invoke(fn, request) {
  let data; let status = 200; let sent; let headers = {};
  const response = { json: (v) => { data = v; }, status: (v) => { status = v; return response; }, set: (h) => { headers = h; return response; }, send: (b) => { sent = b; }, end: () => {} };
  await fn(request, response);
  return { data, status, sent, headers };
}
const form = (extra = {}) => ({ day: today, goal: 'lose', sex: 'male', birthDate: '1990-05-05', heightCm: 175, weightKg: 82, targetWeightKg: 72,
  activityLevel: 'light', dietType: 'vegetarian', shareWithDietitian: true, ...extra });

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, role] of [['m1', 'member'], ['d1', 'dietitian'], ['d2', 'dietitian']])
    await query('insert into members (user_id,name,email,role) values ($1,$1,$1,$2)', [id, role]);
  await invoke(profile.saveProfile, req('m1', { role: 'member', body: form() }));
  await admin.setAssignment('m1', 'd1', 'local-admin');
  await query("update client_assignments set accepted_at = now() - interval '40 days' where member_id = 'm1'");
  await query("update body_profiles set completed_at = now() - interval '40 days' where user_id = 'm1'");
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('readings are checked, kept with their unit and source, and locked once verified', async () => {
  const add = (body) => invoke(pc.addMine, req('m1', { role: 'member', body }));
  await assert.rejects(add({ kind: 'mood', value: 3, day: today }), { code: 'INVALID_VALUE' });
  await assert.rejects(add({ kind: 'waist_cm', value: 12, day: today }), { code: 'INVALID_NUMBER' });
  await assert.rejects(add({ kind: 'bp', value: 120, day: today }), { code: 'INVALID_NUMBER' });
  await assert.rejects(add({ kind: 'bp', value: 80, value2: 120, day: today }), { code: 'INVALID_NUMBER' });
  await assert.rejects(add({ kind: 'glucose', value: 100, context: 'whenever', day: today }), { code: 'INVALID_VALUE' });
  await assert.rejects(add({ kind: 'waist_cm', value: 90, day: addDays(today, 5) }), { code: 'INVALID_DATE' });

  const waist = (await add({ kind: 'waist_cm', value: 96.5, day: ago(30) })).data.measurement;
  assert.equal(waist.unit, 'cm');
  assert.equal(waist.origin, 'self');
  const bp = (await add({ kind: 'bp', value: 128, value2: 82, day: ago(2) })).data.measurement;
  assert.equal(bp.unit, 'mmHg');

  const edited = (await invoke(pc.updateMine, req('m1', { role: 'member', params: { mid: waist.id }, body: { kind: 'waist_cm', value: 95.5, day: ago(30) } }))).data.measurement;
  assert.equal(edited.value, 95.5);
  assert.equal(edited.edited, true);

  // The dietitian checks the blood pressure against the report: it can no longer be changed by the member.
  await assert.rejects(invoke(pc.verifyReading, req('d2', { params: { mid: bp.id } })), { code: 'CLIENT_NOT_FOUND' });
  const checked = (await invoke(pc.verifyReading, req('d1', { params: { mid: bp.id } }))).data.measurement;
  assert.equal(checked.origin, 'verified');
  await assert.rejects(invoke(pc.removeMine, req('m1', { role: 'member', params: { mid: bp.id } })), { code: 'ALREADY_VERIFIED' });
  await assert.rejects(invoke(pc.updateMine, req('m1', { role: 'member', params: { mid: bp.id }, body: { value: 118, value2: 76, day: today } })), { code: 'ALREADY_VERIFIED' });

  // A report typed in by the dietitian arrives already verified.
  const lab = (await invoke(pc.addForClient, req('d1', { body: { kind: 'hba1c', value: 5.9, day: ago(10), verified: true } }))).data.measurement;
  assert.equal(lab.origin, 'verified');

  // The member can take back health-data consent: staff then no longer see clinical readings, only the waist.
  await query("insert into consents (member_id, purpose, version, granted) values ('m1', 'health_data', 'x', false)");
  const staff = (await invoke(pc.clientMeasurements, req('d1'))).data;
  assert.equal(staff.clinicalWithheld, true);
  assert.deepEqual([...new Set(staff.measurements.map((m) => m.kind))], ['waist_cm']);
  assert.ok((await invoke(pc.myMeasurements, req('m1', { role: 'member' }))).data.measurements.some((m) => m.kind === 'bp'), 'the member still sees their own');
  await query("delete from consents where member_id = 'm1'");
});

test('the daily check-in is optional, partial and can be cleared', async () => {
  const save = (body) => invoke(pc.saveCheckin, req('m1', { role: 'member', params: { day: today }, body }));
  await assert.rejects(save({}), { code: 'INVALID_VALUE' });
  await assert.rejects(save({ energy: 7 }), { code: 'INVALID_NUMBER' });
  let c = (await save({ sleepHours: 6.5, energy: 3 })).data.checkin;
  assert.equal(c.sleepHours, 6.5);
  assert.equal(c.stress, null, 'unanswered is unknown');
  c = (await save({ stress: 4 })).data.checkin;
  assert.equal(c.energy, 3, 'earlier answers stay');
  c = (await save({ energy: null })).data.checkin;
  assert.equal(c.energy, null);
  assert.equal((await invoke(pc.myCheckins, req('m1', { role: 'member', query: { to: today } }))).data.checkins.length, 1);
});

test('agreed actions: set for this or a coming week, counted from the log, ticked by hand when custom', async () => {
  const set = (body, user = 'd1') => invoke(pc.setActions, req(user, { body }));
  await assert.rejects(set({ weekStart: addDays(monday, 1), actions: [] }), { code: 'INVALID_DATE' });
  await assert.rejects(set({ weekStart: addDays(monday, -7), actions: [] }), { code: 'WEEK_PAST' });
  await assert.rejects(set({ weekStart: monday, actions: [{ metric: 'water', title: 'Water', targetCount: 9 }] }), { code: 'INVALID_NUMBER' });
  await assert.rejects(set({ weekStart: monday, actions: [{ metric: 'dancing', title: 'Dance', targetCount: 2 }] }), { code: 'INVALID_VALUE' });
  await assert.rejects(set({ weekStart: monday, actions: [] }, 'd2'), { code: 'CLIENT_NOT_FOUND' });

  const card = (await set({ weekStart: monday, actions: [
    { metric: 'water', title: 'Hit the water target', targetCount: 3 },
    { metric: 'meal_log', title: 'Log a meal', targetCount: 2 },
    { metric: 'custom', title: 'Stretch for 10 minutes', targetCount: 3 },
  ] })).data.card;
  assert.equal(card.actions.length, 3);
  assert.equal(card.agreed.total, 8);
  assert.equal(card.agreed.completed, 0, 'nothing logged yet is zero done, not a failure');

  // The member logs water on two days (target 2500 ml) and one meal; ticks the custom action once.
  await query("insert into water_logs (user_id, amount_ml, local_day) values ('m1', 1500, $1), ('m1', 1500, $1), ('m1', 1300, $2), ('m1', 1300, $2)", [monday, addDays(monday, 1)]);
  await query("insert into meals (user_id, meal_type, local_day, eaten_at) values ('m1', 'lunch', $1, now())", [monday]);
  const custom = card.actions.find((a) => a.metric === 'custom');
  await assert.rejects(invoke(pc.tickAction, req('m1', { role: 'member', params: { aid: custom.id }, body: { day: addDays(today, 3) } })), { code: 'INVALID_DATE' });
  await invoke(pc.tickAction, req('m1', { role: 'member', params: { aid: custom.id }, body: { day: today <= addDays(monday, 6) ? today : monday } }));
  const mine = (await invoke(pc.myWeek, req('m1', { role: 'member', query: { weekStart: monday } }))).data.card;
  const by = Object.fromEntries(mine.actions.map((a) => [a.metric, a.done]));
  assert.deepEqual(by, { water: 2, meal_log: 1, custom: 1 });
  assert.equal(mine.agreed.completed, 4);

  // Changing the list keeps ticks of the actions that stay.
  const kept = (await set({ weekStart: monday, actions: [{ id: custom.id, title: 'Stretch daily', targetCount: 4 }] })).data.card;
  assert.equal(kept.actions.length, 1);
  assert.equal(kept.actions[0].done, 1);
  assert.equal(kept.actions[0].title, 'Stretch daily');
});

test('the result card: weight by weekly average against the baseline, waist, wellbeing, the coach\'s review and next week', async () => {
  await query("delete from weight_logs where user_id = 'm1'");
  await query("insert into weight_logs (user_id, weight_kg, local_day) values ('m1', 82, $1), ('m1', 81.6, $2), ('m1', 81.0, $3), ('m1', 80.8, $4)", [addDays(monday, -7), addDays(monday, -6), addDays(monday, 0), addDays(monday, 1)]);
  await invoke(pc.saveCheckin, req('m1', { role: 'member', params: { day: today }, body: { sleepHours: 7, energy: 4 } }));
  await assert.rejects(invoke(pc.saveReview, req('d1', { body: { weekStart: monday } })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(pc.saveReview, req('d1', { body: { weekStart: addDays(monday, 7), coachFeedback: 'x' } })), { code: 'INVALID_DATE' });
  await invoke(pc.saveReview, req('d1', { body: { weekStart: monday, barriers: 'Travel for work', coachFeedback: 'Keep the evening walks' } }));
  await invoke(pc.setActions, req('d1', { body: { weekStart: addDays(monday, 7), actions: [{ metric: 'steps', title: '8,000 steps', targetCount: 5 }] } }));

  const card = (await invoke(pc.myWeek, req('m1', { role: 'member', query: { weekStart: monday } }))).data.card;
  assert.equal(card.weight.baseline, 82);
  assert.equal(card.weight.current, 80.9, 'the average of this week\'s weigh-ins');
  assert.equal(card.weight.previous, 81.8);
  assert.equal(card.weight.changeFromBaseline, -1.1);
  assert.equal(card.weight.changeFromLastWeek, -0.9);
  assert.equal(card.weight.weighIns, 2);
  assert.equal(card.weight.trend.length, 4);
  assert.equal(card.weight.trend[0].avg, null, 'a week without weigh-ins is unknown');
  assert.ok(card.weight.progress > 0 && card.weight.progress < 1);
  assert.equal(card.waist.baseline, 95.5);
  assert.equal(card.wellbeing.sleepHours, 7);
  assert.equal(card.wellbeing.hunger, null);
  assert.equal(card.review.barriers, 'Travel for work');
  assert.equal(card.next.actions[0].title, '8,000 steps');
  assert.equal(card.isCurrent, true);

  // A week with nothing logged is all unknowns.
  const empty = (await invoke(pc.myWeek, req('m1', { role: 'member', query: { weekStart: addDays(monday, -35) } }))).data.card;
  assert.equal(empty.weight.current, null);
  assert.equal(empty.wellbeing.checkins, 0);
  assert.equal(empty.plan.percent, null);
});

test('summaries: ready on day 30, a short-lived link, and a real PDF that keeps the sources apart', async () => {
  const list = (await invoke(pc.mySummaries, req('m1', { role: 'member' }))).data;
  assert.deepEqual(list.summaries.map((s) => [s.days, s.ready]), [[30, true], [60, false], [90, false]]);
  await assert.rejects(invoke(pc.mySummaryLink, req('m1', { role: 'member', params: { days: '60' } })), { code: 'NOT_YET' });
  await assert.rejects(invoke(pc.mySummaryLink, req('m1', { role: 'member', params: { days: '45' } })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(pc.clientSummaryLink, req('d2', { params: { days: '30' } })), { code: 'CLIENT_NOT_FOUND' });

  const link = (await invoke(pc.mySummaryLink, req('m1', { role: 'member', params: { days: '30' } }))).data;
  const token = new URL(`http://x${link.url}`).searchParams.get('t');
  const file = await invoke(pc.summaryFile, { query: { t: token } });
  assert.equal(file.headers['Content-Type'], 'application/pdf');
  assert.equal(file.sent.subarray(0, 5).toString(), '%PDF-');
  await assert.rejects(invoke(pc.summaryFile, { query: { t: `${token}x` } }), { code: 'LINK_EXPIRED' });
  await assert.rejects(invoke(pc.summaryFile, { query: {} }), { code: 'LINK_EXPIRED' });

  const data = await progress.summaryData('m1', 90);
  assert.equal(data.dayNumber, 41, 'a summary taken early covers the days so far');
  assert.ok(data.clinician.every((m) => m.origin === 'verified'));
  assert.ok(data.selfReported.every((m) => m.origin === 'self'));
  assert.ok(data.clinician.length >= 1, 'the verified readings are grouped on their own');
  assert.equal(data.weight.start, 82);
  const staffLink = (await invoke(pc.clientSummaryLink, req('d1', { params: { days: '90' } }))).data;
  assert.equal((await invoke(pc.summaryFile, { query: { t: new URL(`http://x${staffLink.url}`).searchParams.get('t') } })).sent.subarray(0, 5).toString(), '%PDF-');
});

test('quiet hours and snooze hold back pushes; the data export includes the new records', async () => {
  await query("insert into push_tokens (token, user_id, platform) values ('ExponentPushToken[abc]', 'm1', 'android')");
  const put = (body) => invoke(pc.setReminders, req('m1', { role: 'member', body }));
  assert.equal((await notifications.tokensFor(['m1'])).length, 1);

  await assert.rejects(put({ quietStart: 1320 }), { code: 'INVALID_VALUE' });
  await assert.rejects(put({ quietStart: 2000, quietEnd: 10 }), { code: 'INVALID_VALUE' });
  await assert.rejects(put({ snoozeHours: 500 }), { code: 'INVALID_NUMBER' });

  // Quiet hours that cover the member's current minute: held back. The phone's own offset is used.
  const offset = 120;
  const nowMin = (new Date().getUTCHours() * 60 + new Date().getUTCMinutes() + offset + 1440) % 1440;
  await put({ utcOffsetMin: offset, quietStart: (nowMin + 1440 - 30) % 1440, quietEnd: (nowMin + 30) % 1440 });
  assert.equal((await notifications.tokensFor(['m1'])).length, 0);
  // Quiet hours that do not cover now: delivered.
  await put({ quietStart: (nowMin + 120) % 1440, quietEnd: (nowMin + 180) % 1440 });
  assert.equal((await notifications.tokensFor(['m1'])).length, 1);
  await put({ quietStart: null, quietEnd: null });

  const snoozed = (await put({ snoozeHours: 2 })).data;
  assert.ok(new Date(snoozed.snoozeUntil) > new Date());
  assert.equal((await notifications.tokensFor(['m1'])).length, 0);
  await put({ snoozeHours: null });
  assert.equal((await notifications.tokensFor(['m1'])).length, 1);

  const out = (await invoke(privacy.exportMine, req('m1', { role: 'member' }))).data;
  assert.ok(out.measurements.length >= 2);
  assert.equal(out.checkins.length, 1);
  assert.ok(out.weeklyActions.length >= 1);
  assert.equal(out.weeklyReviews.length, 1);
});
