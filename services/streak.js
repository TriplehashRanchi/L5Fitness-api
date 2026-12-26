/**
 * The streak: days in a row on which the member finished at least one whole thing. Logging a little is not enough.
 *   food     every planned meal ticked (supplements aside); on a day with no plan: breakfast, lunch and dinner logged
 *   workout  a workout done
 *   steps    the step target reached
 *   water    the water target reached
 * One rule for Home, the Streak page, milestones, the points bonus and the family summary.
 */
const db = require('./db');
const { gymToday } = require('./progress');
const { POINTS } = require('./points-rule');
const targets = require('../models/targets.model');
const { addDays } = require('../controllers/validate');

/** How far back a streak is looked for. */
const LOOK_BACK = 400;

/**
 * The days that count up to `today`, newest first, each with what was finished: { day, done: ['food', 'steps'] }.
 * Steps and water are measured against today's target, or were already full in the points saved for that day, so
 * a target raised later never breaks days that were earned.
 */
async function daysDone(memberId, today) {
  const goal = await targets.effective(memberId);
  const { rows } = await db.query(
    `with planned as (
       select i.plan_day as d, count(*) as total, count(c.item_id) as done
       from diet_items i left join diet_completions c on c.item_id = i.id
       where i.member_id = $1 and i.meal_slot <> 'supplement' and i.plan_day between $2::date - $5::int and $2 group by i.plan_day
     )
     select x.d::text as day, array_agg(distinct x.what) as done from (
       select d, 'food' as what from planned where done = total
       union all select m.local_day, 'food' from meals m
         where m.user_id = $1 and m.meal_type in ('breakfast', 'lunch', 'dinner') and not exists (select 1 from planned p where p.d = m.local_day)
         group by m.local_day having count(distinct m.meal_type) = 3
       union all select local_day, 'workout' from workout_logs where user_id = $1
       union all select local_day, 'steps' from step_logs where user_id = $1 and $3::int > 0 and steps >= $3
       union all select local_day, 'water' from water_logs where user_id = $1 and $4::int > 0 group by local_day having sum(amount_ml) >= $4
       union all select day, 'steps' from member_points where member_id = $1 and (detail->>'steps')::int >= $6
       union all select day, 'water' from member_points where member_id = $1 and (detail->>'water')::int >= $7
     ) x where x.d between $2::date - $5::int and $2 group by x.d order by x.d desc`,
    [memberId, today, goal.steps ?? 0, goal.waterMl ?? 0, LOOK_BACK, POINTS.steps, POINTS.water]);
  return rows;
}

/** Days in a row, counting back from today (or from yesterday, when today has not been done yet). */
function streakOf(days, today) {
  const have = new Set(days.map((d) => d.day));
  let day = have.has(today) ? today : addDays(today, -1);
  let n = 0;
  while (have.has(day)) {
    n += 1;
    day = addDays(day, -1);
  }
  return n;
}

/** The longest streak in days listed newest first. */
function bestOf(days) {
  let best = 0;
  let run = 0;
  days.forEach((d, i) => {
    run = i && addDays(d.day, 1) === days[i - 1].day ? run + 1 : 1;
    best = Math.max(best, run);
  });
  return best;
}

/** The Streak page: the streak, the best one, and every day that counts. */
async function pageFor(memberId) {
  const today = await gymToday();
  const days = await daysDone(memberId, today);
  return { today, streak: streakOf(days, today), best: bestOf(days), days: days.map((d) => d.day) };
}

module.exports = { daysDone, streakOf, bestOf, pageFor };
