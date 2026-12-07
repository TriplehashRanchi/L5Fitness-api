/**
 * Turns what a member has logged into the weekly result card and the 30/60/90-day summary.
 *
 * Rules it keeps:
 *   - a day with nothing logged is unknown, not a failure (nulls, never zeros);
 *   - weight is compared by weekly averages, with waist alongside it;
 *   - no interpretation: no "good" or "bad" health labels, no diagnosis, no calorie advice.
 */
const db = require('./db');
const env = require('../config/env');
const profiles = require('../models/body-profile.model');
const targets = require('../models/targets.model');
const weekly = require('../models/weekly.model');
const measurements = require('../models/measurement.model');
const { addDays, weekdayOf, dayToMs, DAY_MS } = require('../controllers/validate');

/** The Monday on or before `day`. */
const mondayOf = (day) => addDays(day, -((weekdayOf(day) + 6) % 7));
const round1 = (n) => (n == null ? null : Math.round(n * 10) / 10);
const avg = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);

/** Today's date at the gym, for "is this week still going". */
async function gymToday() {
  const { rows } = await db.query('select (now() at time zone $1::text)::date::text as d', [env.gymTimeZone]);
  return rows[0].d;
}

/** How many days of the week the member met this action, counted from what they logged. */
async function daysDone(memberId, a, weekStart, weekEnd, goals, ticks) {
  const p = [memberId, weekStart, weekEnd];
  const count = async (sql, extra = []) => (await db.query(sql, [...p, ...extra])).rows[0].n;
  switch (a.metric) {
    case 'water':
      return count(`select count(*)::int n from (select local_day from water_logs where user_id = $1 and local_day between $2 and $3
                    group by local_day having sum(amount_ml) >= $4) d`, [goals.waterMl]);
    case 'steps':
      return count('select count(*)::int n from step_logs where user_id = $1 and local_day between $2 and $3 and steps >= $4', [goals.steps]);
    case 'workout':
      return count('select count(distinct local_day)::int n from workout_logs where user_id = $1 and local_day between $2 and $3');
    case 'meal_log':
      return count('select count(distinct local_day)::int n from meals where user_id = $1 and local_day between $2 and $3');
    case 'weigh_in':
      return count('select count(distinct local_day)::int n from weight_logs where user_id = $1 and local_day between $2 and $3');
    case 'checkin':
      return count(`select count(*)::int n from daily_checkins where member_id = $1 and local_day between $2 and $3
                    and (sleep_hours is not null or energy is not null or hunger is not null or stress is not null or sleep_quality is not null)`);
    case 'diet':
      // A day counts when at least 80% of the planned items were ticked.
      return count(`select count(*)::int n from (
                      select i.plan_day, count(*) planned, count(c.item_id) done from diet_items i left join diet_completions c on c.item_id = i.id
                      where i.member_id = $1 and i.plan_day between $2 and $3 group by i.plan_day) d where done >= planned * 0.8`);
    case 'custom':
      return ticks.filter((t) => t.actionId === a.id).length;
    default:
      return 0;
  }
}

/**
 * The weekly result card for the week starting on Monday `weekStart`. `today` is the member's own date.
 * `from` and `until` leave out what was logged outside those days: a summary's first and last weeks are
 * only partly inside its period.
 */
