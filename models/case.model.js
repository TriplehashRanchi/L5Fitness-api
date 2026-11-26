/** Intervention cases: what the rules engine opens, and what staff do about each one. */
const db = require('../services/db');

const OPEN_STATUSES = ['open', 'assigned', 'contacted', 'waiting', 'escalated'];

const COLUMNS = `c.id, c.member_id as "memberId", c.trigger, c.severity, c.status, c.owner_id as "ownerId", c.detail,
  c.due_at as "dueAt", c.first_contact_at as "firstContactAt", c.follow_up_on::text as "followUpOn",
  c.opened_at as "openedAt", c.resolved_at as "resolvedAt", c.outcome,
  m.name as "memberName", m.email as "memberEmail", m.image as "memberImage", o.name as "ownerName"`;
const FROM = `from cases c join members m on m.user_id = c.member_id left join members o on o.user_id = c.owner_id`;

/**
 * Opens a case unless the member already has one open for this reason. Returns the new case's id, or null
 * when it was already there (that is how repeated runs of the rules never make duplicates).
 */
async function open({ memberId, trigger, severity, ownerId, detail, dueAt }) {
  return db.transaction(async (client) => {
    const { rows } = await client.query(
      `insert into cases (member_id, trigger, severity, status, owner_id, detail, due_at)
       values ($1, $2, $3, $4, $5, $6, $7) on conflict (member_id, trigger) where status <> 'resolved' do nothing returning id`,
      [memberId, trigger, severity, ownerId ? 'assigned' : 'open', ownerId ?? null, detail ?? null, dueAt]
    );
    if (!rows[0]) return null;
    await client.query(`insert into case_events (case_id, kind, body) values ($1, 'opened', $2)`, [rows[0].id, detail ?? null]);
    return rows[0].id;
  });
}

/** Every case that has not ended. `memberIds` limits it to those members. */
async function openCases(memberIds) {
  const { rows } = await db.query(
    `select id, member_id as "memberId", trigger, status, owner_id as "ownerId", due_at as "dueAt", opened_at as "openedAt", first_contact_at as "firstContactAt"
     from cases where status <> 'resolved' ${memberIds ? 'and member_id = any($1::text[])' : ''}`,
    memberIds ? [memberIds] : []
  );
  return rows;
}

/** The rules engine closes a case because the reason is gone (the member is active again, the plan restarted…). */
async function autoResolve(id, text) {
  return db.transaction(async (client) => {
    const { rowCount } = await client.query(
      `update cases set status = 'resolved', resolved_at = now(), outcome = 'condition_cleared' where id = $1 and status <> 'resolved'`, [id]);
    if (rowCount) await client.query(`insert into case_events (case_id, kind, body, outcome) values ($1, 'auto_resolved', $2, 'condition_cleared')`, [id, text]);
    return rowCount > 0;
  });
}

/** Cases that nobody got to in time: moved to "escalated" so the admin sees them. Returns how many. */
async function escalateOverdue(graceHours = 24) {
  return db.transaction(async (client) => {
    const { rows } = await client.query(
      `update cases set status = 'escalated'
       where status in ('open', 'assigned') and first_contact_at is null and severity <> 'urgent'
         and due_at + make_interval(hours => $1) < now() returning id`,
      [graceHours]
    );
    for (const r of rows) await client.query(`insert into case_events (case_id, kind, body) values ($1, 'escalated', 'Nobody got in touch in time, so the admin has been asked to step in.')`, [r.id]);
    return rows.length;
  });
}

/** Keeps an open case with the member's current dietitian (the admin may have moved them). */
async function syncOwner(caseId, ownerId) {
  await db.query(
    `update cases set owner_id = $2::text, status = case when status = 'open' and $2::text is not null then 'assigned' else status end where id = $1 and status <> 'resolved'`,
    [caseId, ownerId]
  );
}

/**
 * The work queue. `ownerId` limits it to one dietitian's clients; `state` is 'active' (not resolved), 'resolved' or 'all'.
 * Most urgent first, then oldest first.
 */
