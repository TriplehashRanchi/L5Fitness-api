/**
 * The rules engine. It looks at every client, decides who needs a person to get in touch, and keeps the
 * work queue (cases) and each member's lifecycle stage up to date. It never changes a plan, a target or a
 * calorie number by itself: it only tells staff who to look at, and why.
 *
 *   event or timer -> rules -> one case per member and reason -> owner (their dietitian) -> contact
 *   -> agreed action -> follow-up date -> resolution
 *
 * Runs every 30 minutes, and straight away when a pause starts or ends. Running it twice is harmless:
 * a member never gets two open cases for the same reason.
 */
const db = require('./db');
const env = require('../config/env');
const cases = require('../models/case.model');
const notifyMember = require('./notify-member');
const { GYM_TODAY } = require('./gym-day');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Members who have been quiet longer than this are "churned", not a case: nobody is chasing a 3-month gap. */
const CHURN_DAYS = 30;

/**
 * Every reason a case can be opened, in words. `playbook` is what the case drawer tells the dietitian to do.
 * Clinical reasons come first: they outrank engagement and are never used to sell anything.
 */
const TRIGGERS = {
  clinical_pause: {
    label: 'Plan paused', severity: 'high', clinical: true, automatic: 'This closes by itself when you restart the plan.',
    playbook: 'Check how they are. When they say they feel ready, talk to them, then restart the plan from their page. Their reminders stay off until you do.',
  },
  health_review: {
    label: 'Health answers to review', severity: 'high', clinical: true, automatic: 'This closes by itself when you mark the health check as reviewed.',
    playbook: 'Read their health answers (medicines, pregnancy, injury, a doctor\'s restrictions) and mark them reviewed before you set exercise or calorie targets. Ask a clinician when unsure.',
  },
  no_first_action: {
    label: 'No first action yet', severity: 'low',
    playbook: 'Help them get started: message them, offer a call, and suggest one small thing to do today (a glass of water, a photo of a meal).',
  },
  no_agreed_action: {
    label: 'Plan not started for 2 days', severity: 'low',
    playbook: 'A gentle check-in. Ask what is in the way and offer an easier task for the next few days.',
  },
  no_activity: {
    label: 'No activity for 3 days', severity: 'normal',
    playbook: 'Reach out within one business day. Find out why they went quiet (travel, illness, work, motivation) and agree one small action with a date to look again.',
  },
  low_adherence: {
    label: 'Followed under half the plan', severity: 'normal',
    playbook: 'Find the barrier (time, food, taste, family, energy) and revise the plan so it fits their week. Do not just push harder.',
  },
  wellbeing_low: {
    label: 'Hard days this week', severity: 'normal',
    playbook: 'From their own check-ins: several days of very short sleep, no energy, high stress or heavy drinking. Call or message to ask how they are, without judging. Ease the plan for a while (L5 Coach makes AI plans lighter by itself). Suggest a doctor if it goes on, or for drinking, sleep or mood problems.',
  },
  renewal_due: {
    label: 'Membership ends soon', severity: 'low',
    playbook: 'Start with their progress, not with selling: go through the week and the day summaries together. Only if they want to carry on, talk about renewing. Never use a health worry to push a plan.',
  },
  no_progress: {
    label: 'No progress for 2 to 3 weeks', severity: 'normal',
    playbook: 'Look at the weigh-ins first (are they regular and measured the same way?), then adherence, then the goal itself. Do not cut calories automatically.',
  },
};

// ── Time ──────────────────────────────────────────────────────────────────────────────────────

/** `date` plus `n` business days (Monday to Friday), keeping the time of day. */
function addBusinessDays(date, n) {
  const d = new Date(date);
  let left = n;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) left -= 1;
  }
  return d;
}

// ── What we know about each member ───────────────────────────────────────────────────────────