async function weekCard(memberId, weekStart, today, { from = null, until = null } = {}) {
  const weekEnd = addDays(weekStart, 6);
  const first = from && from > weekStart ? from : weekStart;
  const last = until && until < weekEnd ? until : weekEnd;
  const [profile, goals, actions, ticks, review, nextActions] = await Promise.all([
    profiles.get(memberId),
    targets.effective(memberId),
    weekly.actionsFor(memberId, weekStart),
    weekly.ticksFor(memberId, weekStart),
    weekly.reviewFor(memberId, weekStart),
    weekly.actionsFor(memberId, addDays(weekStart, 7)),
  ]);

  // Weight by weekly averages: this week and the three before it.
  const { rows: weights } = await db.query(
    'select local_day::text as day, weight_kg::float8 as w from weight_logs where user_id = $1 and local_day between $2 and $3',
    [memberId, from ?? addDays(weekStart, -21), last]
  );
  const trend = [-21, -14, -7, 0].map((offset) => {
    const start = addDays(weekStart, offset);
    const inWeek = weights.filter((x) => x.day >= start && x.day <= addDays(start, 6)).map((x) => x.w);
    return { weekStart: start, avg: round1(avg(inWeek)), weighIns: inWeek.length };
  });
  const current = trend[3].avg;
  const previous = trend[2].avg ?? trend[1].avg ?? trend[0].avg;
  const baseline = profile?.startWeightKg ?? null;
  const target = profile?.targetWeightKg ?? null;
  let progress = null;
  if (profile && current != null && baseline != null && target != null && baseline !== target) {
    progress = Math.max(0, Math.min(1, (baseline - current) / (baseline - target)));
  }

  // Waist, alongside weight.
  const waistAll = (await measurements.list(memberId, { kinds: ['waist_cm'], untilDay: last, limit: 500 })).reverse();
  const waistInWeek = waistAll.filter((r) => r.day >= weekStart);
  const waistNow = waistInWeek.length ? waistInWeek[waistInWeek.length - 1].value : null;
  const waistFirst = waistAll[0]?.value ?? null;

  // The agreed actions, counted from what the member logged.
  const counted = [];
  for (const a of actions) {
    const done = await daysDone(memberId, a, first, last, goals, ticks.filter((t) => t.day >= first && t.day <= last));
    counted.push({ ...a, done, ticks: a.metric === 'custom' ? ticks.filter((t) => t.actionId === a.id).map((t) => t.day) : undefined });
  }
  const daysLeft = today > weekEnd ? 0 : today < weekStart ? 7 : Math.round((dayToMs(weekEnd) - dayToMs(today)) / DAY_MS);
  const agreed = {
    completed: counted.reduce((n, a) => n + Math.min(a.done, a.targetCount), 0),
    total: counted.reduce((n, a) => n + a.targetCount, 0),
  };

  const [plan, wellbeing, activity] = await Promise.all([
    db.query(
      `select count(*)::int planned, count(c.item_id)::int done from diet_items i left join diet_completions c on c.item_id = i.id
       where i.member_id = $1 and i.plan_day between $2 and $3`, [memberId, first, last]),
    db.query(
      `select count(*)::int n, avg(sleep_hours)::float8 sleep, avg(energy)::float8 energy, avg(hunger)::float8 hunger, avg(stress)::float8 stress,
              sum(alcohol_drinks)::int drinks, count(*) filter (where alcohol_drinks > 0)::int "drinkDays"
       from daily_checkins where member_id = $1 and local_day between $2 and $3`, [memberId, first, last]),
    db.query(
      `select (select count(distinct local_day)::int from workout_logs where user_id = $1 and local_day between $2 and $3) as workouts,
              (select avg(steps)::float8 from step_logs where user_id = $1 and local_day between $2 and $3) as steps`, [memberId, first, last]),
  ]);
  const w = wellbeing.rows[0];
  return {
    weekStart, weekEnd, isCurrent: today >= weekStart && today <= weekEnd, daysLeft,
    weight: {
      baseline, target, current, previous, trend, progress, goal: profile?.goal ?? null,
      weighIns: trend[3].weighIns,
      changeFromBaseline: current != null && baseline != null ? round1(current - baseline) : null,
      changeFromLastWeek: current != null && previous != null ? round1(current - previous) : null,
    },
    waist: { baseline: waistFirst, current: waistNow, change: waistNow != null && waistFirst != null ? round1(waistNow - waistFirst) : null, readings: waistInWeek.length },
    actions: counted, agreed,
    plan: { planned: plan.rows[0].planned, done: plan.rows[0].done, percent: plan.rows[0].planned ? Math.round((plan.rows[0].done / plan.rows[0].planned) * 100) : null },
    wellbeing: w.n
      ? { checkins: w.n, sleepHours: round1(w.sleep), energy: round1(w.energy), hunger: round1(w.hunger), stress: round1(w.stress), alcoholDrinks: w.drinks, drinkDays: w.drinkDays }
      : { checkins: 0, sleepHours: null, energy: null, hunger: null, stress: null, alcoholDrinks: null, drinkDays: 0 },
    activity: { workoutDays: activity.rows[0].workouts, avgSteps: activity.rows[0].steps == null ? null : Math.round(activity.rows[0].steps) },
    review,
    next: { weekStart: addDays(weekStart, 7), actions: nextActions },
  };
}

