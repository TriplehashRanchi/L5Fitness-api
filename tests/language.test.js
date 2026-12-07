/**
 * The member's language: error messages, fixed sentences in answers, notifications and the AI coach, over real
 * HTTP against a disposable schema. Sign-in, storage, push and the AI model are stood in for: no network.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { Pool } = require('pg');
const express = require('express');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `lang_test_${process.pid}_${Date.now()}`;
const bootstrap = new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL });
const pool = new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL, options: `-c search_path=${schema},public` });
const query = (sql, args) => pool.query(sql, args);
const db = { query, transaction: async (work) => {
  const c = await pool.connect();
  try { await c.query('begin'); const r = await work(c); await c.query('commit'); return r; }
  catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}, createPool: () => pool };
function stub(file, exports) { require.cache[require.resolve(file)] = { id: require.resolve(file), filename: require.resolve(file), loaded: true, exports }; }
const phonePushes = [];
const browserPushes = [];
const asked = [];
stub('../services/db', db);
stub('../services/admin-session', { ADMIN_ID: 'local-admin', verify: async (t) => (t === 'admin' ? { id: 'local-admin', name: 'Admin', email: 'admin@example.com', image: null, emailVerified: true, localAdmin: true } : null), reportStatus() {}, unavailableReason: () => 'off' });
stub('../services/firebase-auth', { getSession: async (token) => (typeof token === 'string' && token.startsWith('u:') ? { user: { id: token.slice(2), name: token.slice(2), email: `${token.slice(2)}@example.com`, image: null, emailVerified: true } } : null) });
stub('../services/storage', { signDownload: async (k) => `https://files.example/${k}`, remove: async () => {} });
stub('../services/realtime', { resetMember: async () => {}, kick() {}, isOnline: () => false, toUser() {}, message() {}, read() {}, leaveGroups() {}, closeGroup() {}, groupMessage() {}, groupDeleted() {} });
stub('../services/push', { isExpoToken: () => true, sendToTokens: async (tokens, m) => { if (tokens.length) phonePushes.push(m); return { sent: tokens.length, failed: 0 }; } });
stub('../services/web-push', { isWebToken: () => true, configured: () => true, sendToTokens: async (tokens, m) => { if (tokens.length) browserPushes.push(m); return { sent: tokens.length, failed: 0 }; } });
class Never extends Error {}
stub('../services/ai-coach', {
  enabled: () => true, waitMinutes: () => null, countQuestion() {}, MODEL: 'test-model', getClient: () => null, thinking: () => ({}),
  answer: async (input) => { asked.push(input); return { text: '', refused: true }; },
  errors: { AuthenticationError: Never, PermissionDeniedError: Never, RateLimitError: Never, APIError: Never },
});

const routes = require('../routes');
const { notFound, errorHandler } = require('../middleware/errors');
const { apiLimiter } = require('../middleware/rate-limit');
const admin = require('../models/admin.model');
const notifyMember = require('../services/notify-member');
const language = require('../services/language');
const { SENTENCES, FIELDS } = require('../services/translations');
const vision = require('../services/meal-vision');
const today = new Date().toISOString().slice(0, 10);

const OTHERS = ['ml', 'ta', 'kn', 'te'];
const SCRIPT = { ml: /[ഀ-ൿ]/, ta: /[஀-௿]/, kn: /[ಀ-೿]/, te: /[ఀ-౿]/ };

let server; let base;
async function call(token, method, url, { body, raw, lang } = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    // fetch would add its own Accept-Language ("*"), which is what "no header" looks like here.
    headers: { ...(body || raw ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(lang ? { 'Accept-Language': lang } : {}) },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json };
}
const profile = (extra = {}) => ({ day: today, goal: 'lose', sex: 'female', birthDate: '1990-05-05', heightCm: 165, weightKg: 82, targetWeightKg: 72, activityLevel: 'light', dietType: 'vegetarian', shareWithDietitian: true, ...extra });
const settle = () => new Promise((r) => setTimeout(r, 200));
const latest = async (userId) => (await query(
  `select n.title, n.body, n.sender_name as "from" from notifications n join notification_recipients r on r.notification_id = n.id
   where r.user_id = $1 order by n.created_at desc limit 1`, [userId])).rows[0];
const speak = (id, lang) => query('update members set language = $2 where user_id = $1', [id, lang]);

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, role] of [['m1', 'member'], ['d1', 'dietitian']])
    await query('insert into members (user_id,name,email,role,email_verified) values ($1,$1,$2,$3,true)', [id, `${id}@example.com`, role]);
  const app = express();
  app.use(express.json());
  app.get('/boom', () => { throw new Error('secret detail'); });
  app.use('/limited', apiLimiter, (req, res) => res.json({}));
  app.use(routes);
  app.use(notFound);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('every sentence is translated into all four languages, with the same blanks and in the right script', () => {
  const blanks = (s) => [...new Set(s.match(/\{\w+\}/g) ?? [])].sort();
  for (const [table, keyed] of [[SENTENCES, true], [FIELDS, false]])
    for (const [english, entry] of Object.entries(table)) {
      assert.equal(entry.length, 4, english);
      OTHERS.forEach((lang, i) => {
        assert.match(entry[i], SCRIPT[lang], `${lang}: ${english}`);
        for (const other of OTHERS.filter((o) => o !== lang)) assert.doesNotMatch(entry[i], SCRIPT[other], `${lang} holds ${other} letters: ${english}`);
        if (keyed) assert.deepEqual(blanks(entry[i]), blanks(english), `${lang}: ${english}`);
      });
    }
});

test('only the app\'s own header values change the language: a browser\'s list stays English', () => {
  const asking = (value) => language.fromRequest({ headers: value === undefined ? {} : { 'accept-language': value } });
  for (const lang of OTHERS) assert.equal(asking(lang), lang);
  assert.equal(asking(' TA '), 'ta');
  for (const value of [undefined, '', 'en', '*', 'hi', 'ml-IN', 'ml-IN,ml;q=0.9,en;q=0.8', 'ta,en;q=0.9', 'constructor'])
    assert.equal(asking(value), 'en', String(value));
});

test('errors: translated for the app, exactly as before for English and no header, codes unchanged', async () => {
  const plain = await call(null, 'GET', '/me/profile');
  assert.deepEqual(plain, { status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'Please log in again.' } } });
  assert.deepEqual(await call(null, 'GET', '/me/profile', { lang: 'en' }), plain);
  assert.deepEqual(await call(null, 'GET', '/me/profile', { lang: 'en-IN,en;q=0.9' }), plain);
  for (const lang of OTHERS) {
    const r = await call(null, 'GET', '/me/profile', { lang });
    assert.equal(r.body.error.code, 'UNAUTHORIZED');
    assert.match(r.body.error.message, SCRIPT[lang]);
  }

  // A sentence with a variable, from a validation helper: the numbers stay, the field gets a word.
  const english = await call('u:m1', 'POST', '/water', { body: { amountMl: 9999, day: today } });
  assert.equal(english.body.error.message, '"amountMl" must be a whole number from 1 to 2000.');
  const tamil = await call('u:m1', 'POST', '/water', { body: { amountMl: 9999, day: today }, lang: 'ta' });
  assert.equal(tamil.body.error.code, 'INVALID_NUMBER');
  assert.match(tamil.body.error.message, /"தண்ணீர் அளவு" 1 முதல் 2000/);
  const choose = await call('u:m1', 'PUT', '/me/profile', { body: profile({ goal: 'fly' }), lang: 'kn' });
  assert.equal(choose.body.error.message, 'ಸರಿಯಾದ ಗುರಿ ಆಯ್ಕೆಮಾಡಿ.');

  for (const [options, url, code] of [[{}, '/nowhere', 'NOT_FOUND'], [{ raw: '{' }, '/nowhere', 'INVALID_JSON']]) {
    const r = await call('u:m1', options.raw ? 'POST' : 'GET', url, { ...options, lang: 'te' });
    assert.equal(r.body.error.code, code);
    assert.match(r.body.error.message, SCRIPT.te);
  }
  const quiet = console.error; console.error = () => {};
  const broken = await call(null, 'GET', '/boom', { lang: 'ml' });
  console.error = quiet;
  assert.equal(broken.body.error.code, 'INTERNAL');
  assert.match(broken.body.error.message, SCRIPT.ml);
  assert.doesNotMatch(broken.body.error.message, /secret/);

  // Admin-only console sentences are not translated.
  assert.equal(language.translate('ml', 'Type at least 2 letters to search.'), 'Type at least 2 letters to search.');
  assert.match(language.translate('ml', 'You have asked a lot for now. You can ask again in about 1 minute.'), /1 മിനിറ്റ്/);
  assert.match(language.translate('te', 'Your day 30 summary is ready on day 30 of your programme.'), /30వ రోజు.*30వ రోజున/);
});

test('the rate limit answers in the app\'s language', async () => {
  let last;
  for (let i = 0; i <= 600; i += 1) last = await call('flood', 'GET', '/limited', { lang: 'ta' });
  assert.equal(last.status, 429);
  assert.equal(last.body.error.code, 'TOO_MANY_ATTEMPTS');
  assert.match(last.body.error.message, SCRIPT.ta);
});

test('fixed sentences in answers: health review reasons, milestones, missions, meal notes', async () => {
  const saved = await call('u:m1', 'PUT', '/me/profile', { body: profile({ hasInjury: true, takesMedication: true }), lang: 'ml' });
  assert.deepEqual(saved.body.profile.reviewReasons, [SENTENCES.Injury[0], SENTENCES['Takes medication'][0]]);
  assert.deepEqual((await call('u:m1', 'GET', '/me/profile')).body.profile.reviewReasons, ['Injury', 'Takes medication']);

  const badges = (await call('u:m1', 'GET', `/me/milestones?today=${today}`, { lang: 'te' })).body.badges;
  assert.ok(badges.every((b) => SCRIPT.te.test(b.how)), 'how each badge is earned');
  assert.equal(badges.find((b) => b.code === 'first_step').title, 'First step', 'titles are the app\'s to translate');

  const cohort = (await call('admin', 'POST', '/admin/cohorts', { body: { name: 'Kochi' } })).body.cohort;
  await call('admin', 'POST', '/admin/missions', { body: { title: 'Walk week', metric: 'steps', goal: 1000, startsOn: today, endsOn: today } });
  const joined = await call('u:m1', 'POST', `/me/communities/${cohort.id}/join`, { body: { displayName: 'Anu', agree: true }, lang: 'ml' });
  assert.deepEqual([joined.body.missions[0].metricLabel, joined.body.missions[0].unit, joined.body.missions[0].title], [SENTENCES.Steps[0], SENTENCES.steps[0], 'Walk week']);

  const { rows } = await query(`insert into foods (slug, category, region, diet, names, portions, oil_matters, coconut_matters)
    values ('test_idli', 'tiffin', 'general', 'veg', $1::jsonb, $2::jsonb, false, false) returning id`,
    [JSON.stringify({ en: 'Idli', ml: 'ഇഡ്ഡലി' }), JSON.stringify([{ id: 'each', unit: 'each', kcal: [35, 60], protein: [1.5, 2.5] }])]);
  const meal = { mealType: 'breakfast', day: today, eatenAt: new Date().toISOString(), items: [{ foodId: rows[0].id, portionId: 'each', count: 3 }] };
  assert.equal((await call('u:m1', 'POST', '/meals', { body: meal, lang: 'ml' })).body.meal.note, 'ഇഡ്ഡലി ×3');
  await call('u:m1', 'POST', '/meals', { body: { ...meal, note: 'My idli' } });
  const notes = async (lang) => (await call('u:m1', 'GET', `/meals?day=${today}`, { lang })).body.meals.map((m) => m.note);
  assert.deepEqual(await notes(), ['Idli ×3', 'My idli'], 'saved in English, and a typed note stays as typed');
  assert.deepEqual(await notes('ml'), ['ഇഡ്ഡലി ×3', 'My idli']);
  assert.deepEqual(await notes('ta'), ['Idli ×3', 'My idli'], 'a food with no name in that language keeps its English one');
});

test('the AI coach and photo suggestions are told the app language, and the safety rules stay', async () => {
  const reply = await call('u:m1', 'POST', '/ai/chat', { body: { messages: [{ role: 'user', content: 'hello' }], day: today }, lang: 'kn' });
  assert.match(reply.body.reply, SCRIPT.kn, 'the fixed refusal sentence');
  assert.match(asked.at(-1).about, /App language: Kannada\. Reply in Kannada unless they write in another language\./);
  await call('u:m1', 'POST', '/ai/chat', { body: { messages: [{ role: 'user', content: 'hello' }], day: today } });
  assert.match(asked.at(-1).about, /App language: English/);

  const brief = fs.readFileSync(path.join(__dirname, '../services/ai-coach.js'), 'utf8');
  assert.match(brief, /Reply in their app language/);
  assert.match(brief, /Every health and safety rule below applies in full in whatever language/);
  assert.match(brief, /India 112; UAE 998 for an ambulance/);
  assert.match(brief, /Do not help with crash diets/);

  let sent;
  const client = { responses: { create: async (request) => { sent = request; return { output_text: '{"items":[]}' }; } } };
  await vision.suggest({ client, model: 'test-model', imageUrl: 'https://files.example/x.jpg', library: [], language: 'ta' });
  assert.match(sent.instructions, /app language is Tamil/);
  assert.match(sent.instructions, /Never give calories/);
});

test('notifications are written in the reader\'s saved language; browsers and people with none get English', async () => {
  await admin.setAssignment('m1', 'd1', 'local-admin');
  await query("insert into push_tokens (token, user_id, platform) values ('phone-d1', 'd1', 'android'), ('browser-d1', 'd1', 'web')");
  assert.equal((await call('u:d1', 'PUT', '/me/language', { body: { language: 'ta' } })).status, 200);

  notifyMember.callBooked('d1', { id: 'm1', name: 'Anu Joseph' }, '2026-11-26T04:30:00Z');
  await settle();
  const tamil = await latest('d1');
  assert.equal(tamil.title, 'Anu Joseph அழைப்பைப் பதிவு செய்தார்');
  assert.match(tamil.body, /நவ.*\(இந்திய நேரம்\)\./, 'the date is written the Tamil way');
  assert.equal(tamil.from, 'Anu Joseph');
  assert.equal(phonePushes.at(-1).title, tamil.title);
  assert.equal(browserPushes.at(-1).title, 'Anu Joseph booked a call');
  assert.match(browserPushes.at(-1).body, /^Thu, 26 Nov.*\(India time\)\.$/);

  // No saved language: exactly the English of before.
  notifyMember.pausedByStaff('m1', { id: 'd1', name: '' });
  await settle();
  assert.deepEqual(await latest('m1'), { title: 'Your plan is paused', body: 'Rest and recover. Your reminders are off. Your dietitian will tell you when to restart.', from: 'Your dietitian' });

  await speak('m1', 'ml');
  notifyMember.chatFromDietitian('m1', { id: 'd1', name: '' }, 'See you at 6, bring your report');
  await settle();
  const chat = await latest('m1');
  assert.equal(chat.body, 'See you at 6, bring your report', 'what a person typed stays as typed');
  assert.equal(chat.title, `${SENTENCES['Your dietitian'][0]} സന്ദേശം അയച്ചു`);
  assert.equal(chat.from, SENTENCES['Your dietitian'][0]);
});

test('every notification fits the database limits in every language, even with long names', async () => {
  const long = 'Venkatanarasimharajuvaripeta Subramaniam Balakrishnan Nair';
  const person = { id: 'm1', name: long };
  const staff = { id: 'd1', name: long };
  const boss = { id: 'local-admin', role: 'admin', name: 'Admin' };
  const at = '2026-09-30T18:29:00Z';
  const warnings = [];
  const quiet = console.warn; console.warn = (...a) => warnings.push(a.join(' '));
  let made = 0;
  try {
    for (const lang of ['en', ...OTHERS]) {
      await query('update members set language = $1', [lang]);
      const before = (await query('select count(*)::int n from notifications')).rows[0].n;
      // A fresh reader for each kind of quiet time: these go to d1 or m1 without one.
      notifyMember.assigned('m1', long, boss);
      notifyMember.assigned('m1', null, boss);
      notifyMember.clientsAssigned('d1', 1, long, boss);
      notifyMember.clientsAssigned('d1', 1, null, boss);
      notifyMember.clientsAssigned('d1', 100, null, boss);
      for (const reason of ['illness', 'injury', 'clinician', 'other']) notifyMember.pauseStarted('d1', person, reason);
      notifyMember.restartRequested('d1', person);
      notifyMember.pausedByStaff('m1', staff);
      notifyMember.resumed('m1', staff);
      notifyMember.casesOpened('d1', 1);
      notifyMember.casesOpened('d1', 100);
      notifyMember.cancelRequested('d1', person);
      notifyMember.callBooked('d1', person, at);
      notifyMember.callGivenBack('d1', person, at);
      notifyMember.callCancelled('m1', staff, at);
      notifyMember.liveCancelled('m1', long.repeat(2), at);
      for (const title of ['Your video call is in about an hour', 'Your call is in about an hour', 'A client call is in about an hour'])
        notifyMember.reminder('m1', notifyMember.words(title), at);
      notifyMember.reminder('m1', notifyMember.words('Live session soon: {title}', { title: long.slice(0, 50) }), at);
      made = 23;
      // The ones with a quiet time are sent once per person: use a new key for each language.
      const reader = `m-${lang}`;
      await query('insert into members (user_id, name, email, role, language) values ($1, $1, $1, $2, $3)', [reader, 'member', lang]);
      notifyMember.dietUpdated(reader, staff);
      notifyMember.trainingUpdated(reader, staff, long.repeat(2));
      notifyMember.targetsUpdated(reader, staff);
      notifyMember.checkIn(reader, 'no_first_action');
      notifyMember.checkIn(reader, 'no_agreed_action');
      notifyMember.chatFromDietitian(reader, staff, 'x'.repeat(500));
      made += 6;
      await new Promise((r) => setTimeout(r, 800));
      assert.equal((await query('select count(*)::int n from notifications')).rows[0].n - before, made, `${lang}: ${warnings.join('\n')}`);
    }
  } finally {
    console.warn = quiet;
  }
  // Fixed sentences are never cut off: only a typed name, title or message may be shortened.
  const { rows } = await query("select body from notifications where body like '%…' and body not like 'xxx%'");
  assert.deepEqual(rows, []);
  const titles = (await query("select title from notifications where title like '%…'")).rows;
  assert.deepEqual(titles.filter((t) => !t.title.includes(':')), [], 'a long name is shortened inside the sentence, not the sentence');
});
