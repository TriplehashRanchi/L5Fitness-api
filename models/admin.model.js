const db = require('../services/db');
const { GYM_TODAY } = require('../services/gym-day');
const env = require('../config/env');

// ── Dashboard ─────────────────────────────────────────────────────────────────────────────────

async function overview() {
  const { rows } = await db.query(
    `select
       (select count(*)::int from members where role = 'member') as members,
       (select count(*)::int from members where role = 'member' and created_at >= now() - interval '7 days') as "newMembers7",
       (select count(*)::int from members where role = 'dietitian' and not disabled) as dietitians,
       (select count(*)::int from dietitian_invites) as "pendingInvites",
       (select count(*)::int from members m join body_profiles b on b.user_id = m.user_id
          where m.role = 'member' and b.share_with_dietitian
            and not exists (select 1 from client_assignments a where a.member_id = m.user_id)) as "unassignedClients",
       (select count(distinct user_id)::int from workout_logs where local_day >= ${GYM_TODAY} - 6) as "activeMembers7",
       (select count(*)::int from workout_logs where local_day >= ${GYM_TODAY} - 6) as "workouts7",
       (select count(*)::int from diet_items where plan_day between ${GYM_TODAY} - 6 and ${GYM_TODAY}) as "planned7",
       (select count(*)::int from diet_completions c join diet_items i on i.id = c.item_id
          where i.plan_day between ${GYM_TODAY} - 6 and ${GYM_TODAY}) as "done7"`
  );
  return rows[0];
}

/**
 * What the dashboard draws around those totals, all from real records:
 *   compare       the same "new" and "active" counts for the 7 days before, for the up/down arrows
 *   growth        one row per day for the last 30 days: how many members there were, and how many joined
 *   recentMembers the latest people to join
 *   todayClasses  today's classes (in the gym's time zone) with how many places are booked
 *   heat          workouts logged per day, last 12 weeks
 *   goals         how many members want to lose, keep or gain weight
 *   mix           how many train at a gym or at home, by food type and sex (counts only)
 *   topMembers    the 3 with the most workouts this week
 *   dietitianLoad clients per dietitian
 */
