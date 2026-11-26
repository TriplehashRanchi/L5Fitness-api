/** Plans and memberships. No payments: the admin records who is on which plan, and until when. */
const db = require('../services/db');
const { GYM_TODAY } = require('../services/gym-day');

// ── Plans ─────────────────────────────────────────────────────────────────────────────────────

const PLAN_COLUMNS = `id, name, description, duration_days as "durationDays", price_inr as "priceInr", inclusions,
  refund_terms as "refundTerms", pause_terms as "pauseTerms", active, sort_order as "sortOrder"`;

async function listPlans({ onlyActive = false } = {}) {
  const { rows } = await db.query(`select ${PLAN_COLUMNS} from plans ${onlyActive ? 'where active' : ''} order by active desc, sort_order, name`);
  return rows;
}

async function getPlan(id) {
  const { rows } = await db.query(`select ${PLAN_COLUMNS} from plans where id = $1`, [id]);
  return rows[0] ?? null;
}

async function savePlan(id, p) {
  const values = [p.name, p.description, p.durationDays, p.priceInr, p.inclusions, p.refundTerms, p.pauseTerms, p.active, p.sortOrder];
  if (id) {
    await db.query(
      `update plans set name = $2, description = $3, duration_days = $4, price_inr = $5, inclusions = $6,
         refund_terms = $7, pause_terms = $8, active = $9, sort_order = $10 where id = $1`,
      [id, ...values]
    );
    return getPlan(id);
  }
  const { rows } = await db.query(
    `insert into plans (name, description, duration_days, price_inr, inclusions, refund_terms, pause_terms, active, sort_order)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`, values);
  return getPlan(rows[0].id);
}

// ── Memberships ───────────────────────────────────────────────────────────────────────────────

const COLUMNS = `ms.id, ms.member_id as "memberId", ms.plan_id as "planId", ms.plan_name as "planName", ms.duration_days as "durationDays",
  ms.starts_on::text as "startsOn", ms.ends_on::text as "endsOn", ms.status, ms.paused_days as "pausedDays", ms.note,
  ms.cancel_requested_at as "cancelRequestedAt", ms.cancel_reason as "cancelReason", ms.cancelled_at as "cancelledAt",
  (ms.ends_on - ${GYM_TODAY}) as "daysLeft", (ms.starts_on > ${GYM_TODAY}) as upcoming`;

/** What the member's membership looks like today: the one running now, and the one that follows, if any. */
async function forMember(memberId) {
  const { rows } = await db.query(
    `select ${COLUMNS} from memberships ms where ms.member_id = $1 order by ms.starts_on desc limit 20`, [memberId]);
  const live = rows.filter((r) => r.status === 'active' && r.daysLeft >= 0).sort((a, b) => a.startsOn.localeCompare(b.startsOn));
  const current = live.find((r) => !r.upcoming) ?? null;
  const next = live.find((r) => r.upcoming) ?? null;
  const last = rows.find((r) => r.status === 'active' && r.daysLeft < 0) ?? null;
  return { current, next, ended: current || next ? null : last, history: rows };
}

/**
 * Records a membership. It starts on `startsOn`, or when the current one ends (a renewal), or today.
 * Returns the new membership, or { error } when the dates would overlap one the member already has.
 */
async function assign({ memberId, plan, startsOn, note, by }) {
  return db.transaction(async (client) => {
    const { rows: last } = await client.query(
      `select max(ends_on)::text as ends from memberships where member_id = $1 and status = 'active'`, [memberId]);
    const { rows: today } = await client.query(`select ${GYM_TODAY}::text as d`);
    const lastEnds = last[0].ends;
    let start = startsOn;
    if (!start) {
      start = lastEnds && lastEnds >= today[0].d ? (await client.query('select ($1::date + 1)::text as d', [lastEnds])).rows[0].d : today[0].d;
    }
    if (lastEnds && start <= lastEnds) return { error: 'OVERLAP', lastEnds };
    const { rows } = await client.query(
      `insert into memberships (member_id, plan_id, plan_name, duration_days, starts_on, ends_on, note, assigned_by)
       values ($1, $2, $3, $4::int, $5::date, $5::date + $4::int - 1, $6, $7) returning id`,
      [memberId, plan.id, plan.name, plan.durationDays, start, note ?? null, by]
    );
    const { rows: made } = await client.query(`select ${COLUMNS} from memberships ms where ms.id = $1`, [rows[0].id]);
    return made[0];
  });
}

async function get(id) {
  const { rows } = await db.query(`select ${COLUMNS} from memberships ms where ms.id = $1`, [id]);
  return rows[0] ?? null;
}