const SIGNALS = `
  select m.user_id as id, m.name, b.goal, b.weight_kg::float8 as weight, b.target_weight_kg::float8 as target,
         a.dietitian_id as "dietitianId", coalesce(a.accepted_at, b.completed_at) as "startedAt",
         act.last_at as "lastActionAt", act.first_at as "firstActionAt",
         (select count(*)::int from diet_items i where i.member_id = m.user_id and i.plan_day between ${GYM_TODAY} - 2 and ${GYM_TODAY} - 1) as planned2,
         (select count(*)::int from diet_items i where i.member_id = m.user_id and i.plan_day between ${GYM_TODAY} - 6 and ${GYM_TODAY}) as planned7,
         (select count(*)::int from diet_completions c join diet_items i on i.id = c.item_id
            where c.member_id = m.user_id and i.plan_day between ${GYM_TODAY} - 6 and ${GYM_TODAY}) as done7,
         wt.n as "weighIns", wt.first_w as "firstWeight", wt.last_w as "lastWeight", wt.span as "weighSpanDays",
         (select h.status from health_pauses h where h.member_id = m.user_id and h.status <> 'resumed') as "pauseStatus",
         exists (select 1 from health_pauses h where h.member_id = m.user_id and h.resumed_at > now() - interval '14 days') as "resumedRecently",
         (b.screening_reviewed_at is null and (b.pregnancy_status in ('pregnant', 'breastfeeding')
            or coalesce(b.has_injury, false) or coalesce(b.has_restriction, false) or coalesce(b.takes_medication, false))) as "needsReview",
         (select max(ms.ends_on) - ${GYM_TODAY} from memberships ms where ms.member_id = m.user_id and ms.status = 'active'
            and ms.ends_on >= ${GYM_TODAY} and ms.cancel_requested_at is null) as "daysToEnd",
         (select count(*)::int from daily_checkins k where k.member_id = m.user_id and k.local_day between ${GYM_TODAY} - 6 and ${GYM_TODAY}
            and (k.sleep_hours < 5 or k.energy = 1 or k.stress = 5 or k.alcohol_drinks >= 5)) as "hardDays",
         (select count(*)::int from daily_checkins k where k.member_id = m.user_id and k.local_day between ${GYM_TODAY} - 6 and ${GYM_TODAY}
            and k.alcohol_drinks >= 5) as "heavyDrinkDays",
         l.state as "oldState", l.since as "oldSince"
  from members m
  join body_profiles b on b.user_id = m.user_id and b.share_with_dietitian
  left join client_assignments a on a.member_id = m.user_id and a.accepted_at is not null
    and exists (select 1 from members d where d.user_id = a.dietitian_id and d.role = 'dietitian' and not d.disabled)
  left join lateral (
    select max(t) as last_at, min(t) as first_at from (
      select created_at t from meals where user_id = m.user_id
      union all select created_at from water_logs where user_id = m.user_id
      union all select created_at from workout_logs where user_id = m.user_id
      union all select completed_at from diet_completions where member_id = m.user_id
      union all select created_at from weight_logs where user_id = m.user_id and created_at > b.completed_at + interval '2 minutes'
    ) x
  ) act on true
  left join lateral (
    select count(*)::int as n, (array_agg(weight_kg order by local_day, created_at))[1]::float8 as first_w,
           (array_agg(weight_kg order by local_day desc, created_at desc))[1]::float8 as last_w,
           coalesce(max(local_day) - min(local_day), 0) as span
    from weight_logs where user_id = m.user_id and local_day >= ${GYM_TODAY} - 21
  ) wt on true
  left join member_lifecycle l on l.member_id = m.user_id
  where m.role = 'member' and not m.disabled`;

async function signals(memberId) {
  const { rows } = await db.query(`${SIGNALS} ${memberId ? 'and m.user_id = $1' : ''}`, memberId ? [memberId] : []);
  return rows;
}

// ── The rules ─────────────────────────────────────────────────────────────────────────────────

/**
 * The reasons this member needs a person right now: [{ trigger, detail }]. A paused member only has
 * the clinical ones: an illness is never chased as "no activity".
 */
