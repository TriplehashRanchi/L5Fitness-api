/**
 * Regional cohorts and Fitathon missions. Opt-in only: a member appears to others under a display name
 * they chose, with a count of actions. Weight, health details and photos are never part of it.
 */
const db = require('../services/db');
const { GYM_TODAY } = require('../services/gym-day');

const REGIONS = ['kerala', 'gulf', 'tamil_nadu', 'karnataka', 'andhra_telangana', 'general'];
const METRICS = {
  steps: { label: 'Steps', unit: 'steps' },
  workout_days: { label: 'Days trained', unit: 'days' },
  water_days: { label: 'Days with 1.5 litres of water', unit: 'days' },
  meal_log_days: { label: 'Days with a meal logged', unit: 'days' },
  checkin_days: { label: 'Days with a check-in', unit: 'days' },
};

// ── Cohorts ───────────────────────────────────────────────────────────────────────────────────

const COHORT = `c.id, c.name, c.region, c.description, c.active, (select count(*)::int from cohort_members x where x.cohort_id = c.id) as members`;

async function listCohorts({ onlyActive = false } = {}) {
  const { rows } = await db.query(`select ${COHORT} from cohorts c ${onlyActive ? 'where c.active' : ''} order by c.active desc, c.name`);
  return rows;
}

async function getCohort(id) {
  const { rows } = await db.query(`select ${COHORT} from cohorts c where c.id = $1`, [id]);
  return rows[0] ?? null;
}

async function saveCohort(id, c, by) {
  if (id) {
    await db.query('update cohorts set name = $2, region = $3, description = $4, active = $5 where id = $1', [id, c.name, c.region, c.description, c.active]);
    return getCohort(id);
  }
  const { rows } = await db.query('insert into cohorts (name, region, description, active, created_by) values ($1,$2,$3,$4,$5) returning id', [c.name, c.region, c.description, c.active, by]);
  return getCohort(rows[0].id);
}

/** { cohort, displayName } the member belongs to, or null. */
async function membership(memberId) {
  const { rows } = await db.query(
    `select ${COHORT}, cm.display_name as "displayName" from cohort_members cm join cohorts c on c.id = cm.cohort_id where cm.member_id = $1`, [memberId]);
  if (!rows[0]) return null;
  const { displayName, ...cohort } = rows[0];
  return { cohort, displayName };
}

/** Joins (or moves to) a cohort. Returns 'NAME_TAKEN' when someone there already uses that name. */
async function join(memberId, cohortId, displayName) {
  try {
    await db.transaction(async (client) => {
      const old = await client.query('select cohort_id from cohort_members where member_id = $1', [memberId]);
      if (old.rows[0] && old.rows[0].cohort_id !== cohortId) {
        // Moving to another cohort: missions of the old one are left.
        await client.query(
          `delete from mission_joins where member_id = $1 and mission_id in (select id from missions where cohort_id is not null)`, [memberId]);
      }
      await client.query(
        `insert into cohort_members (member_id, cohort_id, display_name) values ($1, $2, $3)
         on conflict (member_id) do update set cohort_id = excluded.cohort_id, display_name = excluded.display_name, joined_at = now()`,
        [memberId, cohortId, displayName]
      );
    });
    return null;
  } catch (err) {
    if (err.code === '23505') return 'NAME_TAKEN';
    throw err;
  }
}

/** Leaves the cohort and every mission. Safe to repeat. */
async function leave(memberId) {
  await db.transaction(async (client) => {
    await client.query('delete from mission_joins where member_id = $1', [memberId]);
    await client.query('delete from cohort_members where member_id = $1', [memberId]);
  });
}

/** For the admin: who is in a cohort, so a name that is not fit to show can be removed. */
async function cohortPeople(cohortId) {
  const { rows } = await db.query(
    `select cm.member_id as "memberId", cm.display_name as "displayName", m.name, m.email, cm.joined_at as "joinedAt"
     from cohort_members cm join members m on m.user_id = cm.member_id where cm.cohort_id = $1 order by lower(cm.display_name)`, [cohortId]);
  return rows;
}

async function removeFromCohort(cohortId, memberId) {
  const { rowCount } = await db.query('delete from cohort_members where cohort_id = $1 and member_id = $2', [cohortId, memberId]);
  if (rowCount) await db.query('delete from mission_joins where member_id = $1', [memberId]);
  return rowCount > 0;
}

