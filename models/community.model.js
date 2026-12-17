/**
 * Communities. The admin makes each one and decides who sees it (audience rules on the member's profile), how
 * people get in (open, ask to join, invite only), how big it may get and which dietitians host it. A community
 * holds several groups, each with its own chat; everyone in the community can open all of them. Members appear
 * under ONE community name they chose, with counts of actions: never weight, health details or photos. A member
 * may be in several communities.
 */
const crypto = require('crypto');
const db = require('../services/db');
const { GYM_TODAY } = require('../services/gym-day');

const REGIONS = ['kerala', 'gulf', 'tamil_nadu', 'karnataka', 'andhra_telangana', 'general'];
const JOIN_MODES = ['open', 'request', 'invite'];
/** Who may write in a group: everyone in the community, or only the team (announcements). */
const CHAT_MODES = ['everyone', 'staff'];
const GOALS = ['lose', 'maintain', 'gain'];
const SEXES = ['female', 'male', 'other'];
const DIETS = ['vegetarian', 'non_vegetarian', 'eggetarian', 'vegan'];
const METRICS = {
  steps: { label: 'Steps', unit: 'steps' },
  workout_days: { label: 'Days trained', unit: 'days' },
  water_days: { label: 'Days with 1.5 litres of water', unit: 'days' },
  meal_log_days: { label: 'Days with a meal logged', unit: 'days' },
  checkin_days: { label: 'Days with a check-in', unit: 'days' },
};

// ── Audience rules ────────────────────────────────────────────────────────────────────────────
//
// { goals, sexes, ageMin, ageMax, states, cities, gym, diets, dietitians, plans }. A rule left out (or an
// empty list) does not narrow anything; a member must fit EVERY rule that is set. A member who has not
// answered a question does not fit a rule on it. Matching happens here, in one place, for everything:
// who sees a community, who may join, how many fit, and who can be invited.

/** What the rules look at, for some members (all members when `ids` is not given). */
async function memberFacts(ids) {
  const { rows } = await db.query(
    `select m.user_id as id, m.name, m.email, m.image, b.goal, b.sex, b.diet_type as diet, b.goes_to_gym as gym,
       lower(trim(b.state)) as state, lower(trim(b.city)) as city,
       case when b.birth_date is null then null else extract(year from age(${GYM_TODAY}, b.birth_date))::int end as age,
       (select a.dietitian_id from client_assignments a where a.member_id = m.user_id and a.accepted_at is not null limit 1) as dietitian,
       coalesce((select array_agg(ms.plan_id::text) from memberships ms where ms.member_id = m.user_id and ms.status = 'active'
                   and ms.plan_id is not null and ms.ends_on >= ${GYM_TODAY}), '{}') as plans
     from members m left join body_profiles b on b.user_id = m.user_id
     where m.role = 'member' and not m.disabled ${ids ? 'and m.user_id = any($1::text[])' : ''}`,
    ids ? [ids] : []);
  return rows;
}

const some = (list) => Array.isArray(list) && list.length > 0;

/** Does this member fit the audience? */
function fits(audience, f) {
  const a = audience ?? {};
  if (some(a.goals) && !a.goals.includes(f.goal)) return false;
  if (some(a.sexes) && !a.sexes.includes(f.sex)) return false;
  if (some(a.diets) && !a.diets.includes(f.diet)) return false;
  if (a.ageMin != null && (f.age == null || f.age < a.ageMin)) return false;
  if (a.ageMax != null && (f.age == null || f.age > a.ageMax)) return false;
  if (some(a.states) && !a.states.map((x) => x.toLowerCase().trim()).includes(f.state)) return false;
  if (some(a.cities) && !a.cities.map((x) => x.toLowerCase().trim()).includes(f.city)) return false;
  if (typeof a.gym === 'boolean' && f.gym !== a.gym) return false;
  if (some(a.dietitians) && !a.dietitians.includes(f.dietitian)) return false;
  if (some(a.plans) && !(f.plans ?? []).some((p) => a.plans.includes(p))) return false;
  return true;
}

