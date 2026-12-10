/**
 * Milestones: small celebrations for doing things (a streak, a perfect week, a month in), never for losing
 * weight fast. A badge is earned once and stays. They are worked out when the member opens their milestones.
 */
const db = require('./db');
const progress = require('./progress');
const community = require('../models/community.model');
const { addDays } = require('../controllers/validate');

/** Every badge: its code, name, what earns it, and (for ones that count up) the number to reach. */
const CATALOG = [
  { code: 'first_step', title: 'First step', how: 'Log anything for the first time', icon: 'sparkles' },
  { code: 'streak_7', title: 'One week strong', how: 'Do something towards your plan 7 days in a row', icon: 'flame', goal: 7, stat: 'streak' },
  { code: 'streak_30', title: 'A month of habit', how: 'Do something towards your plan 30 days in a row', icon: 'flame', goal: 30, stat: 'streak' },
  { code: 'perfect_week', title: 'Perfect week', how: 'Finish every action you agreed for a week', icon: 'checkmark.seal' },
  { code: 'checkins_10', title: 'Checking in', how: 'Do 10 daily check-ins', icon: 'heart.text.square', goal: 10, stat: 'checkins' },
  { code: 'workouts_10', title: 'Ten sessions', how: 'Train on 10 different days', icon: 'figure.strengthtraining.traditional', goal: 10, stat: 'workoutDays' },
  { code: 'meals_30', title: 'Mindful eater', how: 'Log a meal on 30 different days', icon: 'fork.knife', goal: 30, stat: 'mealDays' },
  { code: 'steps_100k', title: '100,000 steps', how: 'Walk 100,000 steps in total', icon: 'figure.walk', goal: 100000, stat: 'steps' },
  { code: 'day_30', title: 'Day 30', how: 'Reach day 30 of your programme', icon: 'calendar', goal: 30, stat: 'programmeDay' },
  { code: 'day_60', title: 'Day 60', how: 'Reach day 60 of your programme', icon: 'calendar', goal: 60, stat: 'programmeDay' },
  { code: 'day_90', title: 'Day 90', how: 'Reach day 90 of your programme', icon: 'trophy', goal: 90, stat: 'programmeDay' },
  { code: 'mission_done', title: 'Mission complete', how: 'Reach the goal of a Fitathon mission', icon: 'flag.checkered' },
];
const BY_CODE = Object.fromEntries(CATALOG.map((b) => [b.code, b]));

/** Days (newest first) on which the member did something: logged a meal, water, a workout, a tick, a weigh-in or a check-in. */
async function actionDays(memberId, today) {
  const { rows } = await db.query(
    `select distinct d::text as day from (
        select local_day d from meals where user_id = $1
        union select local_day from water_logs where user_id = $1
        union select local_day from workout_logs where user_id = $1
        union select w.local_day from weight_logs w join body_profiles b on b.user_id = w.user_id
          where w.user_id = $1 and w.created_at > b.completed_at + interval '2 minutes'
        union select local_day from daily_checkins where member_id = $1
        union select i.plan_day from diet_completions c join diet_items i on i.id = c.item_id where c.member_id = $1
     ) x where d <= $2 and d >= $2::date - 400 order by day desc`,
    [memberId, today]
  );
  return rows.map((r) => r.day);
}

/** Days in a row, counting back from today (or from yesterday, when today has not been done yet). */
function streakOf(days, today) {
  const have = new Set(days);
  let day = have.has(today) ? today : addDays(today, -1);
  let n = 0;
  while (have.has(day)) {
    n += 1;
    day = addDays(day, -1);
  }
  return n;
}

async function facts(memberId, today) {
  const [days, totals, start, mission] = await Promise.all([
    actionDays(memberId, today),
    db.query(
      `select (select count(*)::int from daily_checkins where member_id = $1) as checkins,
              (select count(distinct local_day)::int from workout_logs where user_id = $1) as "workoutDays",
              (select count(distinct local_day)::int from meals where user_id = $1) as "mealDays",
              (select coalesce(sum(steps), 0)::int from step_logs where user_id = $1) as steps`, [memberId]),
    progress.programmeStart(memberId),
    community.activeCohortIds(memberId).then(async (ids) => {
      if (!ids.length) return false;
      const joined = await community.missionsFor(memberId, ids);
      for (const ms of joined.filter((x) => x.joined && !x.upcoming)) {
        const mine = (await community.standings(ms)).find((s) => s.memberId === memberId);
        if (mine && mine.value >= ms.goal) return true;
      }
      return false;
    }),
  ]);
  // A perfect week: look at this and the last three weeks for one where every agreed action was done.
  let perfectWeek = false;
  const monday = progress.mondayOf(today);
  for (let i = 0; i < 4 && !perfectWeek; i += 1) {
    const { rows } = await db.query('select 1 from weekly_actions where member_id = $1 and week_start = $2 limit 1', [memberId, addDays(monday, -7 * i)]);
    if (!rows[0]) continue;
    const card = await progress.weekCard(memberId, addDays(monday, -7 * i), today);
    perfectWeek = card.agreed.total > 0 && card.agreed.completed >= card.agreed.total;
  }
  const t = totals.rows[0];
  const programmeDay = start ? Math.max(0, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1) : 0;
  return { days, streak: streakOf(days, today), checkins: t.checkins, workoutDays: t.workoutDays, mealDays: t.mealDays, steps: t.steps, programmeDay, perfectWeek, mission };
}

function earnedFrom(f) {
  const ok = {
    first_step: f.days.length > 0,
    streak_7: f.streak >= 7,
    streak_30: f.streak >= 30,
    perfect_week: f.perfectWeek,
    checkins_10: f.checkins >= 10,
    workouts_10: f.workoutDays >= 10,
    meals_30: f.mealDays >= 30,
    steps_100k: f.steps >= 100_000,
    day_30: f.programmeDay >= 30,
    day_60: f.programmeDay >= 60,
    day_90: f.programmeDay >= 90,
    mission_done: f.mission,
  };
  return CATALOG.filter((b) => ok[b.code]).map((b) => b.code);
}

/**
 * The member's milestones: every badge with whether it is earned, and how far along the counting ones are.
 * New ones are saved now and listed in `fresh` so the app can celebrate once.
 */
async function milestones(memberId, today) {
  const [f, saved] = await Promise.all([facts(memberId, today), db.query('select code, earned_at as "earnedAt" from badges where member_id = $1', [memberId])]);
  const have = new Map(saved.rows.map((r) => [r.code, r.earnedAt]));
  const fresh = [];
  for (const code of earnedFrom(f)) {
    if (have.has(code)) continue;
    const { rows } = await db.query('insert into badges (member_id, code) values ($1, $2) on conflict do nothing returning earned_at as "earnedAt"', [memberId, code]);
    if (rows[0]) {
      have.set(code, rows[0].earnedAt);
      fresh.push(code);
    }
  }
  return {
    streak: f.streak,
    fresh,
    badges: CATALOG.map((b) => ({
      code: b.code, title: b.title, how: b.how, icon: b.icon,
      earnedAt: have.get(b.code) ?? null,
      goal: b.goal ?? null,
      // How far along, for the ones that count up (never above the goal).
      have: b.stat && !have.has(b.code) ? Math.min(b.goal, f[b.stat] ?? 0) : null,
    })),
  };
}

module.exports = { CATALOG, BY_CODE, milestones, streakOf, actionDays };