function triggersFor(s, now) {
  const out = [];
  const add = (trigger, detail) => out.push({ trigger, detail });
  const hasDietitian = !!s.dietitianId;

  if (s.pauseStatus && hasDietitian)
    add('clinical_pause', s.pauseStatus === 'restart_requested' ? 'Says they feel ready to restart.' : 'The plan is paused. Check in before restarting.');
  if (s.needsReview && hasDietitian) add('health_review', 'Health answers that need a look before targets are set.');
  if (s.pauseStatus) return out;

  const started = new Date(s.startedAt).getTime();
  const last = s.lastActionAt ? new Date(s.lastActionAt).getTime() : null;
  const sinceStart = now - started;

  // A membership ending within two weeks: a progress review first, a renewal chat only if wanted. Never while the
  // member is unwell or has health answers waiting for a look (that returned above), so selling never outranks care.
  const renewal = s.daysToEnd != null && s.daysToEnd <= 14 && !s.needsReview;

  // Quiet for a month or more: a lifecycle stage ("churned"), not a case.
  if ((last ?? started) < now - CHURN_DAYS * DAY) return out;

  // Several hard days in the member's own check-ins: someone should ask how they are (with or without a dietitian).
  if (s.hardDays >= 3) add('wellbeing_low', `${s.hardDays} hard days in the last 7 check-ins (very short sleep, no energy, high stress or heavy drinking)${s.heavyDrinkDays ? `, ${s.heavyDrinkDays} with 5 or more drinks` : ''}.`);

  if (renewal) add('renewal_due', `The membership ends in ${s.daysToEnd} day${s.daysToEnd === 1 ? '' : 's'}.`);

  if (last == null) {
    if (sinceStart >= DAY) add('no_first_action', `Joined ${Math.floor(sinceStart / DAY)} day(s) ago and has not logged anything yet.`);
    return out;
  }
  if (!hasDietitian) return out;

  const quietDays = Math.floor((now - last) / DAY);
  if (now - last >= 3 * DAY) add('no_activity', `Nothing logged for ${quietDays} days.`);
  else if (now - last >= 2 * DAY && s.planned2 > 0) add('no_agreed_action', `${s.planned2} planned item(s) in the last 2 days and nothing done.`);

  if (s.planned7 >= 4 && s.done7 / s.planned7 < 0.5) add('low_adherence', `${s.done7} of ${s.planned7} planned items done in the last 7 days.`);

  if (s.weighIns >= 2 && s.weighSpanDays >= 14 && (s.goal === 'lose' || s.goal === 'gain')) {
    const moved = s.lastWeight - s.firstWeight;
    const towards = s.goal === 'lose' ? -moved : moved;
    if (towards < 0.2) add('no_progress', `Weight went from ${s.firstWeight} to ${s.lastWeight} kg over ${s.weighSpanDays} days.`);
  }
  return out;
}

/** Where the member is in their journey. */
function lifecycleFor(s, desired, now) {
  if (s.pauseStatus) return 'paused';
  const started = new Date(s.startedAt).getTime();
  const last = s.lastActionAt ? new Date(s.lastActionAt).getTime() : null;
  if ((last ?? started) < now - CHURN_DAYS * DAY) return 'churned';
  // A membership ending soon says nothing about how the member is doing, so it does not make them "at risk".
  // Hard days in their check-ins are about how they feel, not how engaged they are: not "at risk" either.
  const engagement = desired.some((d) => !TRIGGERS[d.trigger].clinical && d.trigger !== 'renewal_due' && d.trigger !== 'wellbeing_low');
  if (last == null) return engagement ? 'at_risk' : 'new';
  if (engagement) return 'at_risk';
  const reached = s.goal === 'maintain' || (s.goal === 'lose' && s.weight <= s.target) || (s.goal === 'gain' && s.weight >= s.target);
  if (reached) return 'maintenance';
  return now - started < 14 * DAY ? 'activated' : 'active';
}