// ── 30 / 60 / 90 day summary ──────────────────────────────────────────────────────────────────

/** The day the member's programme began: when their dietitian accepted them, otherwise when they finished setup. */
async function programmeStart(memberId) {
  const { rows } = await db.query(
    `select (coalesce(a.accepted_at, b.completed_at) at time zone $2::text)::date::text as day
     from body_profiles b left join client_assignments a on a.member_id = b.user_id and a.accepted_at is not null where b.user_id = $1`,
    [memberId, env.gymTimeZone]
  );
  return rows[0]?.day ?? null;
}

/**
 * Where the member stands against their target weight. `percent` is how much of the way from the start to the
 * target is covered, and `remaining` what is left; both are null when the numbers do not allow saying.
 */
function weightGoal(goal, start, current, target) {
  if (current == null || target == null) return { remaining: null, percent: null, reached: false };
  const gap = round1(Math.abs(current - target));
  if (goal !== 'lose' && goal !== 'gain') return { remaining: gap, percent: null, reached: false };
  const reached = goal === 'lose' ? current <= target : current >= target;
  // A target on the wrong side of the start (above it when losing) has no "way" to measure.
  const way = start == null ? 0 : goal === 'lose' ? start - target : target - start;
  const covered = goal === 'lose' ? start - current : current - start;
  return { remaining: reached ? 0 : gap, percent: way > 0 ? Math.round(Math.max(0, Math.min(1, covered / way)) * 100) : null, reached };
}

/**
 * Everything the summary shows, with each number kept under where it came from:
 *   selfReported   what the member typed or weighed themselves
 *   deviceDerived  what the phone's health app counted (steps)
 *   clinician      readings someone checked against a report
 * Returns null when the member has no programme yet.
 */
