/** Events: the admin starts one, members join and add a photo a day, the results open when it is over. Disposable schema. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `event_test_${process.pid}_${Date.now()}`;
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
const files = new Map();
stub('../services/storage', {
  signUpload: async (key) => `https://storage.test/up/${key}`, signDownload: async (key) => `https://storage.test/${key}`,
  stat: async (key) => files.get(key) ?? null, remove: async (key) => { files.delete(key); },
});
const told = [];
stub('../services/notify-member', { eventStarted: (id, e) => told.push(['on', id, e.totalDays]), eventEnded: (id, e) => told.push(['over', id, e.rank ?? null, e.days]) });
const c = require('../controllers/event.controller');
const service = require('../services/events');
const accounts = require('../models/account.model');
const cleanup = require('../services/cleanup');
const { addDays } = require('../controllers/validate');

async function invoke(fn, id, { body = {}, params = {}, query: q = {} } = {}) {
  let data;
  const response = { json: (v) => { data = v; }, status: () => response, set: () => response, end: () => {} };
  await fn({ user: { id }, params, body, query: q }, response);
  return data;
}
let today;
let n = 0;
async function photo(who, status = 'ready') {
  n += 1;
  const { rows } = await query("insert into uploads (user_id, object_key, content_type, size_bytes, status) values ($1,$2,'image/jpeg',10,$3) returning id", [who, `users/${who}/${n}.jpg`, status]);
  return rows[0].id;
}
const make = async (over = {}) => (await invoke(c.create, 'admin', { body: { title: 'Salad every day', startsOn: today, endsOn: addDays(today, 89), ...over } })).id;
const add = async (who, id, uploadId) => invoke(c.addEntry, who, { params: { id }, body: { uploadId: uploadId ?? (await photo(who)) } });
/** Days done earlier, put in directly: the API only ever takes today's. */
const past = async (who, id, days) => { for (const d of days) await query('insert into event_entries (event_id, member_id, day, upload_id) values ($1,$2,$3,$4)', [id, who, addDays(today, -d), await photo(who)]); };

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, name] of [['m1', 'Anu Nair'], ['m2', 'Biju Thomas'], ['m3', 'Chitra Rao'], ['m4', 'Dev Hidden']])
    await query("insert into members (user_id,name,email,role,email_verified) values ($1,$2,$3,'member',true)", [id, name, `${id}@example.com`]);
  await query("update members set leaderboard_hidden = true where user_id = 'm4'");
  today = await require('../services/progress').gymToday();
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('ranking: most days, then the longest run, then a shared place', () => {
  const d = (...x) => x.map((i) => `2026-01-0${i}`);
  const ranked = service.rank([{ name: 'gap', days: d(1, 3, 5) }, { name: 'run', days: d(1, 2, 3) }, { name: 'most', days: d(1, 2, 4, 5) }, { name: 'also', days: d(5, 6, 7) }, { name: 'none', days: [] }]);
  assert.deepEqual(ranked.map((r) => [r.name, r.rank, r.days, r.streak]), [['most', 1, 4, 2], ['also', 2, 3, 3], ['run', 2, 3, 3], ['gap', 4, 3, 1], ['none', 5, 0, 0]]);
});

test('the admin\'s form: a name, sensible days, and a picture that arrived', async () => {
  await assert.rejects(make({ title: 'ab' }), { code: 'INVALID_VALUE' });
  await assert.rejects(make({ startsOn: addDays(today, -1) }), { code: 'INVALID_DATE' });
  await assert.rejects(make({ endsOn: addDays(today, -1) }), { code: 'INVALID_DATE' });
  await assert.rejects(make({ endsOn: addDays(today, 400) }), { code: 'INVALID_DATE' });
  await assert.rejects(make({ imageKey: 'users/m1/1.jpg' }), { code: 'INVALID_VALUE' });
  const { key } = await invoke(c.startImageUpload, 'admin', { body: { contentType: 'image/png', size: 5 } });
  await assert.rejects(make({ imageKey: key }), { code: 'NOT_UPLOADED' });
  files.set(key, { size: 5 });
  const id = await make({ imageKey: key });
  assert.equal((await invoke(c.mine, 'm1')).events[0].image, `https://storage.test/${key}`);
  await invoke(c.remove, 'admin', { params: { id } });
  assert.equal(files.has(key), false);
  assert.deepEqual((await invoke(c.mine, 'm1')).events, []);
});

