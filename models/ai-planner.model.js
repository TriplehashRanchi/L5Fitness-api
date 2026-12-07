/** The AI planner's settings, its daily record, and which members it plans for (see services/ai-planner.js). */
const db = require('../services/db');

const DEFAULTS = { mode: 'ai', audience: 'everyone', planIds: [] };
const MODES = ['ai', 'ai_unassigned', 'dietitian'];
const AUDIENCES = ['everyone', 'plans'];

let cached = { at: 0, value: null };

/** The admin's choices, with defaults filled in. Read again at most every 30 seconds. */
async function settings() {
  if (cached.value && Date.now() - cached.at < 30_000) return cached.value;
  const { rows } = await db.query("select value from app_settings where key = 'ai_planner'");
  const value = { ...DEFAULTS, ...(rows[0]?.value ?? {}) };
  cached = { at: Date.now(), value };
  return value;
}

async function saveSettings(value, by) {
  await db.query(
    `insert into app_settings (key, value, updated_by) values ('ai_planner', $1::jsonb, $2)
     on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
    [JSON.stringify(value), by]
  );
  cached = { at: 0, value: null };
  return settings();
}

const MEMBER = `m.user_id as id, m.name, m.time_zone as "timeZone", m.language, m.ai_plans_off as "aiOff",
  (b.user_id is not null and b.completed_at is not null) as "hasProfile",
  exists (select 1 from client_assignments a join members d on d.user_id = a.dietitian_id and d.role = 'dietitian' and not d.disabled
          where a.member_id = m.user_id and a.accepted_at is not null and coalesce(b.share_with_dietitian, false)) as "hasDietitian",
  (select ms.plan_id from memberships ms where ms.member_id = m.user_id and ms.status = 'active'
     and current_date between ms.starts_on and ms.ends_on order by ms.ends_on desc limit 1) as "membershipPlanId"`;

/** Every active member, with what the planner needs to decide about them. */
async function members() {
  const { rows } = await db.query(
    `select ${MEMBER} from members m left join body_profiles b on b.user_id = m.user_id
     where m.role = 'member' and not m.disabled order by m.created_at`
  );
  return rows;
}

async function member(id) {
  const { rows } = await db.query(
    `select ${MEMBER} from members m left join body_profiles b on b.user_id = m.user_id
     where m.user_id = $1 and m.role = 'member' and not m.disabled`, [id]
  );
  return rows[0] ?? null;
}

async function setMemberOff(id, off) {
  const { rowCount } = await db.query("update members set ai_plans_off = $2 where user_id = $1 and role = 'member'", [id, off]);
  return rowCount > 0;
}

/** What the planner did for one member on one day (null = nothing yet). */
async function runFor(memberId, day) {
  const { rows } = await db.query(
    `select status, reason, summary, attempts, replans, updated_at as "updatedAt" from ai_plan_runs where member_id = $1 and plan_day = $2`,
    [memberId, day]
  );
  return rows[0] ?? null;
}

/** Records a run. A failure counts an attempt; a re-plan counts a re-plan. */
async function record({ memberId, day, status, reason = null, summary = null, model = null, replan = false }) {
  await db.query(
    `insert into ai_plan_runs (member_id, plan_day, status, reason, summary, model, replans)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (member_id, plan_day) do update set status = excluded.status, reason = excluded.reason,
       summary = coalesce(excluded.summary, ai_plan_runs.summary), model = coalesce(excluded.model, ai_plan_runs.model),
       attempts = ai_plan_runs.attempts + case when excluded.status = 'failed' then 1 else 0 end,
       replans = ai_plan_runs.replans + excluded.replans, updated_at = now()`,
    [memberId, day, status, reason?.slice(0, 300) ?? null, summary?.slice(0, 300) ?? null, model, replan ? 1 : 0]
  );
}

/** The newest runs, for the console. */
async function recentRuns(limit = 200) {
  const { rows } = await db.query(
    `select r.member_id as "memberId", m.name, r.plan_day::text as day, r.status, r.reason, r.summary, r.attempts, r.replans, r.updated_at as "updatedAt"
     from ai_plan_runs r join members m on m.user_id = r.member_id
     order by r.plan_day desc, r.updated_at desc limit $1`, [limit]
  );
  return rows;
}

/** Does this member already have anything planned that day, and who wrote it? */
async function planOn(memberId, day) {
  const { rows } = await db.query(
    `select (select count(*)::int from diet_items where member_id = $1 and plan_day = $2) as meals,
            (select count(*)::int from diet_items where member_id = $1 and plan_day = $2 and created_by <> 'l5-coach') as "mealsByStaff",
            (select created_by from client_training_plans where member_id = $1 and plan_day = $2) as "workoutBy"`,
    [memberId, day]
  );
  return rows[0];
}

/** Titles of the last few days' plans, so the next day is different. */
async function recentPlans(memberId, day, days = 3) {
  const { rows } = await db.query(
    `select plan_day::text as day, meal_slot as slot, title from diet_items
     where member_id = $1 and plan_day between $2::date - $3::int and $2::date - 1 order by plan_day, sort_order`,
    [memberId, day, days]
  );
  const training = await db.query(
    `select plan_day::text as day, title from client_training_plans
     where member_id = $1 and plan_day between $2::date - $3::int and $2::date - 1 order by plan_day`,
    [memberId, day, days]
  );
  return { meals: rows, workouts: training.rows };
}

/** The member's latest check-in (sleep, energy, hunger, stress), if one is from the last 2 days. */
async function latestCheckin(memberId, day) {
  const { rows } = await db.query(
    `select local_day::text as day, sleep_hours::float8 as "sleepHours", sleep_quality as "sleepQuality", energy, hunger, stress, alcohol_drinks as "alcoholDrinks"
     from daily_checkins where member_id = $1 and local_day between $2::date - 1 and $2::date order by local_day desc limit 1`,
    [memberId, day]
  );
  return rows[0] ?? null;
}

/**
 * Writes the day's plan in one go and returns true; false when (without `replace`) the day was planned meanwhile. With `replace`, the day's meals not yet eaten and its workout are removed
 * first; otherwise nothing that exists is touched.
 */
async function writePlan({ memberId, day, meals, workout, replace }) {
  return db.transaction(async (client) => {
    // One writer per member: the month, "Plan now" and a re-plan from chat cannot write at the same time.
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`ai-plan:${memberId}`]);
    if (!replace) {
      const { rows } = await client.query(
        `select exists (select 1 from diet_items where member_id = $1 and plan_day = $2)
             or exists (select 1 from client_training_plans where member_id = $1 and plan_day = $2) as taken`, [memberId, day]);
      // Someone planned the day while the plan was being written: theirs stays.
      if (rows[0].taken) return false;
    }
    if (replace) {
      // Meals already ticked as eaten stay: the new plan covers the rest of the day.
      await client.query(
        `delete from diet_items i where i.member_id = $1 and i.plan_day = $2
         and not exists (select 1 from diet_completions c where c.item_id = i.id)`, [memberId, day]);
      await client.query('delete from client_training_plans where member_id = $1 and plan_day = $2', [memberId, day]);
    }
    const order = { breakfast: 1, lunch: 2, snack: 3, dinner: 4, supplement: 5 };
    for (const [i, m] of meals.entries()) {
      await client.query(
        `insert into diet_items (member_id, plan_day, meal_slot, title, details, calories, sort_order, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, 'l5-coach')`,
        [memberId, day, m.mealSlot, m.title, m.details, m.calories, order[m.mealSlot] * 10 + i]
      );
    }
    if (workout) {
      await client.query(
        `insert into client_training_plans (member_id, plan_day, title, duration_min, kcal_estimate, instructions, created_by)
         values ($1, $2, $3, $4, $5, $6, 'l5-coach')
         on conflict (member_id, plan_day) do nothing`,
        [memberId, day, workout.title, workout.durationMin, workout.kcal, workout.instructions]
      );
    }
    return true;
  });
}

// ── The month ────────────────────────────────────────────────────────────────────────────────

const CYCLE = `member_id as "memberId", starts_on::text as "startsOn", ends_on::text as "endsOn", fingerprint, inputs,
  weight_kg::float8 as "weightKg", reason, summary, model, pending_reason as "pendingReason", pending_at as "pendingAt",
  failures, last_error as "lastError", retry_at as "retryAt", targets, advice, updated_at as "updatedAt"`;

/** Every member's current month (by member id). */
async function cycles() {
  const { rows } = await db.query(`select ${CYCLE} from ai_plan_cycles`);
  return new Map(rows.map((r) => [r.memberId, r]));
}

async function cycle(memberId) {
  const { rows } = await db.query(`select ${CYCLE} from ai_plan_cycles where member_id = $1`, [memberId]);
  return rows[0] ?? null;
}

/** A change was noticed: remember when (the first time) and what, so the month is rewritten a little later. */
async function markPending(memberId, reason) {
  await db.query(
    `insert into ai_plan_cycles (member_id, pending_reason, pending_at) values ($1, $2, now())
     on conflict (member_id) do update set pending_reason = excluded.pending_reason,
       pending_at = coalesce(ai_plan_cycles.pending_at, now()), updated_at = now()`,
    [memberId, String(reason).slice(0, 300)]
  );
}

/** AI plans are off for this member now: L5 Coach's days from `from` on go, and so does their month. */
async function dropFuture(memberId, from) {
  await db.transaction(async (client) => {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`ai-plan:${memberId}`]);
    await client.query(
      `delete from diet_items i where i.member_id = $1 and i.plan_day >= $2 and i.created_by = 'l5-coach'
       and not exists (select 1 from diet_completions c where c.item_id = i.id)`, [memberId, from]);
    await client.query("delete from client_training_plans where member_id = $1 and plan_day >= $2 and created_by = 'l5-coach'", [memberId, from]);
    await client.query('delete from ai_plan_cycles where member_id = $1', [memberId]);
  });
}

/** The change went away again (set back as it was). */
async function clearPending(memberId) {
  await db.query('update ai_plan_cycles set pending_reason = null, pending_at = null where member_id = $1', [memberId]);
}

/** The month was written: what it was made from, and nothing pending any more. */
async function saveCycle({ memberId, startsOn, endsOn, fingerprint, inputs, weightKg, reason, summary, model, targets = null, advice = null }) {
  await db.query(
    `insert into ai_plan_cycles (member_id, starts_on, ends_on, fingerprint, inputs, weight_kg, reason, summary, model, targets, advice)
     values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10::jsonb, $11::jsonb)
     on conflict (member_id) do update set starts_on = excluded.starts_on, ends_on = excluded.ends_on,
       fingerprint = excluded.fingerprint, inputs = excluded.inputs, weight_kg = excluded.weight_kg, reason = excluded.reason,
       summary = excluded.summary, model = excluded.model, targets = excluded.targets, advice = excluded.advice,
       pending_reason = null, pending_at = null, failures = 0, last_error = null, retry_at = null, created_at = now(), updated_at = now()`,
    [memberId, startsOn, endsOn, fingerprint, JSON.stringify(inputs ?? {}), weightKg ?? null, reason?.slice(0, 300) ?? null, summary?.slice(0, 300) ?? null, model,
      targets ? JSON.stringify(targets) : null, advice ? JSON.stringify(advice) : null]
  );
}

/** Adds the targets and suggestions to a month written before they existed (nothing else changes). */
async function saveAdvice(memberId, targets, advice) {
  await db.query('update ai_plan_cycles set targets = $2::jsonb, advice = $3::jsonb where member_id = $1',
    [memberId, JSON.stringify(targets), JSON.stringify(advice)]);
}

/** The member's average steps a day over the last 14 days (days with a count only), or null with under 3 days. */
async function recentSteps(memberId, day) {
  const { rows } = await db.query(
    `select count(*)::int n, avg(steps)::float8 a from step_logs where user_id = $1 and steps > 0 and local_day between $2::date - 14 and $2::date - 1`, [memberId, day]);
  return rows[0].n >= 3 ? Math.round(rows[0].a) : null;
}

/**
 * How the member really lives with their plan over the 4 weeks before `day`, worked out in SQL (no AI):
 * which meal times they tick or skip, which planned dishes they never eat or always eat, what they log
 * themselves and at what time, workouts done, weight over the month, water and steps against targets, and
 * the goals agreed with their dietitian this week. The month writer plans around these.
 */
async function habits(memberId, day, timeZone = 'Asia/Kolkata') {
  const q = (sql, args = []) => db.query(sql, [memberId, day, ...args]).then((r) => r.rows);
  const [slots, dishes, logged, times, workouts, weights, water, steps, actions] = await Promise.all([
    q(`select i.meal_slot as slot, count(*)::int as planned, count(c.item_id)::int as ticked
       from diet_items i left join diet_completions c on c.item_id = i.id
       where i.member_id = $1 and i.plan_day between $2::date - 28 and $2::date - 1 group by 1`),
    q(`select i.title, count(*)::int as planned, count(c.item_id)::int as ticked
       from diet_items i left join diet_completions c on c.item_id = i.id
       where i.member_id = $1 and i.plan_day between $2::date - 28 and $2::date - 1
       group by 1 having count(*) >= 2 order by count(*) desc limit 60`),
    q(`select meal_type as slot, note from meals
       where user_id = $1 and local_day between $2::date - 28 and $2::date - 1 and note is not null
       order by eaten_at desc limit 40`),
    q(`select meal_type as slot, count(*)::int as n,
         to_char(make_time(0, 0, 0) + percentile_cont(0.5) within group (order by extract(epoch from (eaten_at at time zone $3)::time)) * interval '1 second', 'HH24:MI') as usual
       from meals where user_id = $1 and local_day between $2::date - 28 and $2::date - 1 group by 1 having count(*) >= 3`, [timeZone]),
    q(`select count(*)::int as planned,
         count(*) filter (where exists (select 1 from workout_logs w where w.user_id = p.member_id and w.local_day = p.plan_day and w.workout_id is null and w.title = p.title))::int as done,
         (select count(*)::int from workout_logs w where w.user_id = $1 and w.local_day between $2::date - 28 and $2::date - 1) as logged
       from client_training_plans p where p.member_id = $1 and p.plan_day between $2::date - 28 and $2::date - 1`),
    q(`select local_day::text as day, weight_kg::float8 as kg from weight_logs
       where user_id = $1 and local_day between $2::date - 35 and $2::date - 1 order by local_day, created_at`),
    q(`select count(distinct local_day)::int as days, (sum(amount_ml) / greatest(count(distinct local_day), 1))::int as avg
       from water_logs where user_id = $1 and local_day between $2::date - 14 and $2::date - 1`),
    q(`select count(*)::int as days, avg(steps)::int as avg from step_logs
       where user_id = $1 and steps > 0 and local_day between $2::date - 14 and $2::date - 1`),
    q(`select a.title, a.metric, a.target_count as times from weekly_actions a
       where a.member_id = $1 and a.week_start = (select max(week_start) from weekly_actions where member_id = $1 and week_start <= $2::date)`),
  ]);
  return { slots, dishes, logged, times, workouts: workouts[0], weights, water: water[0], steps: steps[0], actions };
}

/** Writing the month failed: try again later (30 minutes, then an hour, … up to 6 hours). */
async function failCycle(memberId, error) {
  await db.query(
    `insert into ai_plan_cycles (member_id, failures, last_error, retry_at) values ($1, 1, $2, now() + interval '30 minutes')
     on conflict (member_id) do update set failures = ai_plan_cycles.failures + 1, last_error = excluded.last_error,
       retry_at = now() + least(ai_plan_cycles.failures + 1, 12) * interval '30 minutes', updated_at = now()`,
    [memberId, String(error).slice(0, 300)]
  );
}

/**
 * Writes the month's days in one go, from `from` on: L5 Coach's earlier plans from that day on are replaced
 * (meals already ticked stay), and a day a dietitian planned is left as it is. Returns the days written.
 * `days` is [{ day, meals, workout }].
 */
async function writeMonth({ memberId, from, days }) {
  return db.transaction(async (client) => {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`ai-plan:${memberId}`]);
    await client.query(
      `delete from diet_items i where i.member_id = $1 and i.plan_day >= $2 and i.created_by = 'l5-coach'
       and not exists (select 1 from diet_completions c where c.item_id = i.id)`, [memberId, from]);
    await client.query("delete from client_training_plans where member_id = $1 and plan_day >= $2 and created_by = 'l5-coach'", [memberId, from]);
    // Whatever is still there (a dietitian's plan, or a meal already ticked) keeps its day.
    const { rows } = await client.query(
      `select plan_day::text as day from diet_items where member_id = $1 and plan_day >= $2
       union select plan_day::text from client_training_plans where member_id = $1 and plan_day >= $2`, [memberId, from]);
    const taken = new Set(rows.map((r) => r.day));
    const order = { breakfast: 1, lunch: 2, snack: 3, dinner: 4, supplement: 5 };
    const meals = { day: [], slot: [], title: [], details: [], kcal: [], sort: [] };
    const work = { day: [], title: [], min: [], kcal: [], text: [] };
    const written = [];
    for (const d of days) {
      if (taken.has(d.day)) continue;
      written.push(d.day);
      d.meals.forEach((m, i) => {
        meals.day.push(d.day); meals.slot.push(m.mealSlot); meals.title.push(m.title); meals.details.push(m.details);
        meals.kcal.push(m.calories); meals.sort.push(order[m.mealSlot] * 10 + i);
      });
      if (d.workout) {
        work.day.push(d.day); work.title.push(d.workout.title); work.min.push(d.workout.durationMin);
        work.kcal.push(d.workout.kcal); work.text.push(d.workout.instructions);
      }
    }
    if (meals.day.length) {
      await client.query(
        `insert into diet_items (member_id, plan_day, meal_slot, title, details, calories, sort_order, created_by)
         select $1, d, s, t, x, k, o, 'l5-coach' from unnest($2::date[], $3::text[], $4::text[], $5::text[], $6::int[], $7::int[]) as u(d, s, t, x, k, o)`,
        [memberId, meals.day, meals.slot, meals.title, meals.details, meals.kcal, meals.sort]);
    }
    if (work.day.length) {
      await client.query(
        `insert into client_training_plans (member_id, plan_day, title, duration_min, kcal_estimate, instructions, created_by)
         select $1, d, t, m, k, x, 'l5-coach' from unnest($2::date[], $3::text[], $4::int[], $5::int[], $6::text[]) as u(d, t, m, k, x)
         on conflict (member_id, plan_day) do nothing`,
        [memberId, work.day, work.title, work.min, work.kcal, work.text]);
    }
    return written;
  });
}

// ── What the member is dealing with ──────────────────────────────────────────────────────────

/** A lasting problem the member told L5 Coach about. */
async function addNote(memberId, note) {
  await db.query('insert into ai_member_notes (member_id, note) values ($1, $2)', [memberId, String(note).trim().slice(0, 280)]);
}

/** The newest lasting problems from the last 90 days (newest first). */
async function notes(memberId, limit = 6) {
  const { rows } = await db.query(
    `select note, created_at::date::text as day from ai_member_notes
     where member_id = $1 and created_at > now() - interval '90 days' order by created_at desc limit $2`, [memberId, limit]);
  return rows;
}

/** Recent days the member asked L5 Coach to change their plan, and why. */
async function replanReasons(memberId, day, days = 30) {
  const { rows } = await db.query(
    `select plan_day::text as day, reason from ai_plan_runs
     where member_id = $1 and replans > 0 and reason is not null and plan_day between $2::date - $3::int and $2::date
     order by plan_day desc limit 8`, [memberId, day, days]);
  return rows;
}

/** Sleep, energy, hunger and stress over the last two weeks: averages, and how many days were checked in. */
async function checkinTrend(memberId, day, days = 14) {
  const { rows } = await db.query(
    `select count(*)::int as days, round(avg(sleep_hours), 1)::float8 as "sleepHours", round(avg(sleep_quality), 1)::float8 as "sleepQuality",
            round(avg(energy), 1)::float8 as energy, round(avg(hunger), 1)::float8 as hunger, round(avg(stress), 1)::float8 as stress, count(*) filter (where alcohol_drinks > 0)::int as "drinkDays", coalesce(sum(alcohol_drinks), 0)::int as drinks
     from daily_checkins where member_id = $1 and local_day between $2::date - $3::int and $2::date`, [memberId, day, days]);
  return rows[0]?.days ? rows[0] : null;
}

module.exports = { habits, DEFAULTS, MODES, AUDIENCES, settings, saveSettings, members, member, setMemberOff, runFor, record, recentRuns, planOn, recentPlans, latestCheckin, writePlan,
  cycles, cycle, markPending, clearPending, dropFuture, saveCycle, saveAdvice, recentSteps, failCycle, writeMonth, addNote, notes, replanReasons, checkinTrend };