async function dashboard() {
  const zone = env.gymTimeZone;
  const [compare, growth, recent, classes, heat, goals, mix, top, load] = await Promise.all([
    db.query(
      `select
         (select count(*)::int from members where role = 'member'
            and created_at >= now() - interval '14 days' and created_at < now() - interval '7 days') as "newMembersPrev7",
         (select count(distinct user_id)::int from workout_logs
            where local_day between ${GYM_TODAY} - 13 and ${GYM_TODAY} - 7) as "activeMembersPrev7"`),
    db.query(
      `with days as (select generate_series((now() at time zone $1)::date - 29, (now() at time zone $1)::date, interval '1 day')::date as day)
       select d.day::text as day,
         (select count(*)::int from members m where m.role = 'member' and (m.created_at at time zone $1)::date <= d.day) as total,
         (select count(*)::int from members m where m.role = 'member' and (m.created_at at time zone $1)::date = d.day) as joined
       from days d order by d.day`, [zone]),
    db.query(
      `select m.user_id as id, m.name, m.email, m.image, m.created_at as "joinedAt",
              (b.user_id is not null) as "setupDone",
              (select d.name from client_assignments a join members d on d.user_id = a.dietitian_id where a.member_id = m.user_id limit 1) as "dietitianName"
       from members m left join body_profiles b on b.user_id = m.user_id
       where m.role = 'member' order by m.created_at desc limit 4`),
    db.query(
      `select s.id, s.name, s.trainer, to_char(s.start_time, 'HH24:MI') as "startTime", s.duration_min as "durationMin", s.capacity,
              (select count(*)::int from class_bookings b where b.slot_id = s.id and b.class_date = (now() at time zone $1)::date) as booked
       from class_slots s
       where s.is_active and extract(dow from (now() at time zone $1))::int = any(s.weekdays)
       order by s.start_time limit 6`, [zone]),
    // Workouts logged per day over the last 12 weeks, for the activity heat map.
    db.query(
      `select local_day::text as day, count(*)::int as n from workout_logs
       where local_day >= (now() at time zone $1)::date - 83 group by local_day`, [zone]),
    // What the members who finished setup want to do: lose, keep or gain weight.
    db.query(`select b.goal, count(*)::int as n from body_profiles b join members m on m.user_id = b.user_id where m.role = 'member' group by b.goal`),
    db.query(`select b.goes_to_gym as gym, b.diet_type as diet, b.sex, count(*)::int as n
      from body_profiles b join members m on m.user_id = b.user_id where m.role = 'member' group by 1, 2, 3`),
    // The members who logged the most workouts in the last 7 days.
    db.query(
      `select m.user_id as id, m.name, m.email, m.image, count(*)::int as workouts
       from workout_logs w join members m on m.user_id = w.user_id::text
       where w.local_day >= (now() at time zone $1)::date - 6 and m.role = 'member'
       group by m.user_id, m.name, m.email, m.image order by workouts desc, lower(m.name) limit 3`, [zone]),
    // How many clients each dietitian has.
    db.query(
      `select d.user_id as id, d.name, d.email, d.image, d.disabled,
              (select count(*)::int from client_assignments a where a.dietitian_id = d.user_id) as clients
       from members d where d.role = 'dietitian' order by clients desc, lower(d.name) limit 6`),
  ]);
  const caseCounts = (await db.query(
    `select count(*) filter (where status <> 'resolved')::int as open,
            count(*) filter (where status = 'escalated')::int as escalated from cases`)).rows[0];
  return {
    openCases: caseCounts.open, escalatedCases: caseCounts.escalated,
    compare: compare.rows[0], growth: growth.rows, recentMembers: recent.rows, todayClasses: classes.rows,
    heat: heat.rows, goals: goals.rows, mix: mix.rows, topMembers: top.rows, dietitianLoad: load.rows,
  };
}

// ── Search ────────────────────────────────────────────────────────────────────────────────────

/**
 * One search box for the whole console: members, dietitians, workouts and classes, a few of each.
 * `hasClientPage` says whether the member's client page will open (the same rule as canManage).
 */
async function search(text, limit = 5) {
  const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
  const starts = `${text.replace(/[\\%_]/g, '\\$&')}%`;
  // Names that start with the text come first, then the rest by name.
  const people = (role) =>
    db.query(
      `select m.user_id as id, m.name, m.email, m.image, m.disabled, d.name as "dietitianName",
              (b.user_id is not null) as "setupDone", coalesce(b.share_with_dietitian, false) as sharing,
              (coalesce(b.share_with_dietitian, false) and a.accepted_at is not null
                 and d.role = 'dietitian' and not d.disabled) as "hasClientPage"
       from members m
       left join body_profiles b on b.user_id = m.user_id
       left join client_assignments a on a.member_id = m.user_id
       left join members d on d.user_id = a.dietitian_id
       where m.role = $1 and (m.name ilike $2 or m.email ilike $2)
       order by (m.name ilike $3 or m.email ilike $3) desc, lower(m.name), m.email limit $4`,
      [role, like, starts, limit]
    );
  const [members, dietitians, workouts, classes] = await Promise.all([
    people('member'),
    people('dietitian'),
    db.query(
      `select w.id, w.title, c.name as "categoryName", w.level, w.duration_min as "durationMin", w.is_active as "isActive"
       from workouts w join workout_categories c on c.slug = w.category_slug
       where w.title ilike $1 or w.focus ilike $1 or w.coach ilike $1 or c.name ilike $1
       order by w.is_active desc, (w.title ilike $2) desc, lower(w.title) limit $3`,
      [like, starts, limit]
    ),
    db.query(
      `select id, name, trainer, to_char(start_time, 'HH24:MI') as "startTime", is_active as "isActive"
       from class_slots where name ilike $1 or trainer ilike $1
       order by is_active desc, (name ilike $2) desc, lower(name) limit $3`,
      [like, starts, limit]
    ),
  ]);
  return {
    members: members.rows.map(({ disabled, ...m }) => m),
    dietitians: dietitians.rows.map(({ dietitianName, setupDone, sharing, hasClientPage, ...d }) => d),
    workouts: workouts.rows,
    classes: classes.rows,
  };
}