// ── Missions ──────────────────────────────────────────────────────────────────────────────────

const MISSION = `ms.id, ms.cohort_id as "cohortId", ms.title, ms.description, ms.metric, ms.goal, ms.starts_on::text as "startsOn", ms.ends_on::text as "endsOn", ms.active,
  (ms.starts_on > ${GYM_TODAY}) as upcoming, (ms.ends_on < ${GYM_TODAY}) as ended, (ms.ends_on - ${GYM_TODAY}) as "daysLeft"`;

async function getMission(id) {
  const { rows } = await db.query(`select ${MISSION} from missions ms where ms.id = $1`, [id]);
  return rows[0] ?? null;
}

async function saveMission(id, m, by) {
  if (id) {
    await db.query(
      'update missions set cohort_id = $2, title = $3, description = $4, metric = $5, goal = $6, starts_on = $7, ends_on = $8, active = $9 where id = $1',
      [id, m.cohortId, m.title, m.description, m.metric, m.goal, m.startsOn, m.endsOn, m.active]);
    return getMission(id);
  }
  const { rows } = await db.query(
    `insert into missions (cohort_id, title, description, metric, goal, starts_on, ends_on, active, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
    [m.cohortId, m.title, m.description, m.metric, m.goal, m.startsOn, m.endsOn, m.active, by]);
  return getMission(rows[0].id);
}

/** Missions for the admin, with how many people joined. */
async function listAllMissions() {
  const { rows } = await db.query(
    `select ${MISSION}, c.name as "cohortName", (select count(*)::int from mission_joins j where j.mission_id = ms.id) as joined
     from missions ms left join cohorts c on c.id = ms.cohort_id order by ms.ends_on desc, ms.title`);
  return rows;
}

/** Missions this member may take part in: their cohort's and everyone's, running, coming up, or ended in the last week. */
async function missionsFor(memberId, cohortId) {
  const { rows } = await db.query(
    `select ${MISSION}, exists (select 1 from mission_joins j where j.mission_id = ms.id and j.member_id = $1) as joined
     from missions ms where ms.active and (ms.cohort_id is null or ms.cohort_id = $2) and ms.ends_on >= ${GYM_TODAY} - 7
     order by ms.ends_on, ms.title`,
    [memberId, cohortId]
  );
  return rows;
}

async function joinMission(missionId, memberId) {
  await db.query('insert into mission_joins (mission_id, member_id) values ($1, $2) on conflict do nothing', [missionId, memberId]);
}
async function leaveMission(missionId, memberId) {
  await db.query('delete from mission_joins where mission_id = $1 and member_id = $2', [missionId, memberId]);
}

/** What each joined member has done in the mission's window: [{ memberId, name, value, onBreak }]. */
async function standings(mission) {
  const p = [mission.id, mission.startsOn, mission.endsOn];
  const value = {
    steps: `coalesce((select sum(steps) from step_logs s where s.user_id = j.member_id and s.local_day between $2 and $3), 0)`,
    workout_days: `(select count(distinct local_day) from workout_logs w where w.user_id = j.member_id and w.local_day between $2 and $3)`,
    water_days: `(select count(*) from (select local_day from water_logs w where w.user_id = j.member_id and w.local_day between $2 and $3 group by local_day having sum(amount_ml) >= 1500) d)`,
    meal_log_days: `(select count(distinct local_day) from meals x where x.user_id = j.member_id and x.local_day between $2 and $3)`,
    checkin_days: `(select count(*) from daily_checkins k where k.member_id = j.member_id and k.local_day between $2 and $3)`,
  }[mission.metric];
  const { rows } = await db.query(
    `select j.member_id as "memberId", cm.display_name as name, (${value})::int as value,
            exists (select 1 from health_pauses h where h.member_id = j.member_id and h.status <> 'resumed') as "onBreak"
     from mission_joins j join cohort_members cm on cm.member_id = j.member_id where j.mission_id = $1`,
    p
  );
  return rows;
}

module.exports = {
  REGIONS, METRICS,
  listCohorts, getCohort, saveCohort, membership, join, leave, cohortPeople, removeFromCohort,
  getMission, saveMission, listAllMissions, missionsFor, joinMission, leaveMission, standings,
};
