/**
 * The food library, meal suggestions from a photo, and the member's language.
 *
 * The library is small (a few hundred rows at most), so the app downloads it once, keeps it on the phone and
 * searches there: it works on a slow connection, and searching in Malayalam or Tamil needs no server round trip.
 */
const foods = require('../models/food.model');
const uploads = require('../models/upload.model');
const members = require('../models/member.model');
const coach = require('../services/ai-coach');
const vision = require('../services/meal-vision');
const storage = require('../services/storage');
const nutrition = require('../services/nutrition');
const db = require('../services/db');
const { fromRequest, fill } = require('../services/language');
const { HttpError } = require('../middleware/errors');
const { isUuid } = require('./validate');

const LANGUAGES = ['en', 'ml', 'ta', 'kn', 'te'];
const CATEGORIES = ['rice', 'tiffin', 'bread', 'curry', 'side', 'fish', 'meat', 'egg', 'dairy', 'snack', 'sweet', 'drink', 'fruit', 'other'];
const REGIONS = ['kerala', 'tamil_nadu', 'karnataka', 'andhra_telangana', 'pan_south', 'general'];
const DIETS = ['vegan', 'veg', 'egg', 'non_veg'];
const { UNITS } = nutrition;
const MAX_TEXT = 200;

/** GET /foods → every active food, for the phone to keep and search */
async function list(req, res) {
  res.json({ foods: await foods.list(), oil: Object.keys(nutrition.OIL), coconut: Object.keys(nutrition.COCONUT) });
}

/** POST /meals/suggest { uploadId } → foods and portions that look like what is on the plate, to be checked by the member */
async function suggest(req, res) {
  if (!coach.enabled()) throw new HttpError(503, 'AI_NOT_CONFIGURED', 'Suggestions from a photo are not switched on yet. You can still pick your foods from the list.');
  const upload = isUuid(req.body?.uploadId) ? await uploads.findForUser(req.body.uploadId, req.user.id) : null;
  if (!upload || upload.status !== 'ready') throw new HttpError(404, 'UPLOAD_NOT_FOUND', 'The photo was not found. Upload it again.');
  const wait = coach.waitMinutes(req.user.id);
  if (wait != null) throw new HttpError(429, 'AI_LIMIT', `You have asked a lot for now. You can try again in about ${wait} minute${wait === 1 ? '' : 's'}.`);
  coach.countQuestion(req.user.id);
  const library = await foods.list();
  try {
    const lang = fromRequest(req);
    const out = await vision.suggest({ client: coach.getClient(), model: coach.MODEL, imageUrl: await storage.signDownload(upload.key), library, language: lang, userId: req.user.id });
    // The foods by their names in the app's language, where the library has them.
    const names = new Map(library.map((f) => [f.id, f.names[lang]]));
    const suggestions = out.suggestions.map((s) => ({ ...s, name: names.get(s.foodId) || s.name }));
    res.json({ ...out, suggestions, note: fill(lang, 'These are suggestions from the photo. Check each one and change what is wrong before you save.') });
  } catch (err) {
    console.error('[meal-vision] could not suggest:', err.message);
    throw new HttpError(502, 'AI_FAILED', 'Could not read the photo just now. You can pick your foods from the list.');
  }
}

/**
 * POST /meals/analyze { uploadId } or { text } → what was eaten, from a photo or from the member's own words, for them
 * to check. Foods in the library carry the library's numbers; for any other food the AI estimates a range. Nothing
 * is saved here.
 */
async function analyze(req, res) {
  if (!coach.enabled()) throw new HttpError(503, 'AI_NOT_CONFIGURED', 'Calories cannot be worked out just now. You can still save what you ate.');
  const text = typeof req.body?.text === 'string' ? req.body.text.replace(/\s+/g, ' ').trim() : '';
  if (text.length > MAX_TEXT) throw new HttpError(400, 'NOTE_TOO_LONG', 'Keep the note under 200 characters.');
  let upload = null;
  if (req.body?.uploadId != null) {
    upload = isUuid(req.body.uploadId) ? await uploads.findForUser(req.body.uploadId, req.user.id) : null;
    if (!upload || upload.status !== 'ready') throw new HttpError(404, 'UPLOAD_NOT_FOUND', 'The photo was not found. Upload it again.');
  }
  if (!upload && !text) throw new HttpError(400, 'EMPTY_MEAL', 'Add a photo, a note or some foods to save a meal.');
  const wait = coach.waitMinutes(req.user.id);
  if (wait != null) throw new HttpError(429, 'AI_LIMIT', `You have asked a lot for now. You can try again in about ${wait} minute${wait === 1 ? '' : 's'}.`);
  coach.countQuestion(req.user.id);
  try {
    const items = await vision.analyze({
      client: coach.getClient(), model: coach.MODEL, library: await foods.list(), language: fromRequest(req), userId: req.user.id,
      text: text || null, imageUrl: upload ? await storage.signDownload(upload.key) : null,
    });
    res.json({ items });
  } catch (err) {
    console.error('[meal-vision] could not analyze:', err.message);
    throw new HttpError(502, 'AI_FAILED', 'Calories cannot be worked out just now. You can still save what you ate.');
  }
}

// ── The member's language ─────────────────────────────────────────────────────────────────────

