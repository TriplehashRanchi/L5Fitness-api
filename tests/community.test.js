/** Community, milestones, booked calls, live sessions and families. Disposable schema. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `comm_test_${process.pid}_${Date.now()}`;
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
stub('../services/realtime', { resetMember: async () => {}, leaveGroups: () => {}, closeGroup: () => {}, groupMessage: () => {}, groupDeleted: () => {}, isOnline: () => false });
const sent = [];
stub('../models/notification.model', { create: async (n) => { sent.push(n); return { id: String(sent.length) }; }, tokensFor: async () => [], recordResult: async () => {} });
const admin = require('../models/admin.model');
const profile = require('../controllers/profile.controller');
const cc = require('../controllers/community.controller');
const sc = require('../controllers/session.controller');
const fc = require('../controllers/family.controller');
const privacy = require('../controllers/privacy.controller');
const clinical = require('../controllers/clinical.controller');
const reminders = require('../services/reminders');
const { addDays } = require('../controllers/validate');

const today = new Date().toISOString().slice(0, 10);
const settle = () => new Promise((r) => setTimeout(r, 60));
const hours = (n) => new Date(Date.now() + n * 3_600_000).toISOString();

function req(id, { role = 'dietitian', body = {}, query: q = {}, params = {} } = {}) {
  return { user: { id, name: id }, staff: { role }, params, query: { today, ...q }, body: { today, ...body } };
}
async function invoke(fn, request) {
  let data; let status = 200;
  const response = { json: (v) => { data = v; }, status: (v) => { status = v; return response; }, set: () => response, end: () => {} };
  await fn(request, response);
  return { data, status };
}
const form = (extra = {}) => ({ day: today, goal: 'lose', sex: 'male', birthDate: '1990-05-05', heightCm: 175, weightKg: 82, targetWeightKg: 72,
  activityLevel: 'light', dietType: 'vegetarian', shareWithDietitian: true, ...extra });
const as = (id, over = {}) => req(id, { role: 'member', ...over });
let cohort; let mission;

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, role, name] of [['m1', 'member', 'Anu Nair'], ['m2', 'member', 'Biju Thomas'], ['m3', 'member', 'Chitra Rao'], ['d1', 'dietitian', 'Dr Dev']]) {
    await query('insert into members (user_id,name,email,role,email_verified) values ($1,$2,$3,$4,true)', [id, name, `${id}@example.com`, role]);
  }
  for (const id of ['m1', 'm2', 'm3']) await invoke(profile.saveProfile, as(id, { body: form() }));
  await admin.setAssignment('m1', 'd1', 'local-admin');
  await query("update client_assignments set accepted_at = now() - interval '40 days' where member_id = 'm1'");
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('communities and missions are written by the admin and checked', async () => {
  const admin1 = (body) => req('local-admin', { role: 'admin', body });
  await assert.rejects(invoke(cc.createCohort, admin1({ name: '' })), { code: 'INVALID_NAME' });
  await assert.rejects(invoke(cc.createCohort, admin1({ name: 'X', joinMode: 'secret' })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(cc.createCohort, admin1({ name: 'X', audience: { goals: ['fly'] } })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(cc.createCohort, admin1({ name: 'X', hosts: ['m1'] })), { code: 'INVALID_VALUE' }, 'hosts are dietitians');
  cohort = (await invoke(cc.createCohort, admin1({ name: 'Kerala Mornings', audience: { goals: ['lose'] }, hosts: ['d1'] }))).data.cohort;
  assert.deepEqual(cohort.hosts.map((h) => h.id), ['d1']);
  await assert.rejects(invoke(cc.createMission, admin1({ title: 'Steps', metric: 'weight_loss', goal: 5, startsOn: addDays(today, -1), endsOn: addDays(today, 5) })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(cc.createMission, admin1({ title: 'Steps', metric: 'steps', goal: 5, startsOn: addDays(today, 5), endsOn: addDays(today, 1) })), { code: 'INVALID_DATE' });
  mission = (await invoke(cc.createMission, admin1({ title: '50,000 steps this week', metric: 'steps', goal: 50000, startsOn: addDays(today, -3), endsOn: addDays(today, 3), cohortId: cohort.id }))).data.mission;
  assert.equal(mission.metric, 'steps');
});

test('the audience decides who sees a community; joining is opt-in under one name nobody else has', async () => {
  // A community for people who want to gain weight: nobody here (all want to lose) sees it.
  const gain = (await invoke(cc.createCohort, req('local-admin', { role: 'admin', body: { name: 'Gainers', audience: { goals: ['gain'] } } }))).data.cohort;
  const before = (await invoke(cc.mine, as('m1'))).data;
  assert.equal(before.profile, null);
  assert.equal(before.suggestedName, 'Anu');
  assert.deepEqual(before.discover.map((c) => c.id), [cohort.id]);
  await assert.rejects(invoke(cc.join, as('m1', { params: { id: gain.id }, body: { displayName: 'Anu', agree: true } })), { code: 'NOT_FOR_YOU' });

  const join = (id, body) => invoke(cc.join, as(id, { params: { id: cohort.id }, body }));
  await assert.rejects(join('m1', { displayName: 'A' }), { code: 'INVALID_NAME' });
  await assert.rejects(join('m1', { displayName: '<script>' }), { code: 'INVALID_NAME' });
  await assert.rejects(join('m1', {}), { code: 'NAME_REQUIRED' });
  await assert.rejects(join('m1', { displayName: 'Anu' }), { code: 'CONSENT_REQUIRED' });
  await join('m1', { displayName: 'Anu', agree: true });
  await assert.rejects(join('m2', { displayName: 'anu', agree: true }), { code: 'NAME_TAKEN' });
  await join('m2', { displayName: 'Biju T', agree: true });
  await join('m3', { displayName: 'Chitra', agree: true });

  const state = (await invoke(cc.mine, as('m1'))).data;
  assert.equal(state.consentGranted, true);
  assert.equal(state.profile.displayName, 'Anu');
  assert.equal(state.communities[0].members, 3);
  assert.equal(state.discover.length, 0);
  const detail = (await invoke(cc.detail, as('m1', { params: { id: cohort.id } }))).data;
  assert.equal(detail.missions.length, 1);
});

test('ask to join and invite only: a host approves and invites, the member decides', async () => {
  const mk = (body) => invoke(cc.createCohort, req('local-admin', { role: 'admin', body: { hosts: ['d1'], ...body } }));
  const ask = (await mk({ name: 'Ask first', joinMode: 'request' })).data.cohort;
  const secret = (await mk({ name: 'Invited', joinMode: 'invite' })).data.cohort;
  assert.equal((await invoke(cc.mine, as('m1'))).data.discover.some((c) => c.id === secret.id), false, 'invite-only is hidden');
  await assert.rejects(invoke(cc.join, as('m1', { params: { id: secret.id } })), { code: 'COMMUNITY_NOT_FOUND' });

  const asked = (await invoke(cc.join, as('m1', { params: { id: ask.id } }))).data;
  assert.deepEqual(asked.requested.map((c) => c.id), [ask.id]);
  await invoke(cc.approve, req('d1', { params: { cohortId: ask.id, memberId: 'm1' } }));
  assert.ok((await invoke(cc.mine, as('m1'))).data.communities.some((c) => c.id === ask.id), 'in two communities now');
  await assert.rejects(invoke(cc.staffDetail, req('d2', { params: { cohortId: ask.id } })), { code: 'COMMUNITY_NOT_FOUND' }, 'only its hosts');

  await invoke(cc.invite, req('d1', { params: { cohortId: secret.id }, body: { memberIds: ['m1', 'm2'] } }));
  const inv = (await invoke(cc.mine, as('m1'))).data.invitations;
  assert.deepEqual(inv.map((c) => c.id), [secret.id], 'm1 is d1\'s client, so the invitation reaches them');
  await invoke(cc.accept, as('m1', { params: { id: secret.id } }));
  assert.ok((await invoke(cc.mine, as('m1'))).data.communities.some((c) => c.id === secret.id));
  assert.equal((await invoke(cc.mine, as('m2'))).data.invitations.length, 0, 'd1 cannot invite someone else\'s client');
});

test('a mission ranks people by what they did, names only; someone who is unwell is not ranked', async () => {
  const joinM = (id) => invoke(cc.joinMission, as(id, { params: { mid: mission.id } }));
  for (const id of ['m1', 'm2', 'm3']) await joinM(id);
  await query("insert into step_logs (user_id, local_day, steps) values ('m1', $1, 30000), ('m1', $2, 25000), ('m2', $1, 12000), ('m3', $1, 40000)", [addDays(today, -1), addDays(today, -2)]);
  const boardOf = async (id) => (await invoke(cc.detail, as(id, { params: { id: cohort.id } }))).data.missions[0].board;

  let board = await boardOf('m2');
  assert.deepEqual(board.top.map((r) => [r.rank, r.name, r.value]), [[1, 'Anu', 55000], [2, 'Chitra', 40000], [3, 'Biju T', 12000]]);
  assert.equal(board.top.find((r) => r.you).name, 'Biju T');
  assert.equal(board.reached, 1);
  assert.equal(board.participants, 3);
  assert.equal(JSON.stringify(board).includes('m1'), false, 'no ids or emails reach other members');
  assert.equal(JSON.stringify(board).includes('example.com'), false);

  // Chitra is ill: her plan is paused, so she is not on the list (and says nothing about why).
  await invoke(clinical.startMine, as('m3', { body: { reason: 'illness' } }));
  board = await boardOf('m2');
  assert.deepEqual(board.top.map((r) => r.name), ['Anu', 'Biju T']);
  assert.equal(board.onBreak, 1);
  assert.equal(board.top.find((r) => r.name === 'Biju T').rank, 2);
  // Someone on a break cannot join another mission until they are back.
  const other = (await invoke(cc.createMission, req('local-admin', { role: 'admin', body: { title: 'Water week', metric: 'water_days', goal: 5, startsOn: today, endsOn: addDays(today, 6) } }))).data.mission;
  await assert.rejects(invoke(cc.joinMission, as('m3', { params: { mid: other.id } })), { code: 'ON_BREAK' });
  await query("delete from health_pauses where member_id = 'm3'");
});

test('taking back the consent removes someone from every community and leaderboard', async () => {
  await invoke(privacy.setConsent, as('m2', { body: { purpose: 'community', granted: false } }));
  assert.equal((await invoke(cc.mine, as('m2'))).data.communities.length, 0);
  const board = (await invoke(cc.detail, as('m1', { params: { id: cohort.id } }))).data.missions[0].board;
  assert.deepEqual(board.top.map((r) => r.name), ['Anu', 'Chitra']);
  assert.equal((await query("select count(*)::int n from mission_joins where member_id = 'm2'")).rows[0].n, 0);

  // The admin (or a host) can also remove someone.
  await invoke(cc.removePerson, req('local-admin', { role: 'admin', params: { cohortId: cohort.id, memberId: 'm3' } }));
  assert.equal((await invoke(cc.mine, as('m3'))).data.communities.length, 0);
  await assert.rejects(invoke(cc.removePerson, req('local-admin', { role: 'admin', params: { cohortId: cohort.id, memberId: 'm3' } })), { code: 'NOT_FOUND' });
});

test('milestones celebrate actions: first step, streaks, steps, a mission; each earned once', async () => {
  const empty = (await invoke(cc.milestones, as('m2'))).data;
  assert.deepEqual(empty.fresh, []);
  assert.equal(empty.streak, 1, 'the 12,000 steps they walked yesterday');

  // A day counts when something was finished: here the whole water target.
  for (let i = 0; i < 8; i += 1) await query("insert into water_logs (user_id, amount_ml, local_day) values ('m1', 2000, $1), ('m1', 2000, $1)", [addDays(today, -i)]);
  await query("insert into step_logs (user_id, local_day, steps) values ('m1', $1, 50000), ('m1', $2, 50000)", [addDays(today, -20), addDays(today, -21)]);
  const first = (await invoke(cc.milestones, as('m1'))).data;
  assert.equal(first.streak, 8);
  assert.deepEqual(first.fresh.sort(), ['day_30', 'first_step', 'mission_done', 'steps_100k', 'streak_7'].sort());
  const week = first.badges.find((b) => b.code === 'streak_7');
  assert.ok(week.earnedAt);
  const month = first.badges.find((b) => b.code === 'streak_30');
  assert.equal(month.earnedAt, null);
  assert.equal(month.have, 8, 'shows how far along');
  assert.equal(first.badges.some((b) => /weight|kg|lose/i.test(`${b.title} ${b.how}`)), false, 'no badge rewards weight loss');
  assert.deepEqual((await invoke(cc.milestones, as('m1'))).data.fresh, [], 'a badge is celebrated once');
});

test('calls: a dietitian offers times, the client books one (with notice), and can give it back', async () => {
  const offer = (body, id = 'd1') => invoke(sc.offerTimes, req(id, { body }));
  await assert.rejects(offer({ times: [] }), { code: 'INVALID_VALUE' });
  await assert.rejects(offer({ times: [hours(-5)] }), { code: 'INVALID_DATE' });
  await assert.rejects(offer({ times: [hours(24 * 70)] }), { code: 'INVALID_DATE' });
  await assert.rejects(offer({ times: [hours(30)], durationMin: 3 }), { code: 'INVALID_NUMBER' });

  const soon = hours(1);
  const day1 = hours(30);
  const day2 = hours(54);
  const day3 = hours(78);
  const added = (await offer({ times: [soon, day1, day2, day3, day1], joinNote: 'Dr Dev will ring you from 98xxxxxx12', kind: 'call' })).data.added;
  assert.equal(added, 3 + 1 - 0, 'a repeated time is added once (the one an hour away is also offered, but cannot be booked)');

  const view = (await invoke(sc.myCalls, as('m1'))).data;
  assert.equal(view.dietitianName, 'Dr Dev');
  assert.equal(view.open.length, 3, 'a time less than two hours away is not offered to members');
  assert.equal(view.open[0].joinNote, undefined, 'how to join is only for the person who booked');
  assert.equal((await invoke(sc.myCalls, as('m3'))).data.open.length, 0, 'someone else\'s client sees nothing');

  await assert.rejects(invoke(sc.book, as('m3', { params: { id: view.open[0].id } })), { code: 'NO_DIETITIAN' });
  sent.length = 0;
  const booked = (await invoke(sc.book, as('m1', { params: { id: view.open[0].id } }))).data;
  await settle();
  assert.equal(booked.booked.length, 1);
  assert.equal(booked.booked[0].joinNote, 'Dr Dev will ring you from 98xxxxxx12');
  assert.ok(sent.some((n) => n.title.includes('booked a call')), 'the dietitian is told');
  await assert.rejects(invoke(sc.book, as('m1', { params: { id: view.open[0].id } })), { code: 'UNAVAILABLE' });

  await invoke(sc.book, as('m1', { params: { id: view.open[1].id } }));
  await assert.rejects(invoke(sc.book, as('m1', { params: { id: view.open[2].id } })), { code: 'TOO_MANY' });

  const back = (await invoke(sc.cancelMine, as('m1', { params: { id: view.open[1].id } }))).data;
  assert.equal(back.booked.length, 1);
  assert.equal(back.open.length, 2);

  // The dietitian cancels a booked call: the client is told.
  sent.length = 0;
  await invoke(sc.withdraw, req('d1', { params: { id: view.open[0].id } }));
  await settle();
  assert.ok(sent.some((n) => n.title === 'Your call was cancelled'));
  assert.equal((await invoke(sc.myCalls, as('m1'))).data.booked.length, 0);
  await assert.rejects(invoke(sc.withdraw, req('d1', { params: { id: '00000000-0000-0000-0000-000000000000' } })), { code: 'NOT_FOUND' });
});

test('a call cannot be given back with less than two hours to go; reminders go out an hour before', async () => {
  await query("delete from appointment_slots");
  const t = new Date(Date.now() + 60 * 60_000).toISOString();
  const { rows } = await query("insert into appointment_slots (dietitian_id, starts_at, status, member_id, booked_at) values ('d1', $1, 'booked', 'm1', now()) returning id", [t]);
  await assert.rejects(invoke(sc.cancelMine, as('m1', { params: { id: rows[0].id } })), { code: 'TOO_LATE' });
  sent.length = 0;
  assert.equal(await reminders.run(), 2);
  await settle();
  assert.equal(sent.filter((n) => n.title.includes('in about an hour')).length, 2, 'the client and the dietitian');
  assert.equal(await reminders.run(), 0, 'only once');
});

test('live sessions: the join link is only for people with a place; full and cancelled are handled', async () => {
  const mk = (body, id = 'd1') => invoke(sc.createLive, req(id, { body }));
  await assert.rejects(mk({ title: 'Cook', startsAt: hours(48), joinUrl: 'http://x.example' }), { code: 'INVALID_VALUE' });
  await assert.rejects(mk({ title: '', startsAt: hours(48) }), { code: 'INVALID_NAME' });
  const open = (await mk({ title: 'Sunday workout', startsAt: hours(48), joinUrl: 'https://meet.example/abc', capacity: 1 })).data.session;
  const group = (await mk({ title: 'Kerala only Q&A', startsAt: hours(72), cohortId: cohort.id })).data.session;

  const list = async (id) => (await invoke(sc.myLive, as(id))).data.sessions;
  assert.deepEqual((await list('m1')).map((s) => s.title), ['Sunday workout', 'Kerala only Q&A']);
  assert.deepEqual((await list('m2')).map((s) => s.title), ['Sunday workout'], 'a cohort session is only for that cohort');
  assert.equal((await list('m1'))[0].joinUrl, null);

  await invoke(sc.rsvp, as('m1', { params: { id: open.id } }));
  assert.equal((await list('m1'))[0].joinUrl, 'https://meet.example/abc');
  await assert.rejects(invoke(sc.rsvp, as('m2', { params: { id: open.id } })), { code: 'FULL' });
  await assert.rejects(invoke(sc.rsvp, as('m2', { params: { id: group.id } })), { code: 'NOT_FOUND' });
  await invoke(sc.rsvp, as('m1', { params: { id: open.id } }));

  sent.length = 0;
  await query("update live_sessions set starts_at = now() + interval '1 hour' where id = $1", [open.id]);
  assert.equal(await reminders.run(), 1);

  await assert.rejects(invoke(sc.cancelLive, req('d2', { params: { id: open.id } })), { code: 'NOT_FOUND' });
  sent.length = 0;
  await invoke(sc.cancelLive, req('d1', { params: { id: open.id } }));
  await settle();
  assert.ok(sent.some((n) => n.title === 'A live session was cancelled'));
  assert.deepEqual((await list('m1')).map((s) => s.title), ['Kerala only Q&A']);
});

test('families share nothing by default; each person chooses; only a summary can ever be shown', async () => {
  const today1 = (id, body = {}, params = {}) => as(id, { body, params });
  await assert.rejects(invoke(fc.create, today1('m1', { name: '' })), { code: 'INVALID_NAME' });
  await invoke(fc.create, today1('m1', { name: 'The Nairs' }));
  await assert.rejects(invoke(fc.create, today1('m1', { name: 'Again' })), { code: 'IN_FAMILY' });
  await assert.rejects(invoke(fc.invite, today1('m2', { email: 'm3@example.com' })), { code: 'NO_FAMILY' });
  await assert.rejects(invoke(fc.invite, today1('m1', { email: 'nope' })), { code: 'INVALID_EMAIL' });
  await invoke(fc.invite, today1('m1', { email: 'M2@Example.com' }));
  await assert.rejects(invoke(fc.invite, today1('m1', { email: 'm2@example.com' })), { code: 'ALREADY_INVITED' });

  // The invited person sees the invitation, and nothing about the family until they accept.
  const invite = (await invoke(fc.mine, today1('m2'))).data;
  assert.equal(invite.family, null);
  assert.equal(invite.invitations[0].familyName, 'The Nairs');
  assert.equal(invite.invitations[0].invitedBy, 'Anu');
  assert.equal((await invoke(fc.mine, today1('m3'))).data.invitations.length, 0, 'an invitation is for one address only');
  await assert.rejects(invoke(fc.accept, today1('m3', {}, { id: invite.invitations[0].id })), { code: 'NOT_FOUND' });
  const joined = (await invoke(fc.accept, today1('m2', {}, { id: invite.invitations[0].id }))).data.family;
  assert.equal(joined.people.length, 2);

  // By default nobody's progress is shown; only the person themselves sees their own.
  await query("insert into water_logs (user_id, amount_ml, local_day) values ('m2', 2000, $1), ('m2', 2000, $1)", [today]);
  let owner = (await invoke(fc.mine, today1('m1'))).data.family;
  assert.equal(owner.people.find((p) => p.name === 'Biju').summary, null);
  assert.equal(owner.people.find((p) => p.you).summary.streak >= 0, true);
  assert.equal(owner.invites.length, 0);

  await invoke(fc.share, today1('m2', { share: true }));
  owner = (await invoke(fc.mine, today1('m1'))).data.family;
  const biju = owner.people.find((p) => p.name === 'Biju');
  assert.deepEqual(Object.keys(biju.summary).sort(), ['agreed', 'streak']);
  assert.equal(biju.summary.streak, 2, 'yesterday their steps, today their water');
  const text = JSON.stringify(owner);
  assert.equal(/weight|kg|medical|photo|@/i.test(text.replace(/"name"/g, '')), false, 'no weight, health, photo or email in the family view');

  // The family can be left; the owner handing over; the last one closes it.
  await assert.rejects(invoke(fc.removeMember, today1('m2', {}, { memberId: 'm1' })), { code: 'FORBIDDEN' });
  await invoke(fc.leave, today1('m1'));
  const after = (await invoke(fc.mine, today1('m2'))).data.family;
  assert.equal(after.role, 'owner');
  assert.equal(after.people.length, 1);
  await invoke(fc.leave, today1('m2'));
  assert.equal((await query('select count(*)::int n from families')).rows[0].n, 0);
});

test('the data export includes the community, badges, calls and family records', async () => {
  const out = (await invoke(privacy.exportMine, as('m1'))).data;
  assert.ok(Array.isArray(out.badges) && out.badges.length >= 1);
  assert.ok(Array.isArray(out.community));
  assert.ok(Array.isArray(out.calls));
  assert.ok(Array.isArray(out.family));
});
