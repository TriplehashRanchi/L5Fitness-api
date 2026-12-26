/** The food library, meals made of foods, suggestions from a photo, language and eating patterns. Disposable schema. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

if (!process.env.COACHING_TEST_DATABASE_URL) throw new Error('Set COACHING_TEST_DATABASE_URL to an isolated test database.');
const schema = `food_test_${process.pid}_${Date.now()}`;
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
stub('../services/storage', { signDownload: async (key) => (key ? `https://files.example/${key}` : null) });
stub('../services/realtime', { resetMember: async () => {} });
const admin = require('../models/admin.model');
const profile = require('../controllers/profile.controller');
const wellness = require('../controllers/wellness.controller');
const fc = require('../controllers/food.controller');
const diet = require('../controllers/diet.controller');
const coach = require('../controllers/coach.controller');
const nutrition = require('../services/nutrition');
const vision = require('../services/meal-vision');
const foodModel = require('../models/food.model');
const { FOODS } = require('../db/data/foods');

const today = new Date().toISOString().slice(0, 10);
function req(id, { role = 'member', body = {}, query: q = {}, params = {} } = {}) {
  return { user: { id, name: id }, staff: { role }, params, query: { day: today, today, ...q }, body: { day: today, today, ...body } };
}
async function invoke(fn, request) {
  let data; let status = 200;
  const response = { json: (v) => { data = v; }, status: (v) => { status = v; return response; }, set: () => response, end: () => {} };
  await fn(request, response);
  return { data, status };
}
const form = (extra = {}) => ({ goal: 'lose', sex: 'male', birthDate: '1990-05-05', heightCm: 175, weightKg: 82, targetWeightKg: 72,
  activityLevel: 'light', dietType: 'vegetarian', shareWithDietitian: true, ...extra });
let library; const by = {};

before(async () => {
  await bootstrap.query(`create schema ${schema}`);
  const dir = path.join(__dirname, '../db/migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await query(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const [id, role] of [['m1', 'member'], ['d1', 'dietitian']]) await query('insert into members (user_id,name,email,role) values ($1,$1,$1,$2)', [id, role]);
  // The starter library, the same way the seed script writes it.
  let order = 0;
  for (const [slug, category, region, diet, names, portions, flags] of FOODS) {
    order += 10;
    await query(
      `insert into foods (slug, category, region, diet, names, portions, oil_matters, coconut_matters, notes, sort_order) values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10)`,
      [slug, category, region, diet, JSON.stringify(names), JSON.stringify(portions), !!flags.oil, !!flags.coconut, flags.notes ?? null, order]);
  }
  library = await foodModel.list();
  for (const f of library) by[f.slug] = f;
  await invoke(profile.saveProfile, req('m1', { body: form() }));
  await admin.setAssignment('m1', 'd1', 'local-admin');
  await query("update client_assignments set accepted_at = now() where member_id = 'm1'");
});
after(async () => { await pool.end(); await bootstrap.query(`drop schema if exists ${schema} cascade`); await bootstrap.end(); });

test('the starter library has the dishes the blueprint names, in all five languages, with sensible ranges', () => {
  for (const slug of ['matta_rice', 'idli', 'dosa', 'puttu', 'appam', 'sambar', 'rasam', 'fish_curry', 'curd_rice']) assert.ok(by[slug], slug);
  for (const f of library) {
    for (const l of ['en', 'ml', 'ta', 'kn', 'te']) assert.ok(f.names[l], `${f.slug} has no ${l} name`);
    for (const p of f.portions) assert.ok(p.kcal[0] > 0 && p.kcal[0] <= p.kcal[1] && p.protein[0] <= p.protein[1], f.slug);
  }
  assert.equal(by.idli.names.ml, 'ഇഡ്ഡലി');
  assert.equal(by.dosa.names.ta, 'தோசை');
});

test('a meal is a range that moves with portions, oil and coconut, never a single number', () => {
  const lib = new Map(library.map((f) => [f.id, f]));
  const one = nutrition.estimateMeal(lib, [{ foodId: by.idli.id, portionId: 'each', count: 3 }]);
  assert.deepEqual([one.totals.kcalMin, one.totals.kcalMax], [105, 180]);
  assert.ok(one.totals.kcalMin < one.totals.kcalMax);

  const usual = nutrition.estimateItem(by.dosa, { portionId: 'each', count: 2 });
  const heavy = nutrition.estimateItem(by.dosa, { portionId: 'each', count: 2, oil: 'heavy' });
  const light = nutrition.estimateItem(by.dosa, { portionId: 'each', count: 2, oil: 'light' });
  assert.ok(light.kcalMax < usual.kcalMax && usual.kcalMax < heavy.kcalMax);
  assert.equal(heavy.coconut, null, 'coconut does not apply to dosa');
  // Oil does not change a food where it does not matter.
  assert.equal(nutrition.estimateItem(by.boiled_egg, { portionId: 'each', count: 1, oil: 'heavy' }).kcalMax, nutrition.estimateItem(by.boiled_egg, { portionId: 'each', count: 1 }).kcalMax);
  assert.ok(nutrition.estimateItem(by.avial, { portionId: 'katori', count: 1, coconut: 'extra' }).kcalMax > nutrition.estimateItem(by.avial, { portionId: 'katori', count: 1, coconut: 'none' }).kcalMax);

  assert.equal(nutrition.estimateItem(by.idli, { portionId: 'plate', count: 1 }).error, 'PORTION');
  assert.equal(nutrition.estimateItem(by.idli, { portionId: 'each', count: 0.3 }).error, 'COUNT');
  assert.equal(nutrition.estimateItem(by.idli, { portionId: 'each', count: 11 }).error, 'COUNT');
  assert.equal(nutrition.estimateItem(by.dosa, { portionId: 'each', count: 1, oil: 'drenched' }).error, 'STYLE');
  assert.equal(nutrition.estimateMeal(lib, []).error, 'ITEMS');
});

test('a member saves a meal made of foods: the server works out the range, and the dietitian sees it', async () => {
  const save = (body) => invoke(wellness.createMeal, req('m1', { body: { mealType: 'breakfast', eatenAt: new Date().toISOString(), ...body } }));
  await assert.rejects(save({ items: [{ foodId: '00000000-0000-0000-0000-000000000000', portionId: 'each', count: 1 }] }), { code: 'INVALID_FOOD' });
  await assert.rejects(save({ items: [{ foodId: by.idli.id, portionId: 'katori', count: 1 }] }), { code: 'INVALID_PORTION' });
  await assert.rejects(save({ items: [] }), { code: 'INVALID_ITEMS' });
  await assert.rejects(save({}), { code: 'EMPTY_MEAL' });

  const saved = (await save({
    items: [{ foodId: by.idli.id, portionId: 'each', count: 3 }, { foodId: by.sambar.id, portionId: 'katori', count: 1, oil: 'usual', coconut: 'usual' }],
    kcalMin: 1, kcalMax: 2, // a number sent by the phone is ignored
  })).data.meal;
  assert.equal(saved.note, 'Idli ×3, Sambar ×1', 'the note is filled in from the foods');
  assert.equal(saved.items.length, 2);
  assert.ok(saved.kcalMin >= 170 && saved.kcalMax >= 240 && saved.kcalMin < saved.kcalMax);
  assert.ok(saved.proteinMax > saved.proteinMin);
  assert.equal(saved.items[0].name, 'Idli');

  // A plain note or photo meal still works, with no range.
  const plain = (await save({ note: 'Dal and rice at a wedding' })).data.meal;
  assert.equal(plain.kcalMin, null);
  assert.equal(plain.items, null);

  const day = (await invoke(coach.clientDay, req('d1', { role: 'dietitian', params: { id: 'm1' } }))).data;
  const seen = day.meals.find((m) => m.id === saved.id);
  assert.ok(seen.kcalMin && seen.items.length === 2, 'the dietitian sees what was eaten and the range');
});

test('the library is served to the phone, and only the admin edits it', async () => {
  const out = (await invoke(fc.list, req('m1'))).data;
  assert.equal(out.foods.length, FOODS.length);
  assert.deepEqual(out.oil, ['light', 'usual', 'heavy']);

  const adm = (body, params) => req('local-admin', { role: 'admin', body, params });
  const base = { slug: 'neer_dosa', category: 'tiffin', region: 'karnataka', diet: 'veg', names: { en: 'Neer dosa', kn: 'ನೀರ್ ದೋಸೆ', alt: ['neer dosai'] }, portions: [{ id: 'each', unit: 'each', kcal: [60, 90], protein: [1, 2] }], coconutMatters: true };
  await assert.rejects(invoke(fc.create, adm({ ...base, slug: 'Neer Dosa' })), { code: 'INVALID_NAME' });
  await assert.rejects(invoke(fc.create, adm({ ...base, names: { kn: 'x' } })), { code: 'INVALID_NAME' });
  await assert.rejects(invoke(fc.create, adm({ ...base, portions: [{ id: 'each', unit: 'bucket', kcal: [60, 90], protein: [1, 2] }] })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(fc.create, adm({ ...base, portions: [{ id: 'each', unit: 'each', kcal: [90, 60], protein: [1, 2] }] })), { code: 'INVALID_NUMBER' });
  await assert.rejects(invoke(fc.create, adm({ ...base, portions: [] })), { code: 'INVALID_VALUE' });
  const made = (await invoke(fc.create, adm(base))).data.food;
  assert.equal(made.names.kn, 'ನೀರ್ ದೋಸೆ');
  await assert.rejects(invoke(fc.create, adm(base)), { code: 'SLUG_TAKEN' });
  const edited = (await invoke(fc.update, adm({ ...base, active: false }, { id: made.id }))).data.food;
  assert.equal(edited.active, false);
  assert.equal((await invoke(fc.list, req('m1'))).data.foods.some((f) => f.slug === 'neer_dosa'), false, 'a retired food is not offered');
});

test('suggestions from a photo only use library foods, are checked, and never carry numbers from the model', async () => {
  const seen = [];
  const client = { responses: { create: async (args) => {
    seen.push(args);
    return { output_text: JSON.stringify({ items: [
      { slug: 'idli', portionId: 'each', count: 2.7, confidence: 'high' },
      { slug: 'unicorn_stew', portionId: 'each', count: 1, confidence: 'high' },
      { slug: 'sambar', portionId: 'bucket', count: 1, confidence: 'medium' },
      { slug: 'idli', portionId: 'each', count: 1, confidence: 'low' },
    ] }) };
  } } };
  const out = await vision.suggest({ client, model: 'm', imageUrl: 'https://files.example/a.jpg', library });
  assert.deepEqual(out.suggestions.map((s) => [s.slug, s.portionId, s.count]), [['idli', 'each', 2.5], ['sambar', 'katori', 1]]);
  assert.ok(out.totals.kcalMin < out.totals.kcalMax);
  assert.equal(seen[0].text.format.name, 'report_meal');
  assert.equal(seen[0].text.format.strict, true);
  assert.match(seen[0].instructions, /Never give calories/);
  assert.equal(seen[0].input[0].content[0].image_url, 'https://files.example/a.jpg');

  // Without an AI key the endpoint says so plainly.
  delete process.env.OPENAI_API_KEY;
  await assert.rejects(invoke(fc.suggest, req('m1', { body: { uploadId: '00000000-0000-0000-0000-000000000000' } })), { code: 'AI_NOT_CONFIGURED' });
});

test('what was eaten, from words: library foods keep library numbers, others get a checked range', async () => {
  const seen = [];
  const client = { responses: { create: async (args) => {
    seen.push(args);
    return { output_text: JSON.stringify({ items: [
      { slug: 'idli', portionId: 'each', name: 'x', unit: 'each', count: 2, grams: 40, kcalPer100g: 1, proteinPer100g: 1, confidence: 'low' },
      { slug: null, portionId: null, name: ' Pani  puri ', unit: 'plate', count: 1.3, grams: 150, kcalPer100g: 140, proteinPer100g: 3, confidence: 'medium' },
      { slug: 'idli', portionId: 'bucket', name: 'Idli bucket', unit: 'plate', count: 1, grams: 90000, kcalPer100g: 5000, proteinPer100g: 90, confidence: 'high' },
      { slug: null, portionId: null, name: 'Bad', unit: 'plate', count: 1, grams: 'x', kcalPer100g: 100, proteinPer100g: 3, confidence: 'high' },
    ] }) };
  } } };
  const items = await vision.analyze({ client, model: 'm', text: '2 idli and pani puri', library });
  assert.deepEqual(items.map((i) => [i.foodId, i.name, i.unit, i.count]), [[by.idli.id, 'Idli', 'each', 2], [null, 'Pani puri', 'plate', 1.5], [null, 'Idli bucket', 'plate', 1]]);
  assert.deepEqual(items[0].kcal, by.idli.portions.find((p) => p.id === 'each').kcal);
  assert.deepEqual(items[1].kcal, [179, 241], '150 g at 140 kcal per 100 g, give or take 15%');
  assert.deepEqual(items.map((i) => !!i.unsure), [true, false, false]);
  assert.ok(items[1].protein[0] < items[1].protein[1], 'never one exact number');
  assert.equal(items[2].kcal[1], 3000);
  assert.equal(seen[0].input[0].content.length, 1, 'no picture when there is only text');
  assert.match(seen[0].input[0].content[0].text, /2 idli and pani puri/);
  delete process.env.OPENAI_API_KEY;
  await assert.rejects(invoke(fc.analyze, req('m1', { body: { text: 'idli' } })), { code: 'AI_NOT_CONFIGURED' });
});

test('eating something else ticks the planned item, for fewer points; taking it back opens it again', async () => {
  const dietModel = require('../models/diet.model');
  const plan = (memberId, mealSlot = 'lunch', day = today) => dietModel.createItem({ memberId, day, mealSlot, title: 'Rice', details: null, calories: 400, createdBy: 'd1' });
  const item = await plan('m1');
  const theirs = await plan('m2');
  const other = await plan('m1', 'dinner', new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));
  const save = (body) => invoke(wellness.createMeal, req('m1', { body: { mealType: 'lunch', eatenAt: new Date().toISOString(), ...body } }));
  const custom = { name: 'Pani puri', unit: 'plate', count: 2, kcal: [180, 250], protein: [3, 5] };
  const done = async () => (await dietModel.itemsForDay('m1', today)).find((i) => i.id === item).done;

  await assert.rejects(save({ note: 'x', replacesItemId: theirs }), { code: 'ITEM_NOT_FOUND' });
  await assert.rejects(save({ note: 'x', replacesItemId: other }), { code: 'ITEM_NOT_FOUND' });
  await assert.rejects(save({ items: [{ ...custom, kcal: [0, 99999] }] }), { code: 'INVALID_FOOD' });
  await assert.rejects(save({ items: [{ ...custom, unit: 'bucket' }] }), { code: 'INVALID_PORTION' });
  await assert.rejects(save({ items: [{ ...custom, count: 0.3 }] }), { code: 'INVALID_COUNT' });

  const swap = (await save({ items: [custom], replacesItemId: item, extra: true })).data.meal;
  assert.deepEqual([swap.kcalMin, swap.kcalMax, swap.replacesItemId, swap.isExtra, swap.note], [360, 500, item, false, 'Pani puri ×2']);
  assert.equal(await done(), true);
  assert.equal(await dietModel.swappedForDay('m1', today), 1);
  await assert.rejects(save({ note: 'again', replacesItemId: item }), { code: 'ALREADY_REPLACED' });

  // Names in another language: a food outside the library keeps the name it was saved with.
  const list = (await invoke(wellness.listMeals, { ...req('m1'), headers: { 'accept-language': 'ta' } })).data.meals;
  assert.equal(list.find((m) => m.id === swap.id).items[0].name, 'Pani puri');

  await invoke(wellness.removeMeal, req('m1', { params: { id: swap.id } }));
  assert.equal(await done(), false);

  // Unticking from another screen keeps the meal in the log, no longer tied to the plan.
  const again = (await save({ note: 'Biryani', replacesItemId: item })).data.meal;
  await dietModel.setDone(item, 'm1', false);
  const kept = (await invoke(wellness.listMeals, req('m1'))).data.meals.find((m) => m.id === again.id);
  assert.equal(kept.replacesItemId, null);
  assert.equal(await dietModel.swappedForDay('m1', today), 0);

  const extra = (await save({ items: [custom], extra: true })).data.meal;
  assert.equal(extra.isExtra, true);
});

test('language, time zone, fasting and night shifts are kept, optional, and reach the dietitian', async () => {
  assert.deepEqual((await invoke(fc.myLanguage, req('m1'))).data, { language: null, timeZone: null });
  await assert.rejects(invoke(fc.setLanguage, req('m1', { body: { language: 'fr' } })), { code: 'INVALID_VALUE' });
  await assert.rejects(invoke(fc.setLanguage, req('m1', { body: { timeZone: 'Mars/Base' } })), { code: 'INVALID_VALUE' });
  const set = (await invoke(fc.setLanguage, req('m1', { body: { language: 'ml', timeZone: 'Asia/Dubai' } }))).data;
  assert.deepEqual(set, { language: 'ml', timeZone: 'Asia/Dubai' });

  await assert.rejects(invoke(profile.saveProfile, req('m1', { body: form({ fasting: 'sometimes' }) })), { code: 'INVALID_VALUE' });
  let p = (await invoke(profile.saveProfile, req('m1', { body: form({ fasting: 'ekadashi', shiftWork: true }) }))).data.profile;
  assert.equal(p.fasting, 'ekadashi');
  assert.equal(p.shiftWork, true);
  // An older app that does not send them keeps what is saved.
  p = (await invoke(profile.saveProfile, req('m1', { body: form({ weightKg: 81 }) }))).data.profile;
  assert.equal(p.fasting, 'ekadashi');

  const detail = (await invoke(diet.clientDetail, req('d1', { role: 'dietitian', params: { id: 'm1' } }))).data;
  assert.equal(detail.client.language, 'ml');
  assert.equal(detail.client.timeZone, 'Asia/Dubai');
  assert.equal(detail.profile.shiftWork, true);
});
