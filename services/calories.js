/**
 * The calorie tracker: what a member ate against what the day allows, and a lighter day after eating over.
 *
 * Eaten: ticked meals of the plan (their planned calories), what was eaten instead of them, extras, and meals
 * logged on their own. Always worked out from those, so it is right after an edit too.
 *
 * Just after each member's midnight the job closes their day. Over by OVER_MIN or more, the next day is that much
 * lighter (2,000 allowed, 2,500 eaten: 1,500), and L5 Coach rewrites only that one day's food and workout around
 * it. Members who stayed within their day cost no AI call. A plan a dietitian writes is never changed: they see
 * the suggestion in the console.
 *
 * Limits, so this never becomes a crash diet: never under 1,200 kcal (1,500 for men), never more than a quarter
 * or 500 kcal less than usual, at most two lighter days in a row, and always measured against the USUAL calories
 * (eating normally on a lighter day is not "over" again). It does not run at all in pregnancy, while
 * breastfeeding, under 18, when underweight or gaining, with a health condition, medicine, injury or doctor's
 * restriction, on a paused plan, or in a hard week.
 */
const calorie = require('../models/calorie.model');
const diet = require('../models/diet.model');
const planner = require('../models/ai-planner.model');
const aiPlanner = require('./ai-planner');
const mealAnalysis = require('./meal-analysis');
const notifyMember = require('./notify-member');

const OVER_MIN = 100;         // less than this over is within how well food can be estimated
const MAX_CUT = 500;
const MAX_SHARE = 0.25;
const IN_A_ROW = 2;
const LAST_HOUR = 6;          // a day is only made lighter before the member is up and eating
const TELL_FROM = 7;          // the message about it waits for the morning
const TELL_UNTIL = 12;
const TRIES = 3;
const EVERY_MS = 10 * 60_000;

const round10 = (n) => Math.round(n / 10) * 10;
const mid = (m) => (m.kcalMin + m.kcalMax) / 2;

/**
 * What was eaten in a day. `items` is the day's plan, `meals` what was logged. A meal logged on its own at the
 * time of a ticked planned meal is taken as the photo of that meal, so it is not counted twice: the larger of the
 * two counts. `unknown` is how many things have no calories (a photo not read yet, a planned item without a number).
 */
function eatenIn(items, meals) {
  const done = items.filter((i) => i.done);
  const doneIds = new Set(done.map((i) => i.id));
  const swaps = meals.filter((m) => m.replacesItemId && doneIds.has(m.replacesItemId));
  const swapped = new Set(swaps.map((m) => m.replacesItemId));
  const ticked = done.filter((i) => !swapped.has(i.id));
  const own = meals.filter((m) => !swaps.includes(m) && !m.isExtra);
  let [kcal, min, max, unknown] = [0, 0, 0, 0];
  const add = (a, b, c) => { kcal += a; min += b; max += c; };
  const addMeals = (list) => {
    for (const m of list) if (m.kcalMin == null) unknown++; else add(mid(m), m.kcalMin, m.kcalMax);
  };
  addMeals(swaps);
  addMeals(meals.filter((m) => m.isExtra && !swaps.includes(m)));
  for (const slot of new Set([...ticked.map((i) => i.mealSlot), ...own.map((m) => m.mealType)])) {
    const planned = ticked.filter((i) => i.mealSlot === slot);
    const logged = own.filter((m) => m.mealType === slot);
    const known = logged.filter((m) => m.kcalMin != null);
    const fromPlan = planned.reduce((n, i) => n + (i.calories ?? 0), 0);
    if (known.length && known.reduce((n, m) => n + mid(m), 0) >= fromPlan) {
      addMeals(known);
      if (!planned.length) unknown += logged.length - known.length;
      continue;
    }
    add(fromPlan, fromPlan, fromPlan);
    if (planned.length) unknown += planned.filter((i) => i.calories == null).length;
    else unknown += logged.length;
  }
  return { kcal: Math.round(kcal), min: Math.round(min), max: Math.round(max), unknown, logged: done.length + own.length + meals.filter((m) => m.isExtra).length };
}

/** The next day's calories after eating `eaten` on a day of `base`; null when it was not over, or there is no room to cut. */
function lighterDay({ base, eaten, sex }) {
  const over = eaten - base;
  if (over < OVER_MIN) return null;
  const floor = sex === 'male' ? 1500 : 1200;
  const next = Math.max(floor, round10(base - Math.min(over, MAX_CUT, base * MAX_SHARE)));
  return { over: Math.round(over), next: base - next >= 50 ? next : null };
}

