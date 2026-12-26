/** The calorie tracker: what counts as eaten, photos getting their calories, and the lighter day after eating over. Disposable schema. */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
process.env.OPENAI_API_KEY = 'test';
for (const k of ['DATABASE_URL', 'FIREBASE_PROJECT_ID', 'AWS_ENDPOINT_URL_S3', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION', 'S3_BUCKET']) process.env[k] ??= 'http://127.0.0.1:9/test';
const schema = `calorie_test_${process.pid}_${Date.now()}`;
const bootstrap = new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL });
const pool = new Pool({ connectionString: process.env.COACHING_TEST_DATABASE_URL, options: `-c search_path=${schema},public` });
const query = (sql, args) => pool.query(sql, args);
const transaction = async (work) => {
  const c = await pool.connect();
  try { await c.query('begin'); const r = await work(c); await c.query('commit'); return r; }
  catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
};
const stub = (file, exports) => { const at = require.resolve(file); require.cache[at] = { id: at, filename: at, loaded: true, exports }; };
stub('../services/db', { query, transaction });
stub('../services/storage', { signDownload: async (key) => `https://files.example/${key}` });
const told = [];
stub('../services/notify-member', { lighterDay: (id, what) => told.push({ id, ...what }), aiPlanReady() {} });

const coach = require('../services/ai-coach');
const calorie = require('../models/calorie.model');
const calories = require('../services/calories');
const analysis = require('../services/meal-analysis');
const planner = require('../services/ai-planner');
const plans = require('../models/ai-planner.model');

// The AI: each test says what it answers. `asked` keeps what it was sent.
let answer; const asked = [];
coach.getClient = () => ({ responses: { create: async (args) => { asked.push(args); return { output_text: JSON.stringify(await answer(args)) }; } } });

const DAY = '2026-12-10'; const NEXT = '2026-12-11';
/** 00:20 on NEXT in India. */
const MIDNIGHT = new Date('2026-12-10T18:50:00Z');
const at = (iso) => new Date(iso);

async function person(id, { profile = {}, dietitian = false } = {}) {
  const p = { goal: 'lose', sex: 'female', birth: '1994-01-01', cm: 165, kg: 70, notes: null, meds: false, preg: 'no', ...profile };
  await query("insert into members (user_id,name,email,role,time_zone) values ($1,$1,$1,'member','Asia/Kolkata')", [id]);
  await query(`insert into body_profiles (user_id,goal,sex,birth_date,height_cm,weight_kg,target_weight_kg,start_weight_kg,activity_level,diet_type,medical_notes,takes_medication,pregnancy_status)
    values ($1,$2,$3,$4,$5,$6,60,72,'light','vegetarian',$7,$8,$9)`, [id, p.goal, p.sex, p.birth, p.cm, p.kg, p.notes, p.meds, p.preg]);
  await query('insert into client_targets (member_id, calories, updated_by) values ($1, 2000, $1)', [id]);
  if (dietitian) await query('insert into client_assignments (member_id, dietitian_id, accepted_at, assigned_by) values ($1, $2, now(), $2)', [id, 'd1']);
}
const plan = async (id, day, slot, kcal, by = 'l5-coach') => (await query('insert into diet_items (member_id, plan_day, meal_slot, title, calories, created_by) values ($1,$2,$3,$4,$5,$6) returning id', [id, day, slot, `Usual ${slot}`, kcal, by])).rows[0].id;
const fullDay = async (id, day, by) => { for (const [slot, kcal] of [['breakfast', 450], ['lunch', 650], ['snack', 250], ['dinner', 650]]) await plan(id, day, slot, kcal, by); };
const train = (id, day) => query("insert into client_training_plans (member_id, plan_day, title, duration_min, kcal_estimate, instructions, created_by) values ($1,$2,'Lower body',40,200,'- Squat: 3 x 12','l5-coach')", [id, day]);
const ate = async (id, day, type, kcal, extra = {}) => (await query(
  'insert into meals (user_id, meal_type, local_day, eaten_at, note, kcal_min, kcal_max, is_extra, replaces_item_id) values ($1,$2,$3,now(),$4,$5,$5,$6,$7) returning id',
  [id, type, day, extra.note ?? null, kcal, !!extra.extra, extra.item ?? null])).rows[0].id;