// ── Dietitians ────────────────────────────────────────────────────────────────────────────────

async function listDietitians() {
  const active = await db.query(
    `select m.user_id as id, m.name, m.email, m.image, m.disabled, m.last_seen_at as "lastSeenAt",
            (select count(*)::int from client_assignments a where a.dietitian_id = m.user_id) as clients
     from members m where m.role = 'dietitian' order by lower(m.name), m.email`
  );
  const invites = await db.query('select email, created_at as "invitedAt" from dietitian_invites order by created_at desc');
  return { dietitians: active.rows, invites: invites.rows };
}

/** Returns 'promoted' | 'invited' | 'already' | 'admin'. */
async function inviteDietitian(email, invitedBy) {
  const address = email.toLowerCase();
  const { rows } = await db.query('select user_id, role, email_verified from members where lower(email) = $1', [address]);
  const existing = rows[0];
  if (existing?.role === 'admin') return 'admin';
  if (existing?.role === 'dietitian') return 'already';
  if (existing && existing.email_verified) {
    await db.query("update members set role = 'dietitian' where user_id = $1 and role = 'member'", [existing.user_id]);
    await db.query('delete from dietitian_invites where email = $1', [address]);
    return 'promoted';
  }
  await db.query('insert into dietitian_invites (email, invited_by) values ($1, $2) on conflict (email) do nothing', [address, invitedBy]);
  return 'invited';
}

const removeInvite = async (email) =>
  (await db.query('delete from dietitian_invites where email = $1', [email.toLowerCase()])).rowCount > 0;

/** Back to an ordinary member; their clients become unassigned. */
async function demoteDietitian(userId) {
  return db.transaction(async (client) => {
    const r = await client.query(
      "update members set role = 'member', disabled = false where user_id = $1 and role = 'dietitian' returning email",
      [userId]
    );
    if (!r.rowCount) return false;
    await client.query('delete from client_assignments where dietitian_id = $1', [userId]);
    await client.query('delete from dietitian_invites where email = lower($1)', [r.rows[0].email]);
    return true;
  });
}

async function setDisabled(userId, disabled) {
  const { rowCount } = await db.query("update members set disabled = $2 where user_id = $1 and role = 'dietitian'", [userId, disabled]);
  return rowCount > 0;
}

// ── Members and assignment ────────────────────────────────────────────────────────────────────