async function summaryData(memberId, days) {
  const [start, today] = await Promise.all([programmeStart(memberId), gymToday()]);
  if (!start) return null;
  const end = addDays(start, days - 1) < today ? addDays(start, days - 1) : today;
  const dayNumber = Math.round((dayToMs(end) - dayToMs(start)) / DAY_MS) + 1;

  const [profile, who] = await Promise.all([profiles.get(memberId), db.query('select name from members where user_id = $1', [memberId])]);
  const weeks = [];
  for (let ws = mondayOf(start); ws <= end; ws = addDays(ws, 7)) weeks.push(await weekCard(memberId, ws, end, { from: start, until: end }));

  const goals = await targets.effective(memberId);
  const [allMeasures, steps, checkins, reviews, logged] = await Promise.all([
    measurements.list(memberId, { sinceDay: start, untilDay: end, limit: 500 }),
    db.query('select count(*)::int n, avg(steps)::float8 a, count(*) filter (where steps >= $4)::int met from step_logs where user_id = $1 and local_day between $2 and $3', [memberId, start, end, goals.steps]),
    db.query(
      `select count(*)::int n, avg(sleep_hours)::float8 sleep, avg(energy)::float8 energy, avg(hunger)::float8 hunger, avg(stress)::float8 stress
       from daily_checkins where member_id = $1 and local_day between $2 and $3`, [memberId, start, end]),
    weekly.reviewsBetween(memberId, mondayOf(start), end),
    // The days on which water, meals and weigh-ins were logged.
    db.query(
      `select
         (select count(*)::int from (select local_day from water_logs where user_id = $1 and local_day between $2 and $3 group by local_day) d) as "waterDays",
         (select count(*)::int from (select local_day from water_logs where user_id = $1 and local_day between $2 and $3 group by local_day having sum(amount_ml) >= $4) d) as "waterMet",
         (select avg(ml)::float8 from (select sum(amount_ml) ml from water_logs where user_id = $1 and local_day between $2 and $3 group by local_day) d) as "waterAvg",
         (select count(distinct local_day)::int from meals where user_id = $1 and local_day between $2 and $3) as "mealDays",
         (select count(*)::int from weight_logs where user_id = $1 and local_day between $2 and $3) as "weighIns"`,
      [memberId, start, end, goals.waterMl]),
  ]);

  const firstWeight = weeks.map((w) => w.weight.trend[3]).find((t) => t.avg != null)?.avg ?? profile?.startWeightKg ?? null;
  const lastWeek = [...weeks].reverse().find((w) => w.weight.current != null);
  const agreed = weeks.reduce((a, w) => ({ completed: a.completed + w.agreed.completed, total: a.total + w.agreed.total }), { completed: 0, total: 0 });
  const plan = weeks.reduce((a, w) => ({ planned: a.planned + w.plan.planned, done: a.done + w.plan.done }), { planned: 0, done: 0 });
  const c = checkins.rows[0];
  const l = logged.rows[0];
  const startKg = profile?.startWeightKg ?? firstWeight;
  const currentKg = lastWeek?.weight.current ?? null;
  const changeKg = currentKg != null && startKg != null ? round1(currentKg - startKg) : null;
  const bmi = (kg) => (kg != null && profile?.heightCm ? round1(kg / (profile.heightCm / 100) ** 2) : null);

  return {
    name: who.rows[0]?.name ?? '',
    days, dayNumber, start, end, generatedOn: today,
    goal: profile?.goal ?? null,
    weight: {
      start: startKg, current: currentKg, target: profile?.targetWeightKg ?? null,
      change: changeKg,
      ...weightGoal(profile?.goal ?? null, startKg, currentKg, profile?.targetWeightKg ?? null),
      // The average change in a week, once there are two weeks to speak of.
      perWeek: changeKg != null && dayNumber >= 14 ? round1((changeKg / dayNumber) * 7) : null,
      weighIns: l.weighIns,
      weekly: weeks.map((w) => ({ weekStart: w.weekStart, avg: w.weight.trend[3].avg, weighIns: w.weight.trend[3].weighIns })),
    },
    waist: (() => {
      const waist = allMeasures.filter((m) => m.kind === 'waist_cm').reverse();
      return { first: waist[0]?.value ?? null, last: waist[waist.length - 1]?.value ?? null, readings: waist.length };
    })(),
    bmi: { start: bmi(startKg), current: bmi(currentKg) },
    habits: {
      water: { days: l.waterDays, met: l.waterMet, avgMl: l.waterAvg == null ? null : Math.round(l.waterAvg), goalMl: goals.waterMl },
      steps: { days: steps.rows[0].n, met: steps.rows[0].met, goal: goals.steps },
      mealDays: l.mealDays,
    },
    weeks: weeks.map((w) => ({
      weekStart: w.weekStart, weight: w.weight.trend[3].avg, steps: w.activity.avgSteps, checkins: w.wellbeing.checkins,
      completed: w.agreed.completed, total: w.agreed.total, mealPercent: w.plan.percent,
    })),
    adherence: {
      agreed, agreedPercent: agreed.total ? Math.round((agreed.completed / agreed.total) * 100) : null,
      plan, planPercent: plan.planned ? Math.round((plan.done / plan.planned) * 100) : null,
      weeks: weeks.map((w) => ({ weekStart: w.weekStart, completed: w.agreed.completed, total: w.agreed.total, planPercent: w.plan.percent })),
    },
    wellbeing: c.n ? { checkins: c.n, sleepHours: round1(c.sleep), energy: round1(c.energy), hunger: round1(c.hunger), stress: round1(c.stress) } : null,
    // Three separate groups, never blended.
    selfReported: allMeasures.filter((m) => m.origin === 'self'),
    clinician: allMeasures.filter((m) => m.origin === 'verified'),
    deviceDerived: { stepDays: steps.rows[0].n, avgSteps: steps.rows[0].a == null ? null : Math.round(steps.rows[0].a) },
    reviews: reviews.filter((r) => r.barriers || r.coachFeedback),
  };
}

module.exports = { weekCard, summaryData, programmeStart, mondayOf, gymToday };