const lighterPlan = (total) => ({
  meals: [['breakfast', 0.25], ['lunch', 0.35], ['snack', 0.1], ['dinner', 0.3]].map(([mealSlot, part]) => ({ mealSlot, title: `Light ${mealSlot}`, details: 'x', calories: Math.round(total * part) })),
  workout: { title: 'Lower body and walk', focus: 'lower', durationMin: 120, kcal: 260, warmup: ['walk'], exercises: [{ name: 'Squat', sets: 3, reps: '12', restSec: 60, homeSwap: null }], cooldown: ['stretch'], tips: ['slow'] },
  summary: 'A lighter day.',
});
const kcalOn = async (id, day) => (await query('select coalesce(sum(calories),0)::int n from diet_items where member_id=$1 and plan_day=$2', [id, day])).rows[0].n;
const row = async (id, day = DAY) => (await calorie.closedDays(id, day, day))[0];

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  await query("insert into members (user_id,name,email,role) values ('d1','d1','d1','dietitian')");
});
beforeEach(async () => { asked.length = 0; told.length = 0; answer = () => lighterPlan(1500); await query("delete from members where role = 'member'"); for (const t of ['meals', 'diet_items', 'body_profiles', 'client_training_plans', 'client_targets', 'client_assignments', 'calorie_days', 'meal_analyses']) await query(`delete from ${t}`); });
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('what was eaten: ticks, swaps, extras and own meals, none of them twice', () => {
  const item = (id, mealSlot, kcal, done = true) => ({ id, mealSlot, calories: kcal, done });
  const meal = (mealType, kcal, more = {}) => ({ mealType, kcalMin: kcal, kcalMax: kcal, ...more });
  const total = (items, meals) => { const e = calories.eatenIn(items, meals); return [e.kcal, e.unknown]; };
  assert.deepEqual(total([item('a', 'breakfast', 300), item('b', 'lunch', 500, false)], []), [300, 0], 'only what is ticked');
  assert.deepEqual(total([item('a', 'breakfast', 300)], [meal('breakfast', 700, { replacesItemId: 'a' })]), [700, 0], 'eaten instead');
  assert.deepEqual(total([item('a', 'breakfast', 300)], [meal('snack', 200, { isExtra: true })]), [500, 0], 'on top of the plan');
  assert.deepEqual(total([item('a', 'lunch', 500)], [meal('lunch', 600)]), [600, 0], 'a photo of the planned lunch is not a second lunch');
  assert.deepEqual(total([item('a', 'lunch', 500)], [meal('lunch', null)]), [500, 0], 'a photo without calories falls back to the plan');
  assert.deepEqual(total([], [meal('lunch', 600), meal('dinner', null)]), [600, 1]);
  assert.deepEqual(total([], []), [0, 0]);
});

test('2,000 allowed and 2,500 eaten makes 1,500, inside the safe limits', () => {
  const next = (base, eaten, sex = 'female') => calories.lighterDay({ base, eaten, sex })?.next;
  assert.equal(next(2000, 2500), 1500);
  assert.equal(next(2000, 2200), 1800);
  assert.equal(next(2000, 2099), undefined, 'close enough');
  assert.equal(next(2000, 4500), 1500, 'never more than 500 less');
  assert.equal(next(1600, 2600), 1200, 'never more than a quarter less');
  assert.equal(next(1300, 1800), 1200, 'never under 1,200');
  assert.equal(next(1800, 2400, 'male'), 1500, 'never under 1,500 for men');
  assert.equal(next(1220, 1800), null, 'no room to cut');
});

test('some people are never put on a lighter day', () => {
  const p = { goal: 'lose', sex: 'female', weightKg: 70, heightCm: 165 };
  const why = (more = {}, age = 30, rest = {}) => calories.holdReason({ p: { ...p, ...more }, ...rest }, age);
  assert.equal(why(), null);
  assert.equal(why({}, 17), 'age');
  assert.equal(why({}, null), 'age');
  assert.equal(why({ pregnancyStatus: 'pregnant' }), 'pregnancy');
  assert.equal(why({ pregnancyStatus: 'breastfeeding' }), 'pregnancy');
  assert.equal(why({ weightKg: 48 }), 'low_weight');
  assert.equal(why({ goal: 'gain' }), 'goal_gain');
  for (const health of [{ takesMedication: true }, { hasInjury: true }, { hasRestriction: true }, { medicalNotes: 'Diabetic since 2019' }]) assert.equal(why(health), 'health');
  assert.equal(why({}, 30, { lasting: [{ note: 'I had bulimia' }] }), 'health');
  assert.equal(why({}, 30, { pause: { reason: 'illness' } }), 'paused');
  assert.equal(why({}, 30, { hardDays: 3 }), 'hard_week');
});

