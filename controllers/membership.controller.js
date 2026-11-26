/**
 * Plans and memberships. No payments here: the admin writes the plans, records who is on which one and
 * until when, and the member sees what they have, what it includes, and how to pause or stop.
 *
 * Care comes before selling. A health pause adds its days to the membership, a member can always ask to
 * cancel, and the renewals list never suggests an offer to someone who is unwell, has not agreed to
 * offers, or is not yet getting value from the plan.
 */
const memberships = require('../models/membership.model');
const members = require('../models/member.model');
const coaching = require('../models/coaching.model');
const notifyMember = require('../services/notify-member');
const { HttpError } = require('../middleware/errors');
const { isUuid, readDay } = require('./validate');

const text = (value, max, name) => {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(400, 'INVALID_VALUE', `"${name}" must be text.`);
  const t = value.trim();
  if (t.length > max) throw new HttpError(400, 'TEXT_TOO_LONG', `Keep "${name}" under ${max} characters.`);
  return t || null;
};

// ── Plans (admin) ─────────────────────────────────────────────────────────────────────────────

function readPlan(b) {
  const name = typeof b?.name === 'string' ? b.name.trim() : '';
  if (name.length < 1 || name.length > 60) throw new HttpError(400, 'INVALID_NAME', 'Give the plan a name of up to 60 characters.');
  if (!Number.isInteger(b.durationDays) || b.durationDays < 1 || b.durationDays > 1100) throw new HttpError(400, 'INVALID_NUMBER', 'The plan lasts 1 to 1100 days.');
  if (b.priceInr != null && b.priceInr !== '' && (!Number.isInteger(b.priceInr) || b.priceInr < 0)) throw new HttpError(400, 'INVALID_NUMBER', 'The price is a whole number of rupees, or empty.');
  return {
    name,
    description: text(b.description, 300, 'description'),
    durationDays: b.durationDays,
    priceInr: b.priceInr == null || b.priceInr === '' ? null : b.priceInr,
    inclusions: text(b.inclusions, 600, 'inclusions'),
    refundTerms: text(b.refundTerms, 400, 'refundTerms'),
    pauseTerms: text(b.pauseTerms, 400, 'pauseTerms'),
    active: b.active !== false,
    sortOrder: Number.isInteger(b.sortOrder) ? b.sortOrder : 0,
  };
}

/** GET /admin/plans */
async function listPlans(req, res) {
  res.json({ plans: await memberships.listPlans() });
}

/** POST /admin/plans */
async function createPlan(req, res) {
  res.status(201).json({ plan: await memberships.savePlan(null, readPlan(req.body)) });
}

/** PUT /admin/plans/:id */
async function updatePlan(req, res) {
  if (!isUuid(req.params.id) || !(await memberships.getPlan(req.params.id))) throw new HttpError(404, 'PLAN_NOT_FOUND', 'Plan not found.');
  res.json({ plan: await memberships.savePlan(req.params.id, readPlan(req.body)) });
}

// ── Memberships (admin) ───────────────────────────────────────────────────────────────────────

/** GET /admin/memberships → everyone's current or latest membership, soonest ending first */
async function listAll(req, res) {
  res.json({ memberships: await memberships.listAll() });
}

/** POST /admin/members/:id/membership { planId, startsOn?, note? }: record a membership, or a renewal after the current one */
async function assign(req, res) {
  const memberId = req.params.id;
  const who = typeof memberId === 'string' && memberId.length <= 128 ? await members.get(memberId) : null;
  if (!who || who.role !== 'member') throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Member not found.');
  const plan = isUuid(req.body?.planId) ? await memberships.getPlan(req.body.planId) : null;
  if (!plan) throw new HttpError(400, 'INVALID_VALUE', 'Choose a plan.');
  const startsOn = req.body?.startsOn ? readDay(req.body.startsOn, 'startsOn') : undefined;
  const made = await memberships.assign({ memberId, plan, startsOn, note: text(req.body?.note, 300, 'note'), by: req.user.id });
  if (made.error) throw new HttpError(409, 'OVERLAP', `They already have a membership until ${made.lastEnds}. A renewal starts the day after it ends.`);
  res.status(201).json({ membership: made, ...(await memberships.forMember(memberId)) });
}

/** POST /admin/members/:id/membership/cancel { reason? }: end it now (this is what "cancel" means, and it is always allowed) */
async function cancel(req, res) {
  const n = await memberships.cancel(req.params.id, req.user.id, text(req.body?.reason, 300, 'reason'));
  if (!n) throw new HttpError(404, 'NO_MEMBERSHIP', 'This member has no running membership.');
  res.json(await memberships.forMember(req.params.id));
}

/** GET /admin/renewals?within=30 → memberships ending soon, with only what a sales person may see (no health data) */
async function renewals(req, res) {
  const within = Math.min(120, Math.max(1, Number.parseInt(req.query.within, 10) || 30));
  const rows = await memberships.renewals({ withinDays: within });
  res.json({
    renewals: rows.map((r) => {
      const planPercent = r.planned28 >= 8 ? Math.round((r.done28 / r.planned28) * 100) : null;
      const careFirst = r.paused || r.clinicalOpen;
      let offer = { eligible: false, why: 'Not enough progress to show yet' };
      if (!r.marketingConsent) offer = { eligible: false, why: 'Has not agreed to offers' };
      else if (careFirst) offer = { eligible: false, why: 'Not now: care comes first' };
      else if (r.renewed) offer = { eligible: false, why: 'Already renewed' };
      else if (r.cancelRequestedAt) offer = { eligible: false, why: 'Asked to cancel' };
      else if (planPercent != null && planPercent >= 70 && ['active', 'maintenance', 'reactivated'].includes(r.stage)) offer = { eligible: true, why: `Following the plan (${planPercent}% of meals ticked)` };
      return {
        memberId: r.memberId, name: r.name, email: r.email, membershipId: r.id, planName: r.planName, startsOn: r.startsOn, endsOn: r.endsOn,
        daysLeft: r.daysLeft, renewed: r.renewed, cancelRequestedAt: r.cancelRequestedAt, dietitianName: r.dietitianName,
        stage: r.stage, planPercent, marketingConsent: r.marketingConsent, offer,
      };
    }),
  });
}

// ── The member's own view ─────────────────────────────────────────────────────────────────────

/** GET /me/membership → what they have, what it includes, and how to pause or stop */
async function mine(req, res) {
  const found = await memberships.forMember(req.user.id);
  const shown = found.current ?? found.next ?? found.ended;
  const plan = shown?.planId ? await memberships.getPlan(shown.planId) : null;
  res.json({
    current: found.current, next: found.next, ended: found.ended,
    terms: plan ? { inclusions: plan.inclusions, refundTerms: plan.refundTerms, pauseTerms: plan.pauseTerms, description: plan.description } : null,
  });
}

/** POST /me/membership/cancel-request { reason? }: easy to ask; the gym confirms and the dietitian is told */
async function requestCancel(req, res) {
  const reason = text(req.body?.reason, 300, 'reason');
  if (!(await memberships.requestCancel(req.user.id, reason))) throw new HttpError(404, 'NO_MEMBERSHIP', 'You do not have a running membership.');
  const care = await coaching.status(req.user.id);
  if (care.status === 'accepted' && care.dietitianId) notifyMember.cancelRequested(care.dietitianId, { id: req.user.id, name: req.user.name });
  res.json(await memberships.forMember(req.user.id));
}

module.exports = { listPlans, createPlan, updatePlan, listAll, assign, cancel, renewals, mine, requestCancel };
