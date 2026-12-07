const db = require('../services/db');
const profiles = require('./profile.model');

const COLS = `water_ml as "waterMl", steps, calories, protein_g as "proteinG",
  weekly_workouts as "weeklyWorkouts", updated_at as "updatedAt"`;

async function get(memberId) {
  const { rows } = await db.query(`select ${COLS} from client_targets where member_id = $1`, [memberId]);
  return rows[0] ?? { waterMl: null, steps: null, calories: null, proteinG: null, weeklyWorkouts: null, updatedAt: null };
}

/** Replaces all targets (null clears one). */
async function save(memberId, t, actor) {
  await db.query(
    `insert into client_targets (member_id, water_ml, steps, calories, protein_g, weekly_workouts, updated_by)
     values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (member_id) do update set water_ml = excluded.water_ml, steps = excluded.steps,
       calories = excluded.calories, protein_g = excluded.protein_g,
       weekly_workouts = excluded.weekly_workouts, updated_by = excluded.updated_by, updated_at = now()`,
    [memberId, t.waterMl, t.steps, t.calories, t.proteinG, t.weeklyWorkouts, actor]
  );
  return get(memberId);
}

/** The targets L5 Coach set with the member's month plan (null when it has not). */
async function fromCoach(memberId) {
  const { rows } = await db.query('select targets from ai_plan_cycles where member_id = $1 and starts_on is not null', [memberId]);
  return rows[0]?.targets ?? null;
}

/**
 * What the member must do today. The dietitian's number wins; then the one L5 Coach set for them with their
 * month plan (worked out from their body, goal and health); the member's own Settings value is only the last
 * fallback. `prescribed` = set by the dietitian, `byCoach` = set by L5 Coach; either way it is not changed in
 * Settings. `{ ai: false }` leaves L5 Coach's out (the planner itself, so its own numbers do not feed back).
 */
async function effective(memberId, { ai = true } = {}) {
  const [t, s, c] = await Promise.all([get(memberId), profiles.getSettings(memberId), ai ? fromCoach(memberId) : null]);
  const pick = (mine, coach, own) => (mine != null ? mine : coach != null ? coach : own);
  return {
    waterMl: pick(t.waterMl, c?.waterMl, s.waterGoalMl),
    steps: pick(t.steps, c?.steps, s.stepGoal),
    weeklyWorkouts: pick(t.weeklyWorkouts, c?.weeklyWorkouts, s.weeklyGoal),
    calories: t.calories ?? c?.calories ?? null,
    proteinG: t.proteinG ?? c?.proteinG ?? null,
    sleepHours: c?.sleepHours ?? null,
    prescribed: { waterMl: t.waterMl != null, steps: t.steps != null, weeklyWorkouts: t.weeklyWorkouts != null },
    byCoach: {
      waterMl: t.waterMl == null && c?.waterMl != null,
      steps: t.steps == null && c?.steps != null,
      weeklyWorkouts: t.weeklyWorkouts == null && c?.weeklyWorkouts != null,
    },
  };
}

module.exports = { get, save, effective, fromCoach };