test('join, one photo a day, results only when it is over', async () => {
  const id = await make();
  const params = { id };
  await assert.rejects(add('m1', id), { code: 'NOT_JOINED' });
  for (const who of ['m1', 'm2', 'm3', 'm4']) await invoke(c.join, who, { params });
  await invoke(c.join, 'm1', { params });
  await assert.rejects(add('m1', id, await photo('m2')), { code: 'INVALID_VALUE' }, 'someone else\'s photo');
  await assert.rejects(add('m1', id, await photo('m1', 'pending')), { code: 'INVALID_VALUE' });

  const used = await photo('m1');
  await add('m1', id, used);
  const spare = await photo('m1');
  await assert.rejects(add('m1', id, spare), { code: 'ALREADY_ADDED' }, 'one photo a day');
  let mine = await add('m1', id, used);
  assert.equal(mine.event.myDays, 1, 'sending the same one again is fine');
  assert.equal(mine.event.doneToday, true);
  assert.equal(mine.results, null, 'no standings while it is on');
  const [home] = (await invoke(c.mine, 'm1')).events;
  assert.deepEqual([home.status, home.day, home.totalDays, home.joined, home.doneToday, home.people], ['live', 1, 90, true, true, 4]);

  await query('update events set starts_on = starts_on - 10 where id = $1', [id]);
  await past('m1', id, [1, 2]);
  await past('m2', id, [1, 2, 3, 4]);
  await past('m4', id, [1, 2, 3, 4, 5, 6]);

  // The admin sees everyone, hidden or not, and can take away a photo that does not count.
  const board = await invoke(c.adminDetail, 'admin', { params });
  assert.deepEqual(board.people.map((p) => [p.memberId, p.days]), [['m4', 6], ['m2', 4], ['m1', 3], ['m3', 0]]);
  await invoke(c.removeEntry, 'admin', { params: { id: 'm2', eid: id, day: addDays(today, -4) } });
  assert.equal((await invoke(c.memberEntries, 'admin', { params: { id: 'm2', eid: id } })).entries.length, 3);

  // Photos in an event outlive the cleanup of unused ones; the refused one goes.
  await query("update uploads set created_at = now() - interval '5 days'");
  await cleanup.run();
  assert.equal((await query('select 1 from uploads where id = $1', [spare])).rowCount, 0);
  assert.equal((await invoke(c.detail, 'm1', { params })).entries.length, 3);

  await invoke(c.end, 'admin', { params });
  await assert.rejects(invoke(c.end, 'admin', { params }), { code: 'EVENT_ENDED' });
  await assert.rejects(add('m1', id), { code: 'EVENT_ENDED' });
  mine = await invoke(c.detail, 'm1', { params });
  assert.equal(mine.event.status, 'ended');
  // Level on days (3 each) and on the run: they share first. Hidden and no-day members are left out.
  assert.deepEqual(mine.results.map((r) => [r.rank, r.name, r.days, r.you]), [[1, 'Anu', 3, true], [1, 'Biju', 3, false]]);
  assert.deepEqual(Object.keys(mine.results[0]).sort(), ['days', 'image', 'name', 'rank', 'streak', 'you']);

  // The results stay on Home for two weeks.
  assert.equal((await invoke(c.mine, 'm3')).events.length, 1);
  await query('update events set ends_on = ends_on - 15, starts_on = starts_on - 15 where id = $1', [id]);
  assert.equal((await invoke(c.mine, 'm3')).events.length, 0);
  await invoke(c.remove, 'admin', { params });
});