/** The member says they want to stop. Nothing ends until the admin confirms; it only asks. */
async function requestCancel(memberId, reason) {
  const { rowCount } = await db.query(
    `update memberships set cancel_requested_at = coalesce(cancel_requested_at, now()), cancel_reason = coalesce(cancel_reason, $2)
     where member_id = $1 and status = 'active' and ends_on >= ${GYM_TODAY}`,
    [memberId, reason]
  );
  return rowCount > 0;
}

/** Ends the member's membership (and any renewal queued after it) from today. */
async function cancel(memberId, by, reason) {
  const { rowCount } = await db.query(
    `update memberships set status = 'cancelled', cancelled_at = now(), cancelled_by = $2,
       cancel_reason = coalesce($3, cancel_reason)
     where member_id = $1 and status = 'active' and ends_on >= ${GYM_TODAY}`,
    [memberId, by, reason ?? null]
  );
  return rowCount;
}

/**
 * A pause for illness, injury or a doctor's advice does not use up the membership: its days are added
 * to the end (and a renewal queued after it moves back by the same days). Returns the days added.
 */
async function extendForPause(memberId, days) {
  if (!(days > 0)) return 0;
  const { rowCount } = await db.query(
    `update memberships set ends_on = ends_on + $2::int, paused_days = paused_days + $2::int,
       starts_on = case when starts_on > ${GYM_TODAY} then starts_on + $2::int else starts_on end
     where member_id = $1 and status = 'active' and ends_on >= ${GYM_TODAY}`,
    [memberId, days]
  );
  return rowCount ? days : 0;
}

/**
 * Everyone whose last membership day falls within `withinDays` (or has just passed), for the renewals list.
 * Only what a sales person may see: contact, plan, dates, stage, plan completion and marketing consent. No health data.
 */
async function renewals({ withinDays = 30, lookbackDays = 14 }) {
  const { rows } = await db.query(
    `select m.user_id as "memberId", m.name, m.email, ms.id, ms.plan_name as "planName", ms.starts_on::text as "startsOn", ms.ends_on::text as "endsOn",
            (ms.ends_on - ${GYM_TODAY}) as "daysLeft", ms.cancel_requested_at as "cancelRequestedAt", d.name as "dietitianName",
            exists (select 1 from memberships n where n.member_id = ms.member_id and n.status = 'active' and n.starts_on > ms.ends_on) as renewed,
            (select case when l.override_state is not null and l.override_until >= ${GYM_TODAY} then l.override_state else l.state end
               from member_lifecycle l where l.member_id = m.user_id) as stage,
            (select count(*)::int from diet_items i where i.member_id = m.user_id and i.plan_day between ${GYM_TODAY} - 27 and ${GYM_TODAY}) as planned28,
            (select count(*)::int from diet_completions c join diet_items i on i.id = c.item_id
               where c.member_id = m.user_id and i.plan_day between ${GYM_TODAY} - 27 and ${GYM_TODAY}) as done28,
            exists (select 1 from health_pauses h where h.member_id = m.user_id and h.status <> 'resumed') as paused,
            exists (select 1 from cases k where k.member_id = m.user_id and k.status <> 'resolved' and k.trigger in ('clinical_pause', 'health_review')) as "clinicalOpen",
            coalesce((select c.granted from consents c where c.member_id = m.user_id and c.purpose = 'marketing' order by c.id desc limit 1), false) as "marketingConsent"
     from memberships ms join members m on m.user_id = ms.member_id
     left join client_assignments a on a.member_id = m.user_id and a.accepted_at is not null
     left join members d on d.user_id = a.dietitian_id
     where ms.status = 'active' and ms.ends_on between ${GYM_TODAY} - $2::int and ${GYM_TODAY} + $1::int
     order by ms.ends_on, lower(m.name)`,
    [withinDays, lookbackDays]
  );
  return rows;
}

/** Everyone's current or latest membership, for the admin's list. */
async function listAll({ limit = 300 } = {}) {
  const { rows } = await db.query(
    `select distinct on (ms.member_id) m.user_id as "memberId", m.name, m.email, ${COLUMNS}
     from memberships ms join members m on m.user_id = ms.member_id
     order by ms.member_id, (ms.status = 'active' and ms.ends_on >= ${GYM_TODAY}) desc, ms.ends_on desc
     limit $1`,
    [limit]
  );
  return rows.sort((a, b) => a.endsOn.localeCompare(b.endsOn));
}

module.exports = { listPlans, getPlan, savePlan, forMember, assign, get, requestCancel, cancel, extendForPause, renewals, listAll };