test('at midnight a day over makes the next day lighter: food and workout, once, and told in the morning', async () => {
  await person('m1');
  await fullDay('m1', DAY); await fullDay('m1', NEXT); await train('m1', NEXT);
  await ate('m1', DAY, 'lunch', 2500);
  assert.deepEqual(await calories.run(at('2026-12-10T17:30:00Z')), { closed: 1, lighter: 0, failed: 0 }, '11 pm: only the day before is closed');
  assert.deepEqual(await calories.run(MIDNIGHT), { closed: 1, lighter: 1, failed: 0 });
  const r = await row('m1');
  assert.deepEqual([r.status, r.baseKcal, r.eatenKcal, r.nextKcal], ['adjusted', 2000, 2500, 1500]);
  assert.ok(Math.abs((await kcalOn('m1', NEXT)) - 1500) <= 5);
  const w = (await query("select title, duration_min from client_training_plans where member_id='m1' and plan_day=$1", [NEXT])).rows[0];
  assert.deepEqual([w.title, w.duration_min], ['Lower body and walk', 60], 'never more than 20 minutes longer');
  const text = asked[0].input[0].content[0].text;
  assert.match(text, /A LIGHTER DAY: yesterday they ate about 2500 kcal, 500 more than their usual 2000/);
  assert.match(text, /Usual breakfast/); assert.match(text, /Squat: 3 x 12/);

  assert.equal(asked.length, 1);
  assert.deepEqual(await calories.run(MIDNIGHT), { closed: 0, lighter: 0, failed: 0 });
  assert.equal(asked.length, 1, 'a closed day costs nothing more');
  assert.equal(told.length, 0, 'nobody is woken at midnight');
  await calories.run(at('2026-12-11T02:00:00Z')); await calories.run(at('2026-12-11T02:10:00Z'));
  assert.deepEqual(told, [{ id: 'm1', over: 500, kcal: 1500 }]);

  const now = await calories.forDay('m1', NEXT);
  assert.deepEqual([now.target, now.base, now.lighter, now.eaten, now.left, now.yesterday], [1500, 2000, true, 0, 1500, { eaten: 2500, base: 2000 }]);
});

test('a day inside its calories, or with nothing logged, costs no AI call', async () => {
  await person('m1'); await person('m2');
  await fullDay('m1', NEXT); await fullDay('m2', NEXT);
  await ate('m1', DAY, 'lunch', 2050);
  await calories.run(MIDNIGHT);
  assert.equal((await row('m1')).status, 'ok');
  assert.deepEqual([(await row('m2')).status, (await row('m2')).eatenKcal], ['unlogged', null]);
  assert.equal(asked.length, 0);
});

test('a dietitian\'s plan is left alone and they see the suggestion', async () => {
  await person('m1', { dietitian: true });
  await fullDay('m1', NEXT, 'd1');
  await ate('m1', DAY, 'dinner', 2500);
  await calories.run(MIDNIGHT);
  const r = await row('m1');
  assert.deepEqual([r.status, r.nextKcal], ['suggested', 1500]);
  assert.equal(await kcalOn('m1', NEXT), 2000);
  assert.equal(asked.length, 0);
  assert.equal((await calories.forDay('m1', NEXT)).target, 2000, 'the member\'s own number does not move');
  assert.equal((await calories.range('m1', NEXT, 2))[0].suggested, 1500);
});

test('two lighter days at most, and eating normally on a lighter day is not over', async () => {
  await person('m1');
  await fullDay('m1', NEXT);
  for (const day of ['2026-12-08', '2026-12-09']) await query("insert into calorie_days (member_id, day, base_kcal, eaten_kcal, status, next_kcal) values ('m1',$1,2000,2500,'adjusted',1500)", [day]);
  const lunch = await ate('m1', DAY, 'lunch', 2500);
  await calories.run(MIDNIGHT);
  assert.deepEqual([(await row('m1')).status, (await row('m1')).note], ['held', 'two_in_row']);
  await query('delete from calorie_days where day = $1', [DAY]);
  await query('update meals set kcal_min = 2000, kcal_max = 2000 where id = $1', [lunch]);
  await calories.run(MIDNIGHT);
  assert.equal((await row('m1')).status, 'ok', '2,000 on a 1,500 day');
  assert.equal(asked.length, 0);
});