/** Every member the audience fits. */
async function fitting(audience) {
  return (await memberFacts()).filter((f) => fits(audience, f));
}

// ── Communities ───────────────────────────────────────────────────────────────────────────────

const COHORT = `c.id, c.name, c.region, c.description, c.rules, c.image_key as "imageKey", c.active, c.join_mode as "joinMode", c.audience, c.capacity,
  c.chat_mode as "chatMode", c.created_at as "createdAt",
  (select count(*)::int from cohort_members x where x.cohort_id = c.id and x.status = 'active') as members,
  (select count(*)::int from cohort_members x where x.cohort_id = c.id and x.status = 'requested') as requests,
  (select count(*)::int from cohort_members x where x.cohort_id = c.id and x.status = 'invited') as invited,
  (select count(*)::int from community_groups x where x.cohort_id = c.id and not x.main) as "groupCount",
  coalesce((select json_agg(json_build_object('id', s.staff_id, 'name', sm.name, 'image', sm.image) order by sm.name)
            from cohort_staff s join members sm on sm.user_id = s.staff_id where s.cohort_id = c.id), '[]') as hosts`;

const full = (c) => c.capacity != null && c.members >= c.capacity;

async function listCohorts({ onlyActive = false, hostId = null } = {}) {
  const { rows } = await db.query(
    `select ${COHORT} from cohorts c
     where ($1::bool is false or c.active) and ($2::text is null or exists (select 1 from cohort_staff s where s.cohort_id = c.id and s.staff_id = $2))
     order by c.active desc, c.name`, [onlyActive, hostId]);
  return rows;
}

async function getCohort(id) {
  const { rows } = await db.query(`select ${COHORT} from cohorts c where c.id = $1`, [id]);
  return rows[0] ?? null;
}