/** Coming back after a quiet spell shows as "reactivated" for two weeks. */
function withReactivation(raw, s, now) {
  const healthy = raw === 'active' || raw === 'activated' || raw === 'maintenance';
  if (healthy && (s.oldState === 'at_risk' || s.oldState === 'churned' || s.oldState === 'paused' || s.resumedRecently)) return 'reactivated';
  if (healthy && s.oldState === 'reactivated' && s.oldSince && now - new Date(s.oldSince).getTime() < 14 * DAY) return 'reactivated';
  return raw;
}

// ── Running it ────────────────────────────────────────────────────────────────────────────────

/**
 * Looks at every client (or just `memberId`), then opens, updates and closes cases to match.
 * Returns { checked, opened, closed, escalated }.
 */
async function evaluate({ memberId, now = Date.now() } = {}) {
  const [rows, open] = await Promise.all([signals(memberId), cases.openCases(memberId ? [memberId] : undefined)]);
  const openBy = new Map();
  for (const c of open) openBy.set(c.memberId, [...(openBy.get(c.memberId) ?? []), c]);

  const result = { checked: rows.length, opened: 0, closed: 0, escalated: 0 };
  const newFor = new Map(); // dietitian id -> how many new cases, for one message instead of many

  for (const s of rows) {
    const desired = triggersFor(s, now);
    const existing = openBy.get(s.id) ?? [];

    for (const d of desired) {
      const have = existing.find((c) => c.trigger === d.trigger);
      if (have) {
        if ((have.ownerId ?? null) !== (s.dietitianId ?? null)) await cases.syncOwner(have.id, s.dietitianId ?? null);
        continue;
      }
      const meta = TRIGGERS[d.trigger];
      const id = await cases.open({
        memberId: s.id, trigger: d.trigger, severity: meta.severity, ownerId: s.dietitianId ?? null, detail: d.detail,
        dueAt: addBusinessDays(new Date(now), 1),
      });
      if (!id) continue;
      result.opened += 1;
      if (s.dietitianId) newFor.set(s.dietitianId, (newFor.get(s.dietitianId) ?? 0) + 1);
      // A gentle word to the member themselves, only when the gym has switched it on.
      if (env.casesNotifyMembers && (d.trigger === 'no_first_action' || d.trigger === 'no_agreed_action')) notifyMember.checkIn(s.id, d.trigger);
    }

    for (const c of existing) {
      if (desired.some((d) => d.trigger === c.trigger)) continue;
      if (await cases.autoResolve(c.id, 'The reason for this case no longer applies.')) result.closed += 1;
    }

    const state = withReactivation(lifecycleFor(s, desired, now), s, now);
    await db.query(
      `insert into member_lifecycle (member_id, state) values ($1, $2)
       on conflict (member_id) do update set state = excluded.state, computed_at = now(),
         since = case when member_lifecycle.state = excluded.state then member_lifecycle.since else now() end`,
      [s.id, state]
    );
  }

  result.escalated = await cases.escalateOverdue();
  for (const [dietitianId, count] of newFor) notifyMember.casesOpened(dietitianId, count);
  return result;
}

let timer = null;
const EVERY_MS = 30 * 60_000;

/** Starts the half-hourly run. Switch it off with RULES_ENGINE=off. */
function start() {
  if (timer || env.rulesEngine === 'off') return;
  const run = () => evaluate().then((r) => r.opened || r.closed || r.escalated ? console.log(`[rules] checked ${r.checked}: opened ${r.opened}, closed ${r.closed}, escalated ${r.escalated}`) : null)
    .catch((err) => console.error('[rules] run failed:', err.message));
  setTimeout(run, 60_000).unref();
  timer = setInterval(run, EVERY_MS);
  timer.unref();
}

/** After a pause starts or ends: bring that member's cases up to date at once. Never throws. */
function refreshMember(memberId) {
  void evaluate({ memberId }).catch((err) => console.warn('[rules] could not refresh a member:', err.message));
}

module.exports = { TRIGGERS, evaluate, start, refreshMember, addBusinessDays, triggersFor, lifecycleFor, CHURN_DAYS };
