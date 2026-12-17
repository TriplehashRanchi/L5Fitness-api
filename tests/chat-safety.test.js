/** Report and block in community chats (App Store guideline 1.2). Disposable schema. */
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

const chat = require('../controllers/chat.controller');
const community = require('../models/community.model');

function req(id, { role = 'member', body = {}, query = {}, params = {} } = {}) {
  return { user: { id, name: id }, staff: { role }, params, query, body };
}
async function invoke(fn, request) {
  let data; let status = 200;
  const response = { json: (v) => { data = v; }, status: (v) => { status = v; return response; }, set: () => response, end: () => {} };
  await fn(request, response);
  return { data, status };
}
let cohortId; let groupId;
const say = async (id, text) => (await invoke(chat.sendGroup, req(id, { params: { gid: groupId }, body: { body: text } }))).data.message;
const read = async (id) => (await invoke(chat.groupChat, req(id, { params: { gid: groupId } }))).data;

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, role] of [['m1', 'member'], ['m2', 'member'], ['m3', 'member'], ['outsider', 'member'], ['d1', 'dietitian']]) {
    await query('insert into members (user_id,name,email,role,email_verified) values ($1,$2,$3,$4,true)', [id, id, `${id}@example.com`, role]);
  }
  cohortId = (await query("insert into cohorts (name, created_by) values ('Test', 'local-admin') returning id")).rows[0].id;
  groupId = (await query("insert into community_groups (cohort_id, name, main) values ($1, 'Test', true) returning id", [cohortId])).rows[0].id;
  for (const id of ['m1', 'm2', 'm3']) {
    await query("insert into cohort_members (cohort_id, member_id, status) values ($1, $2, 'active')", [cohortId, id]);
    await query('insert into community_profiles (member_id, display_name) values ($1, $2)', [id, `Name ${id}`]);
  }
  await query("insert into cohort_staff (cohort_id, staff_id) values ($1, 'd1')", [cohortId]);
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('a member reports a message: it disappears for them, stays for others, and the team sees it', async () => {
  const bad = await say('m2', 'something rude');
  await say('m3', 'hello');
  assert.equal((await read('m1')).messages.length, 2);
  await assert.rejects(invoke(chat.reportMessage, req('m1', { params: { mid: bad.id }, body: { reason: 'nonsense' } })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(chat.reportMessage, req('outsider', { params: { mid: bad.id }, body: { reason: 'abuse' } })), { code: 'MESSAGE_NOT_FOUND' }, 'only people in the community can report');
  await assert.rejects(invoke(chat.reportMessage, req('m2', { params: { mid: bad.id }, body: { reason: 'abuse' } })), { code: 'MESSAGE_NOT_FOUND' }, 'not your own');
  assert.equal((await invoke(chat.reportMessage, req('m1', { params: { mid: bad.id }, body: { reason: 'abuse' } }))).status, 201);
  await invoke(chat.reportMessage, req('m1', { params: { mid: bad.id }, body: { reason: 'spam' } }));
  assert.equal((await query('select count(*)::int n from message_reports')).rows[0].n, 1, 'one report per member and message');
  assert.equal((await read('m1')).messages.length, 1, 'hidden for the reporter');
  assert.equal((await read('m3')).messages.length, 2, 'still there for others');

  const { data } = await invoke(chat.staffReports, req('d1', { role: 'dietitian' }));
  assert.equal(data.open, 1);
  assert.equal(data.reports[0].body, 'something rude');
  assert.equal(data.reports[0].reason, 'spam');
  assert.equal(JSON.stringify(data).includes('"senderId"'), false, 'no ids go to the console');
  assert.equal((await invoke(chat.staffReports, req('stranger', { role: 'dietitian' }))).data.reports.length, 0, 'a dietitian who does not host it sees nothing');
});

test('the team removes the reported message, or dismisses the report', async () => {
  const id = (await invoke(chat.staffReports, req('local-admin', { role: 'admin' }))).data.reports[0].id;
  await assert.rejects(invoke(chat.handleReport, req('stranger', { role: 'dietitian', params: { id }, body: { action: 'remove' } })), { code: 'COMMUNITY_NOT_FOUND' });
  await assert.rejects(invoke(chat.handleReport, req('d1', { role: 'dietitian', params: { id }, body: { action: 'ban' } })), { code: 'INVALID_VALUE' });
  const done = await invoke(chat.handleReport, req('d1', { role: 'dietitian', params: { id }, body: { action: 'remove' } }));
  assert.equal(done.data.open, 0);
  assert.equal((await read('m3')).messages.length, 1, 'removed for everyone');
  assert.equal((await invoke(chat.staffReports, req('d1', { role: 'dietitian', query: { status: 'removed' } }))).data.reports[0].body, 'something rude', 'the words are kept in the report');
});

test('a member blocks another member, sees nothing from them, and can undo it; staff cannot be blocked', async () => {
  const theirs = await say('m3', 'from m3');
  const staff = (await invoke(chat.staffSendGroup, req('d1', { role: 'dietitian', params: { gid: groupId }, body: { body: 'from staff' } }))).data.message;
  const before = await read('m1');
  const seen = before.messages.find((m) => m.id === theirs.id);
  assert.match(seen.senderKey, /^[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(before).includes('"senderId"'), false, 'no member ids are sent');

  await assert.rejects(invoke(chat.blockWriter, req('m1', { params: { mid: staff.id } })), { code: 'MESSAGE_NOT_FOUND' }, 'staff cannot be blocked');
  await assert.rejects(invoke(chat.blockWriter, req('m3', { params: { mid: theirs.id } })), { code: 'MESSAGE_NOT_FOUND' }, 'not yourself');
  const blocked = (await invoke(chat.blockWriter, req('m1', { params: { mid: theirs.id } }))).data.blocked;
  assert.equal(blocked.key, seen.senderKey);

  const after1 = await read('m1');
  assert.deepEqual(after1.messages.map((m) => m.body), ['from staff']);
  assert.deepEqual(after1.blocked, [seen.senderKey], 'the phone is told whom to hide as messages arrive');
  assert.equal((await read('m2')).messages.some((m) => m.body === 'from m3'), true, 'others still see them');
  const last = await community.lastMessages([cohortId], 'm1');
  assert.equal(last.get(cohortId).body, 'from staff', 'the chat list preview skips them too');

  const list = (await invoke(chat.myBlocks, req('m1'))).data.blocks;
  assert.deepEqual(list.map((b) => b.name), ['Name m3']);
  await assert.rejects(invoke(chat.unblockPerson, req('m2', { params: { id: list[0].id } })), { code: 'NOT_FOUND' }, 'only the blocker can undo it');
  assert.equal((await invoke(chat.unblockPerson, req('m1', { params: { id: list[0].id } }))).status, 204);
  assert.equal((await read('m1')).messages.some((m) => m.body === 'from m3'), true, 'back after unblocking');
});

test('deleting an account removes its blocks', async () => {
  await invoke(chat.blockWriter, req('m1', { params: { mid: (await read('m1')).messages.find((m) => m.from === 'member').id } }));
  assert.equal((await query('select count(*)::int n from member_blocks')).rows[0].n, 1);
  await query("delete from members where user_id = 'm1'");
  assert.equal((await query('select count(*)::int n from member_blocks')).rows[0].n, 0);
});
