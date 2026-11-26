/** The record of who looked at, or changed, a member's data. */
const db = require('../services/db');

async function add({ actorId, actorRole, memberId, action }) {
  await db.query('insert into access_log (actor_id, actor_role, member_id, action) values ($1, $2, $3, $4)', [actorId, actorRole, memberId ?? null, action]);
}

/** Newest first. Filter by member or by staff member; page back with `before` (an id). */
async function list({ memberId, actorId, before, limit = 50 }) {
  const params = [];
  const where = [];
  if (memberId) { params.push(memberId); where.push(`l.member_id = $${params.length}`); }
  if (actorId) { params.push(actorId); where.push(`l.actor_id = $${params.length}`); }
  if (before) { params.push(before); where.push(`l.id < $${params.length}`); }
  params.push(limit);
  const { rows } = await db.query(
    `select l.id::text as id, l.at, l.actor_id as "actorId", l.actor_role as "actorRole", coalesce(a.name, case when l.actor_role = 'admin' then 'Admin' end, '') as "actorName",
            l.member_id as "memberId", coalesce(m.name, '') as "memberName", l.action
     from access_log l left join members a on a.user_id = l.actor_id left join members m on m.user_id = l.member_id
     ${where.length ? `where ${where.join(' and ')}` : ''}
     order by l.id desc limit $${params.length}`,
    params
  );
  return rows;
}

module.exports = { add, list };