/** Saves a community and its hosts. */
async function saveCohort(id, c, by) {
  return db.transaction(async (client) => {
    let cohortId = id;
    if (id) {
      await client.query(
        `update cohorts set name = $2, description = $3, rules = $4, active = $5, join_mode = $6, audience = $7, capacity = $8, chat_mode = $9,
           image_key = case when $10 then $11 else image_key end, updated_at = now()
         where id = $1`, [id, c.name, c.description, c.rules, c.active, c.joinMode, c.audience, c.capacity, c.chatMode, c.imageKey !== undefined, c.imageKey ?? null]);
    } else {
      const { rows } = await client.query(
        `insert into cohorts (name, description, rules, active, join_mode, audience, capacity, chat_mode, created_by, image_key)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
        [c.name, c.description, c.rules, c.active, c.joinMode, c.audience, c.capacity, c.chatMode, by, c.imageKey ?? null]);
      cohortId = rows[0].id;
      // The community's own chat, so opening it works straight away.
      await client.query(
        `insert into community_groups (cohort_id, name, chat_mode, position, main, created_by) values ($1, left($2, 40), 'everyone', -1, true, $3)`,
        [cohortId, c.name, by]);
    }
    if (c.hosts) {
      await client.query('delete from cohort_staff where cohort_id = $1 and not (staff_id = any($2::text[]))', [cohortId, c.hosts]);
      await client.query(
        `insert into cohort_staff (cohort_id, staff_id) select $1, unnest($2::text[]) on conflict do nothing`, [cohortId, c.hosts]);
    }
    return cohortId;
  }).then(getCohort);
}

/** Deletes a community with its chat and missions. Its members simply stop being in it. */
async function deleteCohort(id) {
  const { rowCount } = await db.query('delete from cohorts where id = $1', [id]);
  return rowCount > 0;
}

/** Is this picture already some community's? */
async function usesImage(key) {
  const { rows } = await db.query('select 1 from cohorts where image_key = $1', [key]);
  return !!rows[0];
}

/** Is this staff member a host of the community? (The admin is checked by the caller.) */
async function isHost(cohortId, staffId) {
  const { rows } = await db.query('select 1 from cohort_staff where cohort_id = $1 and staff_id = $2', [cohortId, staffId]);
  return !!rows[0];
}

// ── The member's side ─────────────────────────────────────────────────────────────────────────

async function profileOf(memberId) {
  const { rows } = await db.query('select display_name as "displayName" from community_profiles where member_id = $1', [memberId]);
  return rows[0] ?? null;
}

/** Sets the member's community name. Returns 'NAME_TAKEN' when someone else uses it. */
async function setProfile(memberId, displayName) {
  try {
    await db.query(
      `insert into community_profiles (member_id, display_name) values ($1, $2)
       on conflict (member_id) do update set display_name = excluded.display_name, updated_at = now()`, [memberId, displayName]);
    return null;
  } catch (err) {
    if (err.code === '23505') return 'NAME_TAKEN';
    throw err;
  }
}

/** Every community row of this member (active, requested or invited), with the community. */
async function membershipsOf(memberId) {
  const { rows } = await db.query(
    `select ${COHORT}, cm.status, cm.muted_until as "mutedUntil", cm.joined_at as "joinedAt", cm.created_at as "since",
       (select name from members w where w.user_id = cm.invited_by) as "invitedBy",
       (select count(*)::int from cohort_messages g where g.cohort_id = c.id and g.sender_id <> $1
          and g.created_at > coalesce((select r.last_read_at from community_group_reads r where r.group_id = g.group_id and r.member_id = $1),
                                      cm.joined_at, cm.created_at)) as unread
     from cohort_members cm join cohorts c on c.id = cm.cohort_id
     where cm.member_id = $1 and c.active order by c.name`, [memberId]);
  return rows;
}

/** The member's row in one community, or null. */
async function membershipIn(cohortId, memberId) {
  const { rows } = await db.query(
    `select status, muted_until as "mutedUntil", joined_at as "joinedAt" from cohort_members where cohort_id = $1 and member_id = $2`, [cohortId, memberId]);
  return rows[0] ?? null;
}

/** Ids of the communities the member is an active member of. */
async function activeCohortIds(memberId) {
  const { rows } = await db.query(
    `select cm.cohort_id as id from cohort_members cm join cohorts c on c.id = cm.cohort_id where cm.member_id = $1 and cm.status = 'active' and c.active`, [memberId]);
  return rows.map((r) => r.id);
}

/** Puts the member in with a status ('active', 'requested' or 'invited'). An active member stays active. */
async function setStatus(cohortId, memberId, status, invitedBy = null) {
  await db.query(
    `insert into cohort_members (cohort_id, member_id, status, invited_by, joined_at) values ($1, $2, $3, $4, case when $3 = 'active' then now() end)
     on conflict (cohort_id, member_id) do update set
       status = case when cohort_members.status = 'active' then 'active' else excluded.status end,
       invited_by = coalesce(excluded.invited_by, cohort_members.invited_by),
       joined_at = case when cohort_members.status = 'active' then cohort_members.joined_at else excluded.joined_at end`,
    [cohortId, memberId, status, invitedBy]);
}

/** Takes the member out of one community (any status) and its missions. Returns whether they were in it. */
async function removeMember(cohortId, memberId) {
  return db.transaction(async (client) => {
    const { rowCount } = await client.query('delete from cohort_members where cohort_id = $1 and member_id = $2', [cohortId, memberId]);
    await client.query('delete from community_group_reads where member_id = $1 and group_id in (select id from community_groups where cohort_id = $2)', [memberId, cohortId]);
    await client.query('delete from mission_joins where member_id = $1 and mission_id in (select id from missions where cohort_id = $2)', [memberId, cohortId]);
    return rowCount > 0;
  });
}

/** Out of every community and mission (the community consent was taken back). Returns the communities left. */
async function leaveAll(memberId) {
  return db.transaction(async (client) => {
    const { rows } = await client.query('delete from cohort_members where member_id = $1 returning cohort_id', [memberId]);
    await client.query('delete from community_group_reads where member_id = $1', [memberId]);
    await client.query('delete from mission_joins where member_id = $1', [memberId]);
    return rows.map((r) => r.cohort_id);
  });
}

/** The member has read the group up to now. */
async function markGroupRead(groupId, memberId) {
  await db.query(
    `insert into community_group_reads (group_id, member_id, last_read_at) values ($1, $2, now())
     on conflict (group_id, member_id) do update set last_read_at = now()`, [groupId, memberId]);
}

async function mute(cohortId, memberId, until) {
  const { rowCount } = await db.query(`update cohort_members set muted_until = $3 where cohort_id = $1 and member_id = $2 and status = 'active'`, [cohortId, memberId, until]);
  return rowCount > 0;
}

// ── The staff's side ──────────────────────────────────────────────────────────────────────────

/** Everyone with a row in the community, by status, with their real name (staff only) and community name. */
async function people(cohortId) {
  const { rows } = await db.query(
    `select cm.member_id as "memberId", cm.status, cm.muted_until as "mutedUntil", cm.created_at as "since", cm.joined_at as "joinedAt",
       m.name, m.email, m.image, cp.display_name as "displayName", (select name from members w where w.user_id = cm.invited_by) as "invitedBy"
     from cohort_members cm join members m on m.user_id = cm.member_id left join community_profiles cp on cp.member_id = cm.member_id
     where cm.cohort_id = $1 order by cm.status, lower(coalesce(cp.display_name, m.name))`, [cohortId]);
  return rows;
}

/** The ids of everyone in the community with this status. */
async function memberIdsWith(cohortId, status) {
  const { rows } = await db.query('select member_id from cohort_members where cohort_id = $1 and status = $2', [cohortId, status]);
  return rows.map((r) => r.member_id);
}

/** For a staff list of communities: the last message of each. */
async function lastMessages(cohortIds, viewerId) {
  if (!cohortIds.length) return new Map();
  const { rows } = await db.query(
    `select distinct on (g.cohort_id) g.cohort_id as "cohortId", ${GROUP_COLUMNS}, case when cg.main then null else cg.name end as "groupName" from ${GROUP_FROM}
       join community_groups cg on cg.id = g.group_id
     where g.cohort_id = any($1::uuid[]) ${NOT_HIDDEN('$2')} order by g.cohort_id, g.created_at desc`, [cohortIds, viewerId]);
  return new Map(rows.map((r) => [r.cohortId, { ...groupShape(r, viewerId), group: r.groupName }]));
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

/**
 * Missions this member may take part in, running, coming up, or ended in the last week: those of the given
 * communities, and (with `everyone`) those open to every community member.
 */
async function missionsFor(memberId, cohortIds, { everyone = true } = {}) {
  const { rows } = await db.query(
    `select ${MISSION}, c.name as "cohortName", exists (select 1 from mission_joins j where j.mission_id = ms.id and j.member_id = $1) as joined
     from missions ms left join cohorts c on c.id = ms.cohort_id
     where ms.active and (($3 and ms.cohort_id is null) or ms.cohort_id = any($2::uuid[])) and ms.ends_on >= ${GYM_TODAY} - 7
     order by ms.ends_on, ms.title`,
    [memberId, cohortIds, everyone]
  );
  return rows;
}

/** Missions of one community (for its hosts and the admin), with how many joined. */
async function missionsOfCohort(cohortId) {
  const { rows } = await db.query(
    `select ${MISSION}, (select count(*)::int from mission_joins j where j.mission_id = ms.id) as joined
     from missions ms where ms.cohort_id = $1 order by ms.ends_on desc, ms.title`, [cohortId]);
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
    `select j.member_id as "memberId", cp.display_name as name, (${value})::int as value,
            exists (select 1 from health_pauses h where h.member_id = j.member_id and h.status <> 'resumed') as "onBreak"
     from mission_joins j join community_profiles cp on cp.member_id = j.member_id where j.mission_id = $1`,
    p
  );
  return rows;
}

// ── Groups inside a community ─────────────────────────────────────────────────────────────────

/** `main` is the community's own chat: it carries the community's name and is never listed as a group. */
const GROUP = `cg.id, cg.cohort_id as "cohortId", cg.main,
  case when cg.main then (select k.name from cohorts k where k.id = cg.cohort_id) else cg.name end as name, cg.description, cg.chat_mode as "chatMode", cg.position, cg.created_at as "createdAt"`;

async function getGroup(id) {
  const { rows } = await db.query(`select ${GROUP} from community_groups cg where cg.id = $1`, [id]);
  return rows[0] ?? null;
}

/** The ids of the groups of one or more communities (for closing their open chats). */
async function groupIdsOf(cohortIds) {
  const ids = [cohortIds].flat().filter(Boolean);
  if (!ids.length) return [];
  const { rows } = await db.query('select id from community_groups where cohort_id = any($1::uuid[])', [ids]);
  return rows.map((r) => r.id);
}

/**
 * A community's groups in order, each with its last message. With `member`, also how many messages the viewer
 * has not read (counted from when they joined, for a group they never opened).
 */
async function groupsOf(cohortId, viewerId, { member = false } = {}) {
  const { rows } = await db.query(
    `select ${GROUP},
       case when $3 then (select count(*)::int from cohort_messages g where g.group_id = cg.id and g.sender_id <> $2
         and g.created_at > coalesce((select r.last_read_at from community_group_reads r where r.group_id = cg.id and r.member_id = $2),
                                     (select coalesce(cm.joined_at, cm.created_at) from cohort_members cm where cm.cohort_id = cg.cohort_id and cm.member_id = $2)))
       else 0 end as unread
     from community_groups cg where cg.cohort_id = $1 order by cg.position, cg.created_at`, [cohortId, viewerId, member]);
  if (!rows.length) return [];
  const { rows: lasts } = await db.query(
    `select distinct on (g.group_id) g.group_id as "groupId", ${GROUP_COLUMNS} from ${GROUP_FROM}
     where g.group_id = any($1::uuid[]) order by g.group_id, g.created_at desc`, [rows.map((r) => r.id)]);
  const byGroup = new Map(lasts.map((r) => [r.groupId, groupShape(r, viewerId)]));
  return rows.map((r) => ({ ...r, last: byGroup.get(r.id) ?? null }));
}

/** Adds (no id) or changes a group. A new one goes to the end of the list. */
async function saveGroup(id, cohortId, g, by) {
  if (id) {
    await db.query('update community_groups set name = $2, description = $3, chat_mode = $4, updated_at = now() where id = $1', [id, g.name, g.description, g.chatMode]);
    return getGroup(id);
  }
  const { rows } = await db.query(
    `insert into community_groups (cohort_id, name, description, chat_mode, position, created_by)
     values ($1, $2, $3, $4, (select coalesce(max(position), -1) + 1 from community_groups where cohort_id = $1), $5) returning id`,
    [cohortId, g.name, g.description, g.chatMode, by]);
  return getGroup(rows[0].id);
}

/** Moves a group one place up (-1) or down (+1) in its community's list. */
async function moveGroup(id, step) {
  return db.transaction(async (client) => {
    const { rows } = await client.query('select id, cohort_id from community_groups where id = $1', [id]);
    if (!rows[0]) return;
    const { rows: list } = await client.query('select id from community_groups where cohort_id = $1 and not main order by position, created_at', [rows[0].cohort_id]);
    const ids = list.map((r) => r.id);
    const at = ids.indexOf(id);
    const to = at + step;
    if (to < 0 || to >= ids.length) return;
    [ids[at], ids[to]] = [ids[to], ids[at]];
    for (let i = 0; i < ids.length; i += 1) await client.query('update community_groups set position = $2 where id = $1', [ids[i], i]);
  });
}

/** Removes a group with its chat. */
async function deleteGroup(id) {
  const { rowCount } = await db.query('delete from community_groups where id = $1', [id]);
  return rowCount > 0;
}

// ── A group's chat ────────────────────────────────────────────────────────────────────────────

/**
 * `name`: a member's community name now (null once they left the community: the app says "Former member"),
 * or a staff sender's own name. `from` says member, dietitian or admin. Sender ids are never sent out: `mine`
 * is all the app needs.
 */
const GROUP_COLUMNS = `g.id, g.body, g.created_at as "createdAt", g.client_id as "clientId", g.sender_id as "senderId", g.sender_role as "from",
  case when g.sender_role = 'member' then (case when cm.member_id is not null then cp.display_name end) else g.staff_name end as name`;
const GROUP_FROM = `cohort_messages g
  left join cohort_members cm on g.sender_role = 'member' and cm.member_id = g.sender_id and cm.cohort_id = g.cohort_id and cm.status = 'active'
  left join community_profiles cp on cp.member_id = cm.member_id`;
/**
 * A member's id is never sent to other members. `senderKey` is a short one-way code of it, so a phone that blocked
 * someone can hide their new messages as they arrive. Staff have none: staff cannot be blocked.
 */
const senderKeyOf = (senderId) => crypto.createHash('sha256').update(`l5-sender:${senderId}`).digest('hex').slice(0, 16);
const groupShape = (row, viewerId) => ({
  id: row.id, body: row.body, createdAt: row.createdAt, readAt: null, clientId: row.clientId,
  name: row.name ?? null, from: row.from, mine: row.senderId === viewerId,
  senderKey: row.from === 'member' && row.senderId !== viewerId ? senderKeyOf(row.senderId) : null,
});
/** What a viewer does not see: messages of members they blocked, and messages they reported. `v` is the viewer's parameter, e.g. $3. */
const NOT_HIDDEN = (v) => `and not exists (select 1 from member_blocks b where b.blocker_id = ${v} and b.blocked_id = g.sender_id)
       and not exists (select 1 from message_reports r where r.reporter_id = ${v} and r.message_id = g.id)`;

/** A page of a group's chat, oldest first; the same windows as the dietitian chat (after / before / newest). */
async function groupMessages(groupId, viewerId, { after, before, limit = 40 } = {}) {
  if (after) {
    const { rows } = await db.query(
      `select ${GROUP_COLUMNS} from ${GROUP_FROM}
       where g.group_id = $1 and date_trunc('milliseconds', g.created_at) >= $2 ${NOT_HIDDEN('$3')} order by g.created_at limit 200`, [groupId, after, viewerId]);
    return { messages: rows.map((r) => groupShape(r, viewerId)) };
  }
  const { rows } = await db.query(
    `select ${GROUP_COLUMNS} from ${GROUP_FROM}
     where g.group_id = $1 and ($2::timestamptz is null or date_trunc('milliseconds', g.created_at) <= $2) ${NOT_HIDDEN('$4')}
     order by g.created_at desc limit $3`, [groupId, before ?? null, limit + 1, viewerId]);
  return { messages: rows.slice(0, limit).reverse().map((r) => groupShape(r, viewerId)), hasMore: rows.length > limit };
}

/**
 * Saves a message in `group` from `sender` { id, role, name } (name is kept only for staff). `fresh` is false
 * for a retry of one already stored; null is returned when the id was used in another group.
 */
async function addGroupMessage(group, sender, body, clientId) {
  const memberId = sender.role === 'admin' ? null : sender.id;
  const staffName = sender.role === 'member' ? null : String(sender.name || '').slice(0, 80) || null;
  const { rows } = await db.query(
    `with saved as (
       insert into cohort_messages (cohort_id, group_id, sender_id, sender_role, member_id, staff_name, body, client_id) values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (sender_id, client_id) where client_id is not null do update set client_id = excluded.client_id
       returning *, (xmax = 0) as fresh)
     select g.id, g.body, g.created_at as "createdAt", g.client_id as "clientId", g.sender_id as "senderId", g.sender_role as "from",
       g.group_id as "groupId", g.fresh,
       case when g.sender_role = 'member' then cp.display_name else g.staff_name end as name
     from saved g left join community_profiles cp on g.sender_role = 'member' and cp.member_id = g.sender_id`,
    [group.cohortId, group.id, sender.id, sender.role, memberId, staffName, body, clientId ?? null]);
  const row = rows[0];
  if (row.groupId !== group.id) return null;
  return { message: groupShape(row, sender.id), fresh: row.fresh };
}

async function groupSentLastMinute(senderId) {
  const { rows } = await db.query(
    `select count(*)::int as n from cohort_messages where sender_id = $1 and created_at > now() - interval '1 minute'`, [senderId]);
  return rows[0].n;
}

/** Which group (and community) a message is in, or null. */
async function messageGroup(id) {
  const { rows } = await db.query('select group_id as "groupId", cohort_id as "cohortId" from cohort_messages where id = $1', [id]);
  return rows[0] ?? null;
}

/** Removes one message (staff, or the member who wrote it). Returns the group it was in, or null. */
async function deleteGroupMessage(id, { senderId } = {}) {
  const { rows } = await db.query(
    `delete from cohort_messages where id = $1 and ($2::text is null or sender_id = $2) returning group_id as "groupId"`, [id, senderId ?? null]);
  return rows[0]?.groupId ?? null;
}

// ── Report and block ──────────────────────────────────────────────────────────────────────────

const REPORT_REASONS = ['abuse', 'spam', 'sexual', 'unsafe', 'other'];

/** A message a member can see in a community they are in, with who wrote it; null when there is none. */
async function reportable(messageId, memberId) {
  const { rows } = await db.query(
    `select g.id, g.body, g.cohort_id as "cohortId", g.group_id as "groupId", g.sender_id as "senderId", g.sender_role as "from",
       case when g.sender_role = 'member' then cp.display_name else g.staff_name end as name
     from cohort_messages g
       join cohort_members me on me.cohort_id = g.cohort_id and me.member_id = $2 and me.status = 'active'
       left join community_profiles cp on g.sender_role = 'member' and cp.member_id = g.sender_id
     where g.id = $1`, [messageId, memberId]);
  return rows[0] ?? null;
}

/** Saves a report (once per member and message). Returns the report, or null when there was no such message. */
async function reportMessage(messageId, reporterId, reason) {
  const m = await reportable(messageId, reporterId);
  if (!m || m.senderId === reporterId) return null;
  const { rows } = await db.query(
    `insert into message_reports (reporter_id, message_id, cohort_id, group_id, sender_id, sender_role, sender_name, body, reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (reporter_id, message_id) where message_id is not null do update set reason = excluded.reason
     returning id, cohort_id as "cohortId", sender_name as "senderName", body`,
    [reporterId, m.id, m.cohortId, m.groupId, m.senderId, m.from, m.name ?? null, m.body, reason]);
  return rows[0];
}

/** Blocks whoever wrote the message. Only members can be blocked; null when it cannot be done. */
async function blockSenderOf(messageId, blockerId) {
  const m = await reportable(messageId, blockerId);
  if (!m || m.from !== 'member' || m.senderId === blockerId) return null;
  await db.query('insert into member_blocks (blocker_id, blocked_id) values ($1, $2) on conflict do nothing', [blockerId, m.senderId]);
  return { key: senderKeyOf(m.senderId), name: m.name ?? null };
}

/** Everyone this member blocked, as the app lists them (never an id of the other person). */
async function blocksOf(memberId) {
  const { rows } = await db.query(
    `select b.id, b.blocked_id as "blockedId", b.created_at as "createdAt",
       (select cp.display_name from community_profiles cp where cp.member_id = b.blocked_id) as name
     from member_blocks b where b.blocker_id = $1 order by b.created_at desc`, [memberId]);
  return rows.map((r) => ({ id: r.id, name: r.name ?? null, key: senderKeyOf(r.blockedId), createdAt: r.createdAt }));
}

async function unblock(id, blockerId) {
  const { rowCount } = await db.query('delete from member_blocks where id = $1 and blocker_id = $2', [id, blockerId]);
  return rowCount > 0;
}

/** The senderKeys a member has blocked: the phone hides messages that arrive live from them. */
async function blockedKeys(memberId) {
  const { rows } = await db.query('select blocked_id as "blockedId" from member_blocks where blocker_id = $1', [memberId]);
  return rows.map((r) => senderKeyOf(r.blockedId));
}

/** Reports for the team: the admin sees all, a dietitian those of communities they host. */
async function listReports({ hostId = null, status = 'open' } = {}) {
  const { rows } = await db.query(
    `select r.id, r.message_id as "messageId", r.cohort_id as "cohortId", c.name as "communityName", r.group_id as "groupId",
       r.sender_id as "senderId", r.sender_role as "senderRole", r.sender_name as "senderName", r.body, r.reason, r.status,
       r.created_at as "createdAt", r.handled_at as "handledAt",
       (select cp.display_name from community_profiles cp where cp.member_id = r.reporter_id) as "reporterName"
     from message_reports r join cohorts c on c.id = r.cohort_id
     where ($1::text is null or r.status = $1)
       and ($2::text is null or exists (select 1 from cohort_staff h where h.cohort_id = r.cohort_id and h.staff_id = $2))
     order by r.created_at desc limit 200`, [status === 'all' ? null : status, hostId]);
  return rows;
}

async function getReport(id) {
  const { rows } = await db.query(
    `select id, message_id as "messageId", cohort_id as "cohortId", group_id as "groupId", sender_id as "senderId", sender_role as "senderRole", status
     from message_reports where id = $1`, [id]);
  return rows[0] ?? null;
}

async function closeReport(id, status, by) {
  await db.query(`update message_reports set status = $2, handled_by = $3, handled_at = now() where id = $1 and status = 'open'`, [id, status, by]);
}

async function openReportCount({ hostId = null } = {}) {
  const { rows } = await db.query(
    `select count(*)::int as n from message_reports r where r.status = 'open'
       and ($1::text is null or exists (select 1 from cohort_staff h where h.cohort_id = r.cohort_id and h.staff_id = $1))`, [hostId]);
  return rows[0].n;
}

module.exports = {
  senderKeyOf, REPORT_REASONS, reportMessage, blockSenderOf, blocksOf, unblock, blockedKeys, listReports, getReport, closeReport, openReportCount,
  REGIONS, METRICS, JOIN_MODES, CHAT_MODES, GOALS, SEXES, DIETS,
  memberFacts, fits, fitting, full,
  listCohorts, getCohort, saveCohort, deleteCohort, isHost, usesImage,
  profileOf, setProfile, membershipsOf, membershipIn, activeCohortIds, setStatus, removeMember, leaveAll, markGroupRead, mute,
  people, memberIdsWith, lastMessages,
  getMission, saveMission, listAllMissions, missionsFor, missionsOfCohort, joinMission, leaveMission, standings,
  getGroup, groupIdsOf, groupsOf, saveGroup, moveGroup, deleteGroup,
  groupMessages, addGroupMessage, groupSentLastMinute, deleteGroupMessage, messageGroup,
};
