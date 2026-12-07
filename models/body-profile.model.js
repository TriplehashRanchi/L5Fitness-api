const db = require('../services/db');

const COLUMNS = `goal, sex, birth_date::text as "birthDate", height_cm::float8 as "heightCm",
  weight_kg::float8 as "weightKg", target_weight_kg::float8 as "targetWeightKg",
  start_weight_kg::float8 as "startWeightKg", activity_level as "activityLevel",
  diet_type as "dietType", allergies, medical_notes as "medicalNotes",
  share_with_dietitian as "shareWithDietitian", completed_at as "completedAt", updated_at as "updatedAt",
  takes_medication as "takesMedication", pregnancy_status as "pregnancyStatus", has_injury as "hasInjury",
  injury_notes as "injuryNotes", has_restriction as "hasRestriction", restriction_notes as "restrictionNotes",
  screening_updated_at as "screeningUpdatedAt", screening_reviewed_at as "screeningReviewedAt",
  fasting, shift_work as "shiftWork", city, state, goes_to_gym as "goesToGym"`;

async function get(userId) {
  const { rows } = await db.query(`select ${COLUMNS} from body_profiles where user_id = $1`, [userId]);
  return rows[0] ?? null;
}

/**
 * Saves the setup answers. The first save also records the starting weight; later saves keep it.
 * A changed weight is added to the weight history, on the given calendar day.
 */
async function save(userId, p, day) {
  await db.transaction(async (client) => {
    const existing = await client.query('select weight_kg::float8 as w from body_profiles where user_id = $1', [userId]);
    await client.query(
      `insert into body_profiles (user_id, goal, sex, birth_date, height_cm, weight_kg, target_weight_kg,
         start_weight_kg, activity_level, diet_type, allergies, medical_notes, share_with_dietitian,
         takes_medication, pregnancy_status, has_injury, injury_notes, has_restriction, restriction_notes,
         screening_updated_at, fasting, shift_work, city, state, goes_to_gym)
       values ($1,$2,$3,$4,$5,$6,$7,$6,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
         case when $13::boolean is null and $14::text is null and $15::boolean is null and $17::boolean is null then null else now() end, $19, $20, $21, $22, $23)
       on conflict (user_id) do update set goal = excluded.goal, sex = excluded.sex,
         birth_date = excluded.birth_date, height_cm = excluded.height_cm, weight_kg = excluded.weight_kg,
         target_weight_kg = excluded.target_weight_kg, activity_level = excluded.activity_level,
         diet_type = excluded.diet_type, allergies = excluded.allergies, medical_notes = excluded.medical_notes,
         share_with_dietitian = excluded.share_with_dietitian, updated_at = now(),
         fasting = excluded.fasting, shift_work = excluded.shift_work,
         city = excluded.city, state = excluded.state, goes_to_gym = excluded.goes_to_gym,
         takes_medication = excluded.takes_medication, pregnancy_status = excluded.pregnancy_status,
         has_injury = excluded.has_injury, injury_notes = excluded.injury_notes,
         has_restriction = excluded.has_restriction, restriction_notes = excluded.restriction_notes,
         -- A changed screening answer asks for a new review; unchanged answers keep theirs.
         screening_reviewed_at = case when (body_profiles.takes_medication, body_profiles.pregnancy_status, body_profiles.has_injury,
             body_profiles.injury_notes, body_profiles.has_restriction, body_profiles.restriction_notes)
           is distinct from (excluded.takes_medication, excluded.pregnancy_status, excluded.has_injury,
             excluded.injury_notes, excluded.has_restriction, excluded.restriction_notes)
           then null else body_profiles.screening_reviewed_at end,
         screening_reviewed_by = case when (body_profiles.takes_medication, body_profiles.pregnancy_status, body_profiles.has_injury,
             body_profiles.injury_notes, body_profiles.has_restriction, body_profiles.restriction_notes)
           is distinct from (excluded.takes_medication, excluded.pregnancy_status, excluded.has_injury,
             excluded.injury_notes, excluded.has_restriction, excluded.restriction_notes)
           then null else body_profiles.screening_reviewed_by end,
         screening_updated_at = case when (body_profiles.takes_medication, body_profiles.pregnancy_status, body_profiles.has_injury,
             body_profiles.injury_notes, body_profiles.has_restriction, body_profiles.restriction_notes)
           is distinct from (excluded.takes_medication, excluded.pregnancy_status, excluded.has_injury,
             excluded.injury_notes, excluded.has_restriction, excluded.restriction_notes)
           then now() else body_profiles.screening_updated_at end`,
      [userId, p.goal, p.sex, p.birthDate, p.heightCm, p.weightKg, p.targetWeightKg, p.activityLevel,
       p.dietType, p.allergies, p.medicalNotes, p.shareWithDietitian,
       p.takesMedication, p.pregnancyStatus, p.hasInjury, p.injuryNotes, p.hasRestriction, p.restrictionNotes, p.fasting, p.shiftWork,
       p.city ?? null, p.state ?? null, p.goesToGym ?? null]
    );
    if (!existing.rowCount || existing.rows[0].w !== p.weightKg) {
      await client.query('insert into weight_logs (user_id, weight_kg, local_day) values ($1, $2, $3)', [userId, p.weightKg, day]);
    }
  });
  return get(userId);
}

/** A staff member confirms they have looked at the screening answers. Null when there is no profile. */
async function markScreeningReviewed(userId, staffId) {
  const { rowCount } = await db.query(
    'update body_profiles set screening_reviewed_at = now(), screening_reviewed_by = $2 where user_id = $1',
    [userId, staffId]
  );
  return rowCount > 0 ? get(userId) : null;
}

/** Records a new weight and makes it the member's current weight. */
async function addWeight(userId, weightKg, day) {
  return db.transaction(async (client) => {
    const upd = await client.query('update body_profiles set weight_kg = $2, updated_at = now() where user_id = $1', [userId, weightKg]);
    if (!upd.rowCount) return null; // no profile yet
    const { rows } = await client.query(
      `insert into weight_logs (user_id, weight_kg, local_day) values ($1, $2, $3)
       returning id, weight_kg::float8 as "weightKg", local_day::text as day`,
      [userId, weightKg, day]
    );
    return rows[0];
  });
}

/** Newest first. Enough for well over a year of weighing in most days: the app's graph looks back through all of it. */
async function weightHistory(userId, limit = 500) {
  const { rows } = await db.query(
    `select id, weight_kg::float8 as "weightKg", local_day::text as day from weight_logs
     where user_id = $1 order by local_day desc, created_at desc limit $2`,
    [userId, limit]
  );
  return rows;
}

module.exports = { get, save, addWeight, weightHistory, markScreeningReviewed };