const CONDITION = /diabet|sugar|insulin|kidney|renal|dialysis|heart|cardiac|liver|thyroid|cancer|epilep|eating disorder|anorexi|bulimi|binge|surgery|ulcer/i;

/** Why this member's days are never made lighter automatically (a code), or null when they may be. */
function holdReason({ p, pause, lasting = [], hardDays = 0 }, age) {
  if (pause) return 'paused';
  if (p.pregnancyStatus === 'pregnant' || p.pregnancyStatus === 'breastfeeding') return 'pregnancy';
  if (age == null || age < 18) return 'age';
  if (!p.weightKg || !p.heightCm || p.weightKg / (p.heightCm / 100) ** 2 < 18.5) return 'low_weight';
  if (p.goal === 'gain') return 'goal_gain';
  if (p.hasRestriction || p.hasInjury || p.takesMedication || CONDITION.test([p.medicalNotes, ...lasting.map((n) => n.note)].join(' '))) return 'health';
  if (hardDays >= 3) return 'hard_week';
  return null;
}

/** The member's usual calories for a day (dietitian's target, else L5 Coach's, else from their body), never under the safe floor. */
async function usual(memberId, day) {
  const [data, goal] = await Promise.all([aiPlanner.load(memberId, day), require('../models/targets.model').effective(memberId)]);
  const age = aiPlanner.ageOn(data.p.birthDate, day);
  const aim = aiPlanner.dayTargets(data.p, { calories: goal.calories, proteinG: goal.proteinG }, { age, paused: !!data.pause });
  return { data, age, base: aim?.kcal ?? null, protein: aim?.protein ?? null };
}

/** The lighter total set for `day` by the day before it: { kcal, over, eaten, base } or null. */
async function balanceFor(memberId, day) {
  if (!(await calorie.ready())) return null;
  const before = aiPlanner.addDays(day, -1);
  const [row] = await calorie.closedDays(memberId, before, before);
  return row?.status === 'adjusted' ? { kcal: row.nextKcal, base: row.baseKcal, eaten: row.eatenKcal, over: row.eatenKcal - row.baseKcal } : null;
}

/**
 * Each day from `days` before `to` up to `to`, oldest first: { day, target, base, eaten, min, max, unknown, logged,
 * lighter, status, note, suggested }. Null while the tracker is off.
 */
async function range(memberId, to, days = 7) {
  if (!(await calorie.ready())) return null;
  const from = aiPlanner.addDays(to, -(days - 1));
  const [{ base }, items, meals, closed] = await Promise.all([
    usual(memberId, to), diet.itemsForRange(memberId, from, to), calorie.mealsBetween(memberId, from, to),
    calorie.closedDays(memberId, aiPlanner.addDays(from, -1), to),
  ]);
  const rows = new Map(closed.map((r) => [r.day, r]));
  return Array.from({ length: days }, (_, n) => {
    const day = aiPlanner.addDays(from, n);
    const eaten = eatenIn(items.filter((i) => i.day === day), meals.filter((m) => m.day === day));
    const row = rows.get(day);
    const before = rows.get(aiPlanner.addDays(day, -1));
    const usualKcal = row?.baseKcal ?? base;
    const lighter = before?.status === 'adjusted';
    return {
      day, base: usualKcal, target: lighter ? before.nextKcal : usualKcal, lighter,
      eaten: eaten.kcal, min: eaten.min, max: eaten.max, unknown: eaten.unknown, logged: eaten.logged,
      status: row?.status ?? null, note: row?.note ?? null, suggested: row?.status === 'suggested' ? row.nextKcal : null,
    };
  });
}

/** One day of `range`, with what the day before did to it. Null while the tracker is off, and never throws: the day's page matters more. */
async function forDay(memberId, day) {
  try {
    const list = await range(memberId, day, 2);
    if (!list) return null;
    const [before, now] = list;
    return { ...now, left: now.target == null ? null : now.target - now.eaten, yesterday: now.lighter ? { eaten: before.eaten, base: before.base } : null };
  } catch (err) {
    console.error('[calories] could not work out the day:', err.message);
    return null;
  }
}

// ── The night job ────────────────────────────────────────────────────────────────────────────