/** GET /me/language */
async function myLanguage(req, res) {
  const { rows } = await db.query('select language, time_zone as "timeZone" from members where user_id = $1', [req.user.id]);
  res.json(rows[0] ?? { language: null, timeZone: null });
}

/** PUT /me/language { language?, timeZone? } */
async function setLanguage(req, res) {
  const b = req.body ?? {};
  if (b.language !== undefined && b.language !== null && !LANGUAGES.includes(b.language)) throw new HttpError(400, 'INVALID_VALUE', 'Choose English, Malayalam, Tamil, Kannada or Telugu.');
  if (b.timeZone !== undefined && b.timeZone !== null) {
    let ok = typeof b.timeZone === 'string' && b.timeZone.length <= 64;
    try { if (ok) new Intl.DateTimeFormat('en', { timeZone: b.timeZone }); } catch { ok = false; }
    if (!ok) throw new HttpError(400, 'INVALID_VALUE', 'That time zone is not valid.');
  }
  if (b.language !== undefined) await db.query('update members set language = $2 where user_id = $1', [req.user.id, b.language]);
  if (b.timeZone !== undefined) await db.query('update members set time_zone = $2 where user_id = $1', [req.user.id, b.timeZone]);
  return myLanguage(req, res);
}

// ── Admin: edit the library ───────────────────────────────────────────────────────────────────

function readFood(b) {
  const slug = typeof b?.slug === 'string' ? b.slug.trim() : '';
  if (!/^[a-z0-9_]{2,60}$/.test(slug)) throw new HttpError(400, 'INVALID_NAME', 'The short name uses small letters, numbers and underscores (for example masala_dosa).');
  const names = {};
  for (const l of LANGUAGES) {
    const v = typeof b.names?.[l] === 'string' ? b.names[l].trim() : '';
    if (v.length > 80) throw new HttpError(400, 'TEXT_TOO_LONG', 'A name is at most 80 characters.');
    if (v) names[l] = v;
  }
  if (!names.en) throw new HttpError(400, 'INVALID_NAME', 'Give the food an English name. Other languages are optional but help members.');
  const alt = (Array.isArray(b.names?.alt) ? b.names.alt : []).map((a) => String(a).trim().slice(0, 60)).filter(Boolean).slice(0, 8);
  if (alt.length) names.alt = alt;
  for (const [value, list, label] of [[b.category, CATEGORIES, 'category'], [b.region ?? 'pan_south', REGIONS, 'region'], [b.diet ?? 'veg', DIETS, 'diet kind']])
    if (!list.includes(value)) throw new HttpError(400, 'INVALID_VALUE', `Choose a valid ${label}.`);
  const range = (r, max, name) => {
    if (!Array.isArray(r) || r.length !== 2 || !r.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= max) || r[0] > r[1])
      throw new HttpError(400, 'INVALID_NUMBER', `"${name}" must be a low number and a higher one, between 0 and ${max}.`);
    return r;
  };
  if (!Array.isArray(b.portions) || b.portions.length < 1 || b.portions.length > 6) throw new HttpError(400, 'INVALID_VALUE', 'Give 1 to 6 portions.');
  const ids = new Set();
  const portions = b.portions.map((p) => {
    if (!/^[a-z0-9_]{1,30}$/.test(p?.id ?? '') || ids.has(p.id)) throw new HttpError(400, 'INVALID_VALUE', 'Each portion needs its own short name.');
    ids.add(p.id);
    if (!UNITS.includes(p.unit)) throw new HttpError(400, 'INVALID_VALUE', `A portion's size is one of: ${UNITS.join(', ')}.`);
    return { id: p.id, unit: p.unit, kcal: range(p.kcal, 3000, 'calories'), protein: range(p.protein, 200, 'protein') };
  });
  const notes = typeof b.notes === 'string' && b.notes.trim() ? b.notes.trim().slice(0, 300) : null;
  return { slug, category: b.category, region: b.region ?? 'pan_south', diet: b.diet ?? 'veg', names, portions, oilMatters: !!b.oilMatters, coconutMatters: !!b.coconutMatters, notes, active: b.active !== false, sortOrder: Number.isInteger(b.sortOrder) ? b.sortOrder : 0 };
}

/** GET /admin/foods */
async function adminList(req, res) {
  res.json({ foods: await foods.list({ onlyActive: false }), categories: CATEGORIES, regions: REGIONS, diets: DIETS, units: UNITS, languages: LANGUAGES });
}

async function save(req, res, id) {
  try {
    res.status(id ? 200 : 201).json({ food: await foods.save(id, readFood(req.body)) });
  } catch (err) {
    if (err.code === '23505') throw new HttpError(409, 'SLUG_TAKEN', 'Another food already uses that short name.');
    throw err;
  }
}
/** POST /admin/foods */
const create = (req, res) => save(req, res, null);
/** PUT /admin/foods/:id */
async function update(req, res) {
  if (!isUuid(req.params.id) || !(await foods.get(req.params.id))) throw new HttpError(404, 'FOOD_NOT_FOUND', 'Food not found.');
  return save(req, res, req.params.id);
}

module.exports = { list, suggest, analyze, myLanguage, setLanguage, adminList, create, update, LANGUAGES };