test('when the AI fails or misses the total, the usual plan stays, and it is tried three times', async () => {
  await person('m1');
  await fullDay('m1', NEXT);
  await ate('m1', DAY, 'lunch', 2500);
  answer = () => { throw new Error('down'); };
  await calories.run(MIDNIGHT);
  assert.equal(await row('m1'), undefined);
  answer = () => lighterPlan(2100);
  await calories.run(MIDNIGHT);
  assert.equal(await kcalOn('m1', NEXT), 2000);
  await calories.run(MIDNIGHT);
  assert.equal((await row('m1')).status, 'failed');
  assert.equal((await calories.forDay('m1', NEXT)).target, 2000);
});

test('a server that was down at night does not change a day already under way', async () => {
  await person('m1');
  await fullDay('m1', NEXT);
  await ate('m1', DAY, 'lunch', 2500);
  await calories.run(at('2026-12-11T06:00:00Z'));
  assert.equal((await row('m1')).status, 'late');
  assert.equal(asked.length, 0);
});

test('someone unwell on a lighter day goes back to their usual calories', async () => {
  await person('m1');
  await fullDay('m1', NEXT);
  await ate('m1', DAY, 'lunch', 2500);
  await calories.run(MIDNIGHT);
  answer = () => ({ ...lighterPlan(2000), workout: null });
  assert.equal((await planner.replan('m1', NEXT, 'I have fever')).ok, true);
  assert.equal((await calories.forDay('m1', NEXT)).lighter, false);
  assert.equal((await row('m1')).note, 'unwell');
  assert.doesNotMatch(asked.at(-1).input[0].content[0].text, /A LIGHTER DAY/);
});

test('a photo or a note saved without calories gets them; the member\'s own numbers are never touched', async () => {
  await person('m1');
  const today = new Date().toISOString().slice(0, 10);
  const food = (name, grams, k, more = {}) => ({ slug: null, portionId: null, name, unit: 'plate', count: 1, grams, kcalPer100g: k, proteinPer100g: 5, confidence: 'high', ...more });
  answer = () => ({ items: [food('Biryani', 300, 180)] });
  const note = await ate('m1', today, 'lunch', null, { note: 'biryani' });
  const mine = await ate('m1', today, 'dinner', 400, { note: 'roti' });
  assert.equal(await analysis.run(), 1);
  const get = async (id) => (await query('select kcal_min, kcal_max, note, items from meals where id = $1', [id])).rows[0];
  assert.deepEqual([(await get(note)).kcal_min, (await get(note)).kcal_max, (await get(note)).note], [485, 595, 'biryani']);
  assert.equal((await get(mine)).kcal_min, 400);
  assert.equal(await analysis.run(), 0, 'looked at once');
  assert.equal(asked.length, 1);

  // Foods the list did not have are added beside the ones the member chose.
  await analysis.mealSaved({ id: mine, userId: 'm1', kcalMin: 400 }, ['Pani puri']);
  assert.match(asked.at(-1).input[0].content[0].text, /report ONLY these: \["Pani puri"\]/);

  // Three failures and it is left alone; a photo with no food is not asked about again.
  answer = () => { throw new Error('down'); };
  const bad = await ate('m1', today, 'snack', null, { note: 'x' });
  asked.length = 0;
  for (let i = 0; i < 5; i++) await analysis.run();
  assert.equal(asked.length, 3);
  assert.equal((await query('select status from meal_analyses where meal_id = $1', [bad])).rows[0].status, 'failed');
});

test('off until the migration has run', async () => {
  delete require.cache[require.resolve('../models/calorie.model')];
  const fresh = require('../models/calorie.model');
  await query('alter table calorie_days rename to calorie_days_x');
  assert.equal(await fresh.ready(), false);
  await query('alter table calorie_days_x rename to calorie_days');
  assert.equal(await fresh.ready(), true);
  assert.ok(plans);
});
