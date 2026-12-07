/** Daily check-ins, and the week's agreed actions with the coach's review. Weeks start on Monday. */
const db = require('../services/db');

// ── Daily check-in ────────────────────────────────────────────────────────────────────────────

const CHECKIN = `local_day::text as day, sleep_hours::float8 as "sleepHours", sleep_quality as "sleepQuality", energy, hunger, stress,
  alcohol_drinks as "alcoholDrinks", alcohol_ml as "alcoholMl", alcohol_type as "alcoholType"`;

/** Saves what was answered for the day. A field left out keeps its earlier answer; null clears it. */
async function saveCheckin(memberId, day, fields) {
  const keys = { sleepHours: 'sleep_hours', sleepQuality: 'sleep_quality', energy: 'energy', hunger: 'hunger', stress: 'stress', alcoholDrinks: 'alcohol_drinks', alcoholMl: 'alcohol_ml', alcoholType: 'alcohol_type' };
  const given = Object.keys(keys).filter((k) => fields[k] !== undefined);
  const cols = given.map((k) => keys[k]);
  const values = given.map((k) => fields[k]);
  await db.query(
    `insert into daily_checkins (member_id, local_day${cols.map((c) => `, ${c}`).join('')}) values ($1, $2${values.map((_, i) => `, $${i + 3}`).join('')})
     on conflict (member_id, local_day) do update set updated_at = now()${cols.map((c) => `, ${c} = excluded.${c}`).join('')}`,
    [memberId, day, ...values]
  );
  const { rows } = await db.query(`select ${CHECKIN} from daily_checkins where member_id = $1 and local_day = $2`, [memberId, day]);
  return rows[0];
}

async function checkins(memberId, from, to) {
  const { rows } = await db.query(
    `select ${CHECKIN} from daily_checkins where member_id = $1 and local_day between $2 and $3 order by local_day desc`, [memberId, from, to]);
  return rows;
}

// ── Agreed actions ────────────────────────────────────────────────────────────────────────────

async function actionsFor(memberId, weekStart) {
  const { rows } = await db.query(
    `select id, metric, title, target_count as "targetCount" from weekly_actions where member_id = $1 and week_start = $2 order by created_at, id`,
    [memberId, weekStart]
  );
  return rows;
}

/** Replaces the week's agreed actions. Actions that stay keep their ticks (matched by id). */
async function replaceActions(memberId, weekStart, list, actorId) {
  return db.transaction(async (client) => {
    const keep = list.filter((a) => a.id).map((a) => a.id);
    await client.query('delete from weekly_actions where member_id = $1 and week_start = $2 and id <> all($3::uuid[])', [memberId, weekStart, keep]);
    for (const a of list) {
      if (a.id) {
        await client.query('update weekly_actions set title = $3, target_count = $4 where id = $1 and member_id = $2', [a.id, memberId, a.title, a.targetCount]);
      } else {
        await client.query(
          'insert into weekly_actions (member_id, week_start, metric, title, target_count, created_by) values ($1,$2,$3,$4,$5,$6)',
          [memberId, weekStart, a.metric, a.title, a.targetCount, actorId]
        );
      }
    }
  });
}

/** A custom action ticked (or un-ticked) by the member for a day. False when it is not theirs, or is not a custom action. */
async function setTick(memberId, actionId, day, done) {
  const { rows } = await db.query(`select week_start::text as week from weekly_actions where id = $1 and member_id = $2 and metric = 'custom'`, [actionId, memberId]);
  if (!rows[0]) return false;
  if (done) await db.query('insert into weekly_action_ticks (action_id, local_day) values ($1, $2) on conflict do nothing', [actionId, day]);
  else await db.query('delete from weekly_action_ticks where action_id = $1 and local_day = $2', [actionId, day]);
  return rows[0].week;
}

async function ticksFor(memberId, weekStart) {
  const { rows } = await db.query(
    `select t.action_id as "actionId", t.local_day::text as day from weekly_action_ticks t join weekly_actions a on a.id = t.action_id
     where a.member_id = $1 and a.week_start = $2`, [memberId, weekStart]);
  return rows;
}

// ── The coach's review ────────────────────────────────────────────────────────────────────────

async function reviewFor(memberId, weekStart) {
  const { rows } = await db.query(
    `select barriers, coach_feedback as "coachFeedback", reviewed_at as "reviewedAt", reviewed_by as "reviewedBy"
     from weekly_reviews where member_id = $1 and week_start = $2`, [memberId, weekStart]);
  return rows[0] ?? null;
}

async function saveReview(memberId, weekStart, { barriers, coachFeedback }, actorId) {
  await db.query(
    `insert into weekly_reviews (member_id, week_start, barriers, coach_feedback, reviewed_by) values ($1,$2,$3,$4,$5)
     on conflict (member_id, week_start) do update set barriers = excluded.barriers, coach_feedback = excluded.coach_feedback,
       reviewed_by = excluded.reviewed_by, reviewed_at = now()`,
    [memberId, weekStart, barriers, coachFeedback, actorId]
  );
  return reviewFor(memberId, weekStart);
}

/** Every review in a range of weeks, oldest first (for the progress summary). */
async function reviewsBetween(memberId, fromWeek, toWeek) {
  const { rows } = await db.query(
    `select week_start::text as "weekStart", barriers, coach_feedback as "coachFeedback" from weekly_reviews
     where member_id = $1 and week_start between $2 and $3 order by week_start`, [memberId, fromWeek, toWeek]);
  return rows;
}

module.exports = { saveCheckin, checkins, actionsFor, replaceActions, setTick, ticksFor, reviewFor, saveReview, reviewsBetween };