/** filter: 'all' | 'unassigned' | 'assigned' */
async function listMembers({ search, filter, limit, offset }) {
  const params = [];
  const where = ["m.role = 'member'"];
  if (search) {
    params.push(`%${search.replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(m.name ilike $${params.length} or m.email ilike $${params.length})`);
  }
  if (filter === 'unassigned') where.push('a.member_id is null');
  if (filter === 'assigned') where.push('a.member_id is not null');
  params.push(limit, offset);
  const { rows } = await db.query(
    `select m.user_id as id, m.name, m.email, m.image, m.created_at as "joinedAt", m.last_seen_at as "lastSeenAt",
            (b.user_id is not null) as "setupDone", coalesce(b.share_with_dietitian, false) as sharing,
            b.goal, b.weight_kg::float8 as "weightKg", b.target_weight_kg::float8 as "targetWeightKg",
            d.user_id as "dietitianId", d.name as "dietitianName", d.email as "dietitianEmail",
            a.accepted_at as "acceptedAt",
            (select count(*)::int from workout_logs w where w.user_id = m.user_id and w.local_day >= ${GYM_TODAY} - 6) as "workouts7",
            (select count(*)::int from diet_items i where i.member_id = m.user_id and i.plan_day between ${GYM_TODAY} - 6 and ${GYM_TODAY}) as "planned7",
            (select count(*)::int from diet_completions c join diet_items i on i.id = c.item_id
               where c.member_id = m.user_id and i.plan_day between ${GYM_TODAY} - 6 and ${GYM_TODAY}) as "done7",
            count(*) over()::int as total
     from members m
     left join body_profiles b on b.user_id = m.user_id
     left join client_assignments a on a.member_id = m.user_id
     left join members d on d.user_id = a.dietitian_id
     where ${where.join(' and ')}
     order by m.last_seen_at desc, m.user_id limit $${params.length - 1} offset $${params.length}`,
    params
  );
  return { members: rows.map(({ total, ...r }) => r), total: rows[0]?.total ?? 0 };
}

// Changes of dietitian happen one at a time, so what was checked is still true when it is written.
const lockAssignments = (client) => client.query("select pg_advisory_xact_lock(hashtext('client-assignments'))");

const upsertAssignments = (client, memberIds, dietitianId, adminId) =>
  client.query(
    `insert into client_assignments (member_id, dietitian_id, assigned_by, accepted_at)
     select m.user_id, $2, $3, now() from members m where m.user_id = any($1::text[]) and m.role = 'member'
     on conflict (member_id) do update set dietitian_id = excluded.dietitian_id, assigned_by = excluded.assigned_by,
       assigned_at = case when client_assignments.dietitian_id = excluded.dietitian_id then client_assignments.assigned_at else now() end,
       accepted_at = coalesce(client_assignments.accepted_at, now())`,
    [memberIds, dietitianId, adminId]
  );

/**
 * dietitianId = null removes the assignment. `expected` (optional) is the dietitian the admin was looking at
 * (null: none): when it is no longer so, nothing changes. Returns { status, before } with status
 * 'ok' | 'no-member' | 'no-dietitian' | 'changed'.
 */
async function setAssignment(memberId, dietitianId, adminId, expected) {
  return db.transaction(async (client) => {
    await lockAssignments(client);
    const member = await client.query("select 1 from members where user_id = $1 and role = 'member'", [memberId]);
    if (!member.rowCount) return { status: 'no-member' };
    const before = (await client.query('select dietitian_id from client_assignments where member_id = $1', [memberId])).rows[0]?.dietitian_id ?? null;
    if (expected !== undefined && expected !== before && dietitianId !== before) return { status: 'changed', before };
    if (dietitianId === null) {
      await client.query('delete from client_assignments where member_id = $1', [memberId]);
      return { status: 'ok', before };
    }
    const d = await client.query("select 1 from members where user_id = $1 and role = 'dietitian' and not disabled", [dietitianId]);
    if (!d.rowCount) return { status: 'no-dietitian' };
    await upsertAssignments(client, [memberId], dietitianId, adminId);
    return { status: 'ok', before };
  });
}

/**
 * Assigns many members to one dietitian in one go. Nobody is taken from another dietitian unless the admin
 * confirmed that very move: `confirmed` maps a member id to the dietitian they were shown as leaving. With any
 * move not confirmed (or changed since), nothing is written and { conflicts, free, already } comes back.
 * Otherwise { assigned: [ids that changed], moved, already, skipped }. null: the dietitian is not available.
 */
