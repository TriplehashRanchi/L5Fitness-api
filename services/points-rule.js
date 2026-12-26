/**
 * How a day earns points. Plain numbers in, points out: no database here, so it is easy to test and read.
 *
 * The plan part is the same as Home's Daily quest (L5Fitness-app: components/today-card/quest-card.tsx): 10 for
 * each meal or workout ticked, 50 more when all of them are. Water and steps are measured against the member's
 * OWN targets, so someone with a small step goal can score as much as someone with a big one. Losing weight
 * never earns points.
 */

const POINTS = {
  tick: 10,        // each planned meal or workout ticked done (as on the Daily quest)
  swap: 5,         // a planned meal swapped for something else, and honestly logged (instead of the 10)
  planDone: 50,    // every planned meal and workout ticked (as on the Daily quest)
  water: 20,       // the day's water target reached (part of it for part of the water)
  steps: 20,       // the day's step target reached (part of it for part of the steps)
  checkin: 10,     // the daily check-in
  streakWeek: 50,  // every 7th day in a row (7, 14, 21 …)
  streakMonth: 200, // every 30th day in a row (30, 60, 90)
};

/** A day never earns more than this before streak bonuses, whatever is logged. */
const DAY_CAP = 200;

const part = (value, goal) => (goal > 0 ? Math.min(1, Math.max(0, (value ?? 0) / goal)) : 0);

/**
 * The points for one day.
 * @param {object} d
 * @param {number} d.dietTotal   planned diet items that day
 * @param {number} d.dietDone    of those, ticked done
 * @param {number} [d.dietSwapped] of those done, how many were something else eaten instead
 * @param {boolean} d.training   a workout was planned that day
 * @param {boolean} d.trainingDone the planned workout was ticked done
 * @param {number} d.waterMl, d.waterGoalMl
 * @param {number|null} d.steps, d.stepGoal
 * @param {boolean} d.checkedIn
 * @param {number} d.streak      days in a row that end on this day (0 when nothing was finished this day)
 * @returns {{ points: number, detail: { plan: number, bonus: number, water: number, steps: number, checkin: number, streak: number } }}
 */
function score(d) {
  const total = (d.dietTotal || 0) + (d.training ? 1 : 0);
  const ticked = Math.min(d.dietDone || 0, d.dietTotal || 0) + (d.training && d.trainingDone ? 1 : 0);
  const swapped = Math.min(d.dietSwapped || 0, d.dietDone || 0, d.dietTotal || 0);
  const detail = {
    plan: ticked * POINTS.tick - swapped * (POINTS.tick - POINTS.swap),
    bonus: total > 0 && ticked >= total ? POINTS.planDone : 0,
    // Rounded down: full points mean the target was really reached (the streak relies on it).
    water: Math.floor(POINTS.water * part(d.waterMl, d.waterGoalMl)),
    steps: Math.floor(POINTS.steps * part(d.steps, d.stepGoal)),
    checkin: d.checkedIn ? POINTS.checkin : 0,
    streak: 0,
  };
  const n = d.streak || 0;
  if (n > 0 && n % 7 === 0) detail.streak += POINTS.streakWeek;
  if (n > 0 && n % 30 === 0) detail.streak += POINTS.streakMonth;
  const base = Math.min(DAY_CAP, detail.plan + detail.bonus + detail.water + detail.steps + detail.checkin);
  return { points: base + detail.streak, detail };
}

/**
 * Ranks rows by points, highest first; equal points share a rank (1, 2, 2, 4). Names break ties in the order only.
 * @template {{ points: number, name: string|null }} T
 * @param {T[]} rows
 * @returns {(T & { rank: number })[]}
 */
function rank(rows) {
  const sorted = [...rows].sort((a, b) => b.points - a.points || String(a.name ?? '').localeCompare(String(b.name ?? '')));
  let current = 0;
  return sorted.map((r, i) => {
    if (i === 0 || r.points !== sorted[i - 1].points) current = i + 1;
    return { ...r, rank: current };
  });
}

module.exports = { POINTS, DAY_CAP, score, rank };