/** Closes one member's `day` and, when they ate over, makes `today` lighter. Returns the status, or null to try again. */
async function closeDay(member, day, { hour, settings }) {
  const today = aiPlanner.addDays(day, 1);
  // Photos not read yet are read first. One that keeps failing holds the day up only until 3 am.
  await mealAnalysis.run({ memberId: member.id, day });
  if (hour < 3 && require('./ai-coach').enabled() && (await calorie.stillWaiting(member.id, day))) {
    await calorie.releaseDay(member.id, day);
    return null;
  }
  const [{ data, age, base, protein }, items, meals, earlier] = await Promise.all([
    usual(member.id, today), diet.itemsForDay(member.id, day), calorie.mealsBetween(member.id, day, day),
    calorie.closedDays(member.id, aiPlanner.addDays(day, -IN_A_ROW), aiPlanner.addDays(day, -1)),
  ]);
  const eaten = eatenIn(items, meals);
  const close = async (status, more = {}) => {
    await calorie.closeDay(member.id, day, { baseKcal: base, eatenKcal: eaten.logged ? eaten.kcal : null, status, ...more });
    return status;
  };
  if (!eaten.logged) return close('unlogged');
  if (!base) return close('no_target');
  const lighter = lighterDay({ base, eaten: eaten.kcal, sex: data.p.sex });
  if (!lighter) return close('ok');
  const hold = holdReason(data, age);
  if (hold) return close('held', { note: hold });
  if (!lighter.next) return close('held', { note: 'at_minimum' });
  if (earlier.length === IN_A_ROW && earlier.every((r) => r.status === 'adjusted')) return close('held', { note: 'two_in_row' });
  const plan = await planner.planOn(member.id, today);
  const theirs = plan.mealsByStaff > 0 || (plan.workoutBy && plan.workoutBy !== aiPlanner.AUTHOR);
  if (theirs || !aiPlanner.aiPlansFor(member, settings).on) {
    return member.hasDietitian ? close('suggested', { nextKcal: lighter.next }) : close('held', { note: 'no_plan' });
  }
  if (!plan.meals) return close('held', { note: 'no_plan' });
  if (hour >= LAST_HOUR) return close('late');
  try {
    await aiPlanner.planMember(member, today, { replace: true, notify: false, balance: { kcal: lighter.next, protein, base, eaten: eaten.kcal, over: lighter.over } });
    return close('adjusted', { nextKcal: lighter.next });
  } catch (err) {
    console.error('[calories] could not write a lighter day:', err.status ?? '', err.message);
    // Their usual plan stays as it was, with its usual calories.
    if ((await calorie.releaseDay(member.id, day, { failed: true })) >= TRIES) return close('failed');
    return null;
  }
}

let running = false;
/** Every ten minutes: reads waiting photos, closes yesterday for members past their midnight, and tells them in the morning. */
async function run(now = new Date()) {
  if (running || process.env.CALORIE_TRACKER === 'off' || !(await calorie.ready())) return null;
  running = true;
  const counts = { closed: 0, lighter: 0, failed: 0 };
  try {
    await mealAnalysis.run();
    const from = aiPlanner.addDays(now.toISOString().slice(0, 10), -3);
    const [settings, members, closed] = await Promise.all([planner.settings(), planner.members(), calorie.closedMembers(from)]);
    for (const member of members) {
      try {
        const { day: today, hour } = aiPlanner.localNow(member.timeZone, now);
        const day = aiPlanner.addDays(today, -1);
        if (!member.hasProfile || closed.has(`${member.id}:${day}`) || !(await calorie.claimDay(member.id, day))) continue;
        const status = await closeDay(member, day, { hour, settings });
        if (status) counts.closed++;
        if (status === 'adjusted') counts.lighter++;
      } catch (err) {
        counts.failed++;
        console.error('[calories] could not close a day:', err.message);
      }
    }
    for (const row of await calorie.untold(from)) {
      const { day: today, hour } = aiPlanner.localNow(row.timeZone, now);
      if (row.day !== aiPlanner.addDays(today, -1) || hour < TELL_FROM || hour >= TELL_UNTIL) continue;
      const told = await calorie.claimTold(row.id, row.day);
      if (told) notifyMember.lighterDay(row.id, { over: round10(told.eatenKcal - told.baseKcal), kcal: told.nextKcal });
    }
    if (counts.lighter || counts.failed) console.log(`[calories] days closed ${counts.closed}, made lighter ${counts.lighter}, failed ${counts.failed}`);
    return counts;
  } finally {
    running = false;
  }
}

let timer = null;
function start() {
  if (timer) return;
  const go = () => run().catch((err) => console.error('[calories] run failed:', err.message));
  setTimeout(go, 75_000).unref();
  timer = setInterval(go, EVERY_MS);
  timer.unref();
}

module.exports = { eatenIn, lighterDay, holdReason, usual, balanceFor, range, forDay, closeDay, run, start };