async function bulkAssign(memberIds, dietitianId, adminId, confirmed = {}) {
  return db.transaction(async (client) => {
    await lockAssignments(client);
    const d = await client.query("select 1 from members where user_id = $1 and role = 'dietitian' and not disabled", [dietitianId]);
    if (!d.rowCount) return null;
    const { rows } = await client.query(
      `select m.user_id as id, m.name, m.email, a.dietitian_id as "fromId", a.accepted_at as "acceptedAt",
              coalesce(nullif(f.name, ''), f.email) as "fromName"
       from members m
       left join client_assignments a on a.member_id = m.user_id
       left join members f on f.user_id = a.dietitian_id
       where m.user_id = any($1::text[]) and m.role = 'member'
       order by lower(m.name), m.email`,
      [memberIds]
    );
    const others = rows.filter((r) => r.fromId && r.fromId !== dietitianId);
    // Already theirs (and accepted): left alone, and nobody is told again.
    const changed = rows.filter((r) => r.fromId !== dietitianId || !r.acceptedAt);
    const already = rows.length - changed.length;
    if (others.some((r) => confirmed[r.id] !== r.fromId)) {
      return { conflicts: others.map(({ acceptedAt, ...r }) => r), free: changed.length - others.length, already };
    }
    const assigned = changed.map((r) => r.id);
    if (assigned.length) await upsertAssignments(client, assigned, dietitianId, adminId);
    return { assigned, moved: others.length, already, skipped: memberIds.length - rows.length };
  });
}

/** Moves all of one dietitian's clients to another (used when a coach leaves). Returns how many moved. */
async function handOver(fromId, toId, adminId) {
  const { rowCount } = await db.query(
    `update client_assignments set dietitian_id = $2, assigned_by = $3, assigned_at = now()
     where dietitian_id = $1
       and exists (select 1 from members d where d.user_id = $2 and d.role = 'dietitian' and not d.disabled)`,
    [fromId, toId, adminId]
  );
  return rowCount;
}

const clientCount = async (dietitianId) =>
  (await db.query('select count(*)::int n from client_assignments where dietitian_id = $1', [dietitianId])).rows[0].n;

// ── Workout catalog ───────────────────────────────────────────────────────────────────────────

const WORKOUT = `w.id, w.slug, w.title, w.category_slug as "categorySlug", c.name as "categoryName", w.level,
  w.duration_min as "durationMin", w.kcal_estimate as "kcalEstimate", w.exercise_count as "exerciseCount",
  w.focus, w.coach, w.icon, w.is_program as "isProgram", w.is_active as "isActive", w.sort_order as "sortOrder"`;

const slugify = (text) =>
  text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'workout';

async function uniqueSlug(table, base) {
  let slug = base;
  for (let n = 2; n < 100; n += 1) {
    const { rowCount } = await db.query(`select 1 from ${table} where slug = $1`, [slug]);
    if (!rowCount) return slug;
    slug = `${base}-${n}`;
  }
  return `${base}-${Date.now().toString(36)}`;
}

async function listWorkouts() {
  const { rows } = await db.query(
    `select ${WORKOUT} from workouts w join workout_categories c on c.slug = w.category_slug
     order by w.is_active desc, w.sort_order, lower(w.title)`
  );
  return rows;
}

async function getWorkout(id) {
  const { rows } = await db.query(`select ${WORKOUT} from workouts w join workout_categories c on c.slug = w.category_slug where w.id = $1`, [id]);
  return rows[0] ?? null;
}

async function categories() {
  const { rows } = await db.query('select slug, name from workout_categories order by sort_order, name');
  return rows;
}

async function createCategory(name) {
  const slug = await uniqueSlug('workout_categories', slugify(name));
  const { rows } = await db.query(
    `insert into workout_categories (slug, name, sort_order)
     values ($1, $2, coalesce((select max(sort_order) + 1 from workout_categories), 1)) returning slug, name`,
    [slug, name]
  );
  return rows[0];
}

