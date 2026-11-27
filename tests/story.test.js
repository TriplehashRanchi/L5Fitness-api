/** Testimonials: the admin adds and deletes them, Home lists them, members cheer them. Disposable schema. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `story_test_${process.pid}_${Date.now()}`;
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
// Storage as a map of the files that have "arrived".
const files = new Map();
const removed = [];
stub('../services/storage', {
  signUpload: async (key) => `https://storage.test/up/${key}`,
  signDownload: async (key) => `https://storage.test/${key}`,
  stat: async (key) => files.get(key) ?? null,
  remove: async (key) => { removed.push(key); files.delete(key); },
});
const sc = require('../controllers/story.controller');
const accounts = require('../models/account.model');

const req = (id, { body = {}, params = {} } = {}) => ({ user: { id, name: id }, params, body });
async function invoke(fn, request) {
  let data;
  const response = { json: (v) => { data = v; }, status: () => response, set: () => response, end: () => {} };
  await fn(request, response);
  return data;
}
const add = (over = {}) => invoke(sc.add, req('local-admin', { body: { displayName: 'Ravi', text: 'Morning walks changed how my whole day feels.', ...over } }));
const home = async (id) => (await invoke(sc.home, req(id))).stories;

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, name] of [['m1', 'Anu Nair'], ['m2', 'Biju Thomas']])
    await query("insert into members (user_id,name,email,role,email_verified) values ($1,$2,$3,'member',true)", [id, name, `${id}@example.com`]);
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('adding: a name, sensible length, a real day number, no links or phone numbers', async () => {
  assert.deepEqual(await home('m1'), []);
  await assert.rejects(add({ displayName: 'a' }), { code: 'INVALID_NAME' });
  await assert.rejects(add({ text: 'too short' }), { code: 'INVALID_VALUE' });
  await assert.rejects(add({ text: 'x'.repeat(281) }), { code: 'INVALID_VALUE' });
  await assert.rejects(add({ text: 'Buy my plan at www.example.com today please' }), { code: 'INVALID_VALUE' });
  await assert.rejects(add({ text: 'Call me on 98765 43210 for my diet secrets' }), { code: 'INVALID_VALUE' });
  await assert.rejects(add({ programmeDay: 0 }), { code: 'INVALID_VALUE' });
  // A name in an Indian script, with its vowel signs, is a name.
  await add({ displayName: 'അനു', programmeDay: 30 });
});

test('Home lists them with the newest first, and another takes the lead on another day', async () => {
  await add({ displayName: 'Meena' });
  const today = await home('m1');
  assert.deepEqual(today.map((s) => s.name), ['Meena', 'അനു']);
  assert.deepEqual(Object.keys(today[0]).sort(), ['cheered', 'cheers', 'hasVideo', 'id', 'name', 'programmeDay', 'text']);
  await query('update story_days set day = day - 1');
  assert.equal((await home('m1'))[0].name, 'അനു');
});

test('cheers count once per member; deleting a story or an account takes its cheers', async () => {
  const [first] = await home('m1');
  const cheer = (who) => invoke(sc.cheer, req(who, { params: { id: first.id } }));
  assert.deepEqual(await cheer('m1'), { cheered: true, cheers: 1 });
  assert.deepEqual(await cheer('m1'), { cheered: true, cheers: 1 });
  assert.deepEqual(await cheer('m2'), { cheered: true, cheers: 2 });
  assert.deepEqual(await invoke(sc.uncheer, req('m1', { params: { id: first.id } })), { cheered: false, cheers: 1 });
  await accounts.deleteAllData('m2');
  assert.equal((await home('m1')).find((s) => s.id === first.id).cheers, 0);
  const drop = () => invoke(sc.remove, req('local-admin', { params: { id: first.id } }));
  await drop();
  await assert.rejects(drop(), { code: 'NOT_FOUND' });
  await assert.rejects(cheer('m1'), { code: 'NOT_FOUND' });
});

test('a video: only MP4 or MOV up to 50 MB, shown only once it has arrived, and deleted with its story', async () => {
  const start = (body) => invoke(sc.startUpload, req('local-admin', { body }));
  await assert.rejects(start({ contentType: 'image/png', size: 10 }), { code: 'UNSUPPORTED_TYPE' });
  await assert.rejects(start({ contentType: 'video/mp4', size: 51 * 1024 * 1024 }), { code: 'FILE_TOO_LARGE' });
  const { key } = await start({ contentType: 'video/mp4', size: 1000 });
  await assert.rejects(add({ videoKey: key }), { code: 'NOT_UPLOADED' });
  await assert.rejects(add({ videoKey: 'users/m1/other.mp4' }), { code: 'INVALID_VALUE' });
  files.set(key, { size: 1000, contentType: 'video/mp4' });
  await add({ displayName: 'Video', videoKey: key });
  await assert.rejects(add({ videoKey: key }), { code: 'INVALID_VALUE' });
  const [first] = await home('m1');
  assert.equal(first.hasVideo, true);
  assert.equal((await invoke(sc.video, req('m1', { params: { id: first.id } }))).url, `https://storage.test/${key}`);
  await invoke(sc.remove, req('local-admin', { params: { id: first.id } }));
  assert.deepEqual(removed, [key]);
});
