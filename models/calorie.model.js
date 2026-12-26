/** The calorie tracker's own rows: closed days, and meals waiting for their calories. */
const db = require('../services/db');

let isReady = false;
/** Has migration 047 run on this database? Until it has, the tracker stays off and nothing else changes. */
async function ready() {
  if (isReady) return true;
  const { rows } = await db.query("select to_regclass('calorie_days') is not null and to_regclass('meal_analyses') is not null as ok");
  isReady = !!rows[0]?.ok;
  return isReady;
}

const DAY = `day::text as day, base_kcal as "baseKcal", eaten_kcal as "eatenKcal", status, note, next_kcal as "nextKcal", attempts, closed_at as "closedAt"`;

async function closedDays(memberId, from, to) {
  const { rows } = await db.query(`select ${DAY} from calorie_days where member_id = $1 and day between $2 and $3 and status is not null order by day`, [memberId, from, to]);
  return rows;
}

/** Members whose `day` is already closed, so the job can pass over them. */
async function closedMembers(from) {
  const { rows } = await db.query(`select member_id as id, day::text as day from calorie_days where day >= $1 and status is not null`, [from]);
  return new Set(rows.map((r) => `${r.id}:${r.day}`));
}

/** Takes a day to close it: true for one server only, and again after 15 minutes if that one never finished. */
async function claimDay(memberId, day) {
  const { rowCount } = await db.query(
    `insert into calorie_days (member_id, day, claimed_at) values ($1, $2, now())
     on conflict (member_id, day) do update set claimed_at = now()
       where calorie_days.status is null and (calorie_days.claimed_at is null or calorie_days.claimed_at < now() - interval '15 minutes')`,
    [memberId, day]);
  return rowCount > 0;
}

async function closeDay(memberId, day, { baseKcal = null, eatenKcal = null, status, note = null, nextKcal = null }) {
  await db.query(
    `update calorie_days set base_kcal = $3, eaten_kcal = $4, status = $5, note = $6, next_kcal = $7, claimed_at = null, closed_at = now()
     where member_id = $1 and day = $2`, [memberId, day, baseKcal, eatenKcal, status, note, nextKcal]);
}

/** Not closed yet (the AI failed, or a photo is still being read): open again for the next run. Returns the tries so far. */
async function releaseDay(memberId, day, { failed = false } = {}) {
  const { rows } = await db.query(
    'update calorie_days set claimed_at = null, attempts = attempts + $3 where member_id = $1 and day = $2 returning attempts', [memberId, day, failed ? 1 : 0]);
  return rows[0]?.attempts ?? 0;
}

/** The lighter day is off again (the member fell ill): that day goes back to its usual calories. */
async function undoNext(memberId, day) {
  await db.query("update calorie_days set status = 'held', note = 'unwell', next_kcal = null where member_id = $1 and day = $2 and status = 'adjusted'", [memberId, day]);
}

/** Marks a lighter day as told, once. */
async function claimTold(memberId, day) {
  const { rows } = await db.query(
    `update calorie_days set told_at = now() where member_id = $1 and day = $2 and status = 'adjusted' and told_at is null returning ${DAY}`, [memberId, day]);
  return rows[0] ?? null;
}

const untold = async (from) =>
  (await db.query(
    `select c.member_id as id, c.day::text as day, m.time_zone as "timeZone" from calorie_days c join members m on m.user_id = c.member_id and not m.disabled
     where c.day >= $1 and c.status = 'adjusted' and c.told_at is null`, [from])).rows;

// ── Meals waiting for their calories ─────────────────────────────────────────────────────────

const TRIES = 3;
/** A meal with something to look at and no calories yet (or with foods the list did not have). */
const WAITING = `(m.upload_id is not null or m.note is not null) and coalesce(a.status, 'pending') = 'pending'
  and (m.kcal_min is null or a.only_foods is not null) and coalesce(a.attempts, 0) < ${TRIES}`;