test('everyone who joined sees the photos, and can report one or block its member', async () => {
  const id = await make();
  const params = { id };
  const see = async (who, q) => invoke(c.feed, who, { params, query: q });
  await assert.rejects(see('m1'), { code: 'NOT_JOINED' });
  for (const who of ['m1', 'm2', 'm3', 'm4']) await invoke(c.join, who, { params });
  await query('update events set starts_on = starts_on - 30 where id = $1', [id]);
  for (const who of ['m2', 'm3', 'm4']) await add(who, id);
  let feed = await see('m1');
  assert.deepEqual(feed.photos.map((p) => p.name), ['Chitra', 'Biju'], 'newest first, without the hidden member');
  assert.equal(JSON.stringify(feed.photos).includes('"m2"'), false);
  assert.deepEqual(Object.keys(feed.photos[0]).sort(), ['count', 'createdAt', 'day', 'id', 'image', 'mine', 'name', 'url']);
  assert.deepEqual((await see('m4')).photos.map((p) => p.mine), [true, false, false], 'they see their own');
  assert.equal((await invoke(c.detail, 'm1', { params })).event.peopleToday, 3);

  const [chitra, biju] = feed.photos;
  const act = (fn, who, pid, body) => invoke(fn, who, { params: { pid }, body });
  await assert.rejects(act(c.reportPhoto, 'm2', biju.id, { reason: 'spam' }), { code: 'NOT_FOUND' }, 'their own');
  await assert.rejects(act(c.reportPhoto, 'm1', biju.id, { reason: 'x' }), { code: 'INVALID_VALUE' });
  await act(c.reportPhoto, 'm1', biju.id, { reason: 'spam' });
  assert.deepEqual((await see('m1')).photos.map((p) => p.name), ['Chitra']);
  assert.equal((await see('m3')).photos.length, 2, 'others still see it');
  const [report] = (await invoke(c.adminDetail, 'admin', { params })).reports;
  assert.deepEqual([report.memberId, report.reasons, report.people], ['m2', ['spam'], 1]);
  assert.equal((await invoke(c.list, 'admin')).events.find((e) => e.id === id).reports, 1);
  await invoke(c.keepPhoto, 'admin', { params: { id, pid: biju.id } });
  assert.equal((await invoke(c.adminDetail, 'admin', { params })).reports.length, 0);
  await act(c.blockOwner, 'm1', chitra.id);
  assert.equal((await see('m1')).photos.length, 0);
  await query('delete from member_blocks');
  await invoke(c.leave, 'm1', { params });
  await assert.rejects(act(c.reportPhoto, 'm1', chitra.id, { reason: 'spam' }), { code: 'NOT_FOUND' }, 'not in it');

  await past('m2', id, Array.from({ length: 24 }, (_, i) => i + 1));
  const first = await see('m3');
  const second = await see('m3', { before: first.photos.at(-1).id });
  assert.deepEqual([first.photos.length, first.hasMore, second.photos.length, second.hasMore], [20, true, 6, false]);
  assert.equal(new Set([...first.photos, ...second.photos].map((p) => p.id)).size, 26);
  await query('delete from events');
});

test('an event ends by itself after its last day; its first day is fixed once it is on', async () => {
  const id = await make({ endsOn: addDays(today, 5) });
  const change = (body) => invoke(c.update, 'admin', { params: { id }, body: { title: 'Salad', startsOn: today, endsOn: addDays(today, 5), ...body } });
  await assert.rejects(change({ startsOn: addDays(today, 1) }), { code: 'INVALID_DATE' });
  await change({ endsOn: addDays(today, 9) });
  await query('update events set starts_on = starts_on - 20, ends_on = $2 where id = $1', [id, addDays(today, -1)]);
  await assert.rejects(invoke(c.join, 'm1', { params: { id } }), { code: 'EVENT_ENDED' });
  await assert.rejects(change(), { code: 'EVENT_ENDED' });
  await invoke(c.remove, 'admin', { params: { id } });
});

test('not started yet: join but no photo; leaving takes the days; deleting an account too', async () => {
  const soon = await make({ startsOn: addDays(today, 3) });
  await invoke(c.join, 'm1', { params: { id: soon } });
  await assert.rejects(add('m1', soon), { code: 'EVENT_NOT_STARTED' });
  await assert.rejects(invoke(c.end, 'admin', { params: { id: soon } }), { code: 'EVENT_NOT_STARTED' });
  const id = await make();
  for (const who of ['m1', 'm3']) { await invoke(c.join, who, { params: { id } }); await add(who, id); }
  assert.equal((await invoke(c.leave, 'm1', { params: { id } })).event.myDays, 0);
  await accounts.deleteAllData('m3');
  assert.equal((await query('select count(*)::int n from event_entries where event_id = $1', [id])).rows[0].n, 0);
  await query('delete from events');
});

test('messages: each goes out once, from 9 in the morning, to the right people', async () => {
  // Let the runs that the calls above started finish.
  await new Promise((r) => setTimeout(r, 300));
  await query("insert into events (title, starts_on, ends_on, created_by) values ('Walk', $1, $2, 'admin')", [today, addDays(today, 9)]);
  const { rows: [{ id }] } = await query('select id from events');
  told.length = 0;
  assert.deepEqual(await service.run({ day: today, hour: 7 }), { started: 0, ended: 0 });
  await service.run({ day: today, hour: 9 });
  await service.run({ day: today, hour: 10 });
  assert.deepEqual(told.sort(), [['on', 'm1', 10], ['on', 'm2', 10], ['on', 'm4', 10]]);
  await invoke(c.join, 'm1', { params: { id } });
  await invoke(c.join, 'm2', { params: { id } });
  await add('m1', id);
  told.length = 0;
  await service.run({ day: addDays(today, 10), hour: 9 });
  await service.run({ day: addDays(today, 10), hour: 10 });
  assert.deepEqual(told.sort(), [['over', 'm1', 1, 1], ['over', 'm2', null, 0]]);
});