async function createWorkout(d) {
  const slug = await uniqueSlug('workouts', slugify(d.title));
  const { rows } = await db.query(
    `insert into workouts (slug, title, category_slug, level, duration_min, kcal_estimate, exercise_count, focus, coach, icon, is_program, is_active, sort_order)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, coalesce((select max(sort_order) + 1 from workouts), 1)) returning id`,
    [slug, d.title, d.categorySlug, d.level, d.durationMin, d.kcalEstimate, d.exerciseCount, d.focus, d.coach, d.icon, d.isProgram, d.isActive]
  );
  return getWorkout(rows[0].id);
}

async function updateWorkout(id, d) {
  const { rowCount } = await db.query(
    `update workouts set title=$2, category_slug=$3, level=$4, duration_min=$5, kcal_estimate=$6, exercise_count=$7,
       focus=$8, coach=$9, icon=$10, is_program=$11, is_active=$12 where id = $1`,
    [id, d.title, d.categorySlug, d.level, d.durationMin, d.kcalEstimate, d.exerciseCount, d.focus, d.coach, d.icon, d.isProgram, d.isActive]
  );
  return rowCount ? getWorkout(id) : null;
}

/** A workout is never deleted (members' history points at it): it is switched off instead. */
async function setWorkoutActive(id, active) {
  const { rowCount } = await db.query('update workouts set is_active = $2 where id = $1', [id, active]);
  return rowCount > 0;
}

// ── Weekly plan (the workout Home shows each weekday) ─────────────────────────────────────────

async function weeklyPlan() {
  const { rows } = await db.query(
    `select d as weekday, w.id as "workoutId", w.title as "workoutTitle"
     from generate_series(0, 6) d left join plan_days p on p.weekday = d left join workouts w on w.id = p.workout_id
     order by d`
  );
  return rows;
}

async function setPlanDay(weekday, workoutId) {
  const w = await db.query('select 1 from workouts where id = $1 and is_active', [workoutId]);
  if (!w.rowCount) return false;
  await db.query(
    `insert into plan_days (weekday, workout_id) values ($1, $2)
     on conflict (weekday) do update set workout_id = excluded.workout_id`,
    [weekday, workoutId]
  );
  return true;
}

// ── Class timetable ───────────────────────────────────────────────────────────────────────────

const CLASS = `id, name, trainer, icon, weekdays, to_char(start_time, 'HH24:MI') as "startTime",
  duration_min as "durationMin", capacity, is_active as "isActive"`;

async function listClasses() {
  const { rows } = await db.query(`select ${CLASS} from class_slots order by is_active desc, start_time, lower(name)`);
  return rows;
}

async function createClass(d) {
  const { rows } = await db.query(
    `insert into class_slots (name, trainer, icon, weekdays, start_time, duration_min, capacity, is_active)
     values ($1,$2,$3,$4::smallint[],$5,$6,$7,$8) returning ${CLASS}`,
    [d.name, d.trainer, d.icon, d.weekdays, d.startTime, d.durationMin, d.capacity, d.isActive]
  );
  return rows[0];
}

async function updateClass(id, d) {
  const { rows } = await db.query(
    `update class_slots set name=$2, trainer=$3, icon=$4, weekdays=$5::smallint[], start_time=$6,
       duration_min=$7, capacity=$8, is_active=$9 where id = $1 returning ${CLASS}`,
    [id, d.name, d.trainer, d.icon, d.weekdays, d.startTime, d.durationMin, d.capacity, d.isActive]
  );
  return rows[0] ?? null;
}

async function setClassActive(id, active) {
  const { rowCount } = await db.query('update class_slots set is_active = $2 where id = $1', [id, active]);
  return rowCount > 0;
}

module.exports = {
  bulkAssign, handOver, clientCount,
  overview, dashboard, search, listDietitians, inviteDietitian, removeInvite, demoteDietitian, setDisabled,
  listMembers, setAssignment,
  listWorkouts, getWorkout, categories, createCategory, createWorkout, updateWorkout, setWorkoutActive,
  weeklyPlan, setPlanDay, listClasses, createClass, updateClass, setClassActive,
};