/** Foods in the photo that are not in the food list, to be added to the meal by the background look. */
async function queueFoods(mealId, foods) {
  await db.query('insert into meal_analyses (meal_id, only_foods) values ($1, $2::jsonb) on conflict (meal_id) do nothing', [mealId, JSON.stringify(foods)]);
}

/** Meals to look at now: one member's day, or everyone's last two days. */
async function waitingMeals({ memberId = null, day = null, mealId = null, limit = 20 } = {}) {
  const { rows } = await db.query(
    `select m.id, m.user_id as "userId", m.note, u.object_key as "photoKey", m.items, a.only_foods as "onlyFoods", coalesce(p.language, 'en') as language
     from meals m join members p on p.user_id = m.user_id left join uploads u on u.id = m.upload_id left join meal_analyses a on a.meal_id = m.id
     where ${WAITING} and m.local_day >= current_date - 2
       and ($1::text is null or m.user_id = $1) and ($2::date is null or m.local_day = $2) and ($3::uuid is null or m.id = $3)
       and (a.claimed_at is null or a.claimed_at < now() - interval '3 minutes')
     order by m.eaten_at limit $4`, [memberId, day, mealId, limit]);
  return rows;
}

/** How many of a member's meals that day are still to be looked at (being read now included). */
async function stillWaiting(memberId, day) {
  const { rows } = await db.query(
    `select count(*)::int as n from meals m left join meal_analyses a on a.meal_id = m.id where ${WAITING} and m.user_id = $1 and m.local_day = $2`, [memberId, day]);
  return rows[0].n;
}

async function claimMeal(mealId) {
  const { rowCount } = await db.query(
    `insert into meal_analyses (meal_id, claimed_at, attempts) values ($1, now(), 1)
     on conflict (meal_id) do update set claimed_at = now(), attempts = meal_analyses.attempts + 1
       where meal_analyses.status = 'pending' and meal_analyses.attempts < ${TRIES}
         and (meal_analyses.claimed_at is null or meal_analyses.claimed_at < now() - interval '3 minutes')`, [mealId]);
  return rowCount > 0;
}

/** Writes what was found on the meal. A meal the member deleted meanwhile is simply not there. */
async function saveFound(mealId, { items, totals, note }) {
  await db.query(
    `update meals set items = $2::jsonb, kcal_min = $3, kcal_max = $4, protein_min = $5, protein_max = $6, note = coalesce(note, $7) where id = $1`,
    [mealId, JSON.stringify(items), totals.kcalMin, totals.kcalMax, totals.proteinMin, totals.proteinMax, note]);
  await db.query("update meal_analyses set status = 'done', claimed_at = null, updated_at = now() where meal_id = $1", [mealId]);
}

const nothingFound = (mealId) => db.query("update meal_analyses set status = 'none', claimed_at = null, updated_at = now() where meal_id = $1", [mealId]);

/** This try failed: free for the next one, or given up after the last. */
const mealFailed = (mealId) =>
  db.query(`update meal_analyses set status = case when attempts >= ${TRIES} then 'failed' else 'pending' end, claimed_at = null, updated_at = now() where meal_id = $1`, [mealId]);

/** What a member ate from `from` to `to`: their logged meals, without photos. */
async function mealsBetween(memberId, from, to) {
  const { rows } = await db.query(
    `select id, local_day::text as day, meal_type as "mealType", note, kcal_min as "kcalMin", kcal_max as "kcalMax",
       protein_min::float8 as "proteinMin", protein_max::float8 as "proteinMax", replaces_item_id as "replacesItemId", is_extra as "isExtra"
     from meals where user_id = $1 and local_day between $2 and $3 order by eaten_at`, [memberId, from, to]);
  return rows;
}

module.exports = { ready, closedDays, closedMembers, claimDay, closeDay, releaseDay, undoNext, claimTold, untold, queueFoods, waitingMeals, stillWaiting, claimMeal, saveFound, nothingFound, mealFailed, mealsBetween };