async function list({ ownerId, memberId, state = 'active', limit = 200 }) {
  const where = [];
  const params = [];
  if (ownerId) { params.push(ownerId); where.push(`c.owner_id = $${params.length}`); }
  if (memberId) { params.push(memberId); where.push(`c.member_id = $${params.length}`); }
  if (state === 'active') where.push(`c.status <> 'resolved'`);
  if (state === 'resolved') where.push(`c.status = 'resolved'`);
  params.push(limit);
  const { rows } = await db.query(
    `select ${COLUMNS} ${FROM} ${where.length ? `where ${where.join(' and ')}` : ''}
     order by (c.status = 'resolved'), case c.severity when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end, c.opened_at
     limit $${params.length}`,
    params
  );
  return rows;
}

async function get(id) {
  const { rows } = await db.query(`select ${COLUMNS} ${FROM} where c.id = $1`, [id]);
  return rows[0] ?? null;
}

async function events(caseId) {
  const { rows } = await db.query(
    `select e.id::text as id, e.at, e.actor_id as "actorId", coalesce(a.name, case when e.actor_id = 'local-admin' then 'Admin' end) as "actorName",
            e.kind, e.channel, e.body, e.follow_up_on::text as "followUpOn", e.outcome
     from case_events e left join members a on a.user_id = e.actor_id where e.case_id = $1 order by e.id`,
    [caseId]
  );
  return rows;
}

/** Records a person's action on a case and moves it to the matching status. `change` is { status?, ownerId? }. */
async function record(caseId, actorId, { kind, channel, body, followUpOn, outcome }, change) {
  return db.transaction(async (client) => {
    const sets = [];
    const params = [caseId];
    const add = (sql, value) => { params.push(value); sets.push(sql.replace('?', `$${params.length}`)); };
    if (change.status) add('status = ?', change.status);
    if (change.ownerId !== undefined) add('owner_id = ?', change.ownerId);
    if (followUpOn !== undefined) add('follow_up_on = ?', followUpOn);
    if (change.status === 'resolved') { sets.push('resolved_at = now()'); add('outcome = ?', outcome); }
    if (kind === 'contacted') sets.push('first_contact_at = coalesce(first_contact_at, now())');
    if (sets.length) await client.query(`update cases set ${sets.join(', ')} where id = $1`, params);
    await client.query(
      `insert into case_events (case_id, actor_id, kind, channel, body, follow_up_on, outcome) values ($1, $2, $3, $4, $5, $6, $7)`,
      [caseId, actorId, kind, channel ?? null, body ?? null, followUpOn ?? null, outcome ?? null]
    );
  });
}

/**
 * The measures on the console: open cases, overdue ones, escalated ones, and the share of cases from the
 * last 30 days (not urgent) that someone got in touch about within the one business day they are given.
 */
async function stats({ ownerId } = {}) {
  const own = ownerId ? 'and owner_id = $1' : '';
  const { rows } = await db.query(
    `select count(*) filter (where status <> 'resolved')::int as open,
            count(*) filter (where status <> 'resolved' and first_contact_at is null and due_at < now())::int as overdue,
            count(*) filter (where status = 'escalated')::int as escalated,
            count(*) filter (where opened_at > now() - interval '30 days' and severity <> 'urgent' and (first_contact_at is not null or due_at < now()))::int as measured,
            count(*) filter (where opened_at > now() - interval '30 days' and severity <> 'urgent' and first_contact_at is not null and first_contact_at <= due_at)::int as in_time
     from cases where true ${own}`,
    ownerId ? [ownerId] : []
  );
  const r = rows[0];
  return { open: r.open, overdue: r.overdue, escalated: r.escalated, slaPercent: r.measured ? Math.round((r.in_time / r.measured) * 100) : null, slaCases: r.measured };
}

module.exports = { OPEN_STATUSES, open, openCases, autoResolve, escalateOverdue, syncOwner, list, get, events, record, stats };
