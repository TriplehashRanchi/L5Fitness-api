const db = require('../services/db');
const { addDays, dayToMs, DAY_MS } = require('../controllers/validate');

/** The 90-day habit challenge. It rewards doing things, never losing weight, and there is no money in it. */
const DAYS = 90;
/** Habit days needed inside the 90. */
const GOAL_DAYS = 75;
/** How many of the four daily habits make a day count. */
const HABITS_NEEDED = 3;
const WATER_ML = 1500;
const STEPS = 5000;

/** A member's current entry (a member can start again once an earlier try has run out). */
async function current(memberId) {
  const { rows } = await db.query(
    `select id, started_on::text as "startedOn" from challenge_entries where member_id = $1 order by created_at desc limit 1`, [memberId]);
  return rows[0] ?? null;
}

/** The table also keeps the weight on the day of starting; the challenge itself does not use it. */
async function start(memberId, day, weightKg) {
  await db.query('insert into challenge_entries (member_id, started_on, start_weight_kg) values ($1, $2, $3)', [memberId, day, weightKg]);
}

/**
 * Which habits the member did on each day from `from` to `to`, oldest first:
 * meal (logged one, or ticked one on the plan), water, move (a workout or enough steps) and checkin.
 */
async function habitDays(memberId, from, to) {
  const { rows } = await db.query(
    `select day::text as day, array_agg(distinct habit) as habits from (
       select local_day as day, 'meal' as habit from meals where user_id = $1 and local_day between $2 and $3
       union all select i.plan_day, 'meal' from diet_completions c join diet_items i on i.id = c.item_id
         where i.member_id = $1 and i.plan_day between $2 and $3
       union all select local_day, 'water' from water_logs where user_id = $1 and local_day between $2 and $3
         group by local_day having sum(amount_ml) >= ${WATER_ML}
       union all select local_day, 'move' from workout_logs where user_id = $1 and local_day between $2 and $3
       union all select local_day, 'move' from step_logs where user_id = $1 and local_day between $2 and $3 and steps >= ${STEPS}
       union all select local_day, 'checkin' from daily_checkins where member_id = $1 and local_day between $2 and $3
         and (sleep_hours is not null or sleep_quality is not null or energy is not null or hunger is not null or stress is not null)
     ) x group by day order by day`,
    [memberId, from, to]);
  return rows;
}

/**
 * The last day of a challenge that started on `startedOn`. A pause for health (not an ordinary break) that
 * begins while it is running moves the end back by the days paused, so being unwell costs nothing.
 */
async function endDay(memberId, startedOn, today) {
  const { rows } = await db.query(
    `select (started_at at time zone zone)::date::text as "from", (resumed_at at time zone zone)::date::text as "to"
     from health_pauses, (select $2::text as zone) z where member_id = $1 and reason <> 'other' order by started_at`,
    [memberId, require('../config/env').gymTimeZone]);
  let end = addDays(startedOn, DAYS - 1);
  for (const pause of rows) {
    if (pause.from > end) break;
    const from = pause.from > startedOn ? pause.from : startedOn;
    const days = Math.round((dayToMs(pause.to ?? today) - dayToMs(from)) / DAY_MS);
    if (days > 0) end = addDays(end, days);
  }
  return end;
}

/** How many members have ever joined. */
async function joined() {
  const { rows } = await db.query('select count(distinct member_id)::int as n from challenge_entries');
  return rows[0].n;
}

/** Is this upload a proof photo of an old prize claim? (Those stay until the account is deleted.) */
async function usesUpload(uploadId) {
  const { rowCount } = await db.query(
    `select 1 from challenge_claims where $1 in (body_before_id, body_after_id, scale_before_id, scale_after_id) limit 1`, [uploadId]);
  return rowCount > 0;
}

module.exports = { DAYS, GOAL_DAYS, HABITS_NEEDED, WATER_ML, STEPS, current, start, habitDays, endDay, joined, usesUpload };
