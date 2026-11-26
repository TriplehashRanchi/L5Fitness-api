/**
 * Cases: the work queue the rules engine fills and staff work through, plus the member lifecycle stage.
 *
 * A dietitian sees and works their own clients' cases; the admin sees all of them and can hand a case to
 * another dietitian. Every action is written to the case's history with who did it and what was said.
 */
const cases = require('../models/case.model');
const lifecycle = require('../models/lifecycle.model');
const members = require('../models/member.model');
const rules = require('../services/rules');
const { record } = require('../middleware/audit');
const { requireClient } = require('./diet.controller');
const { HttpError } = require('../middleware/errors');
const { isUuid, readDay, dayToMs, DAY_MS } = require('./validate');

const CHANNELS = ['chat', 'call', 'in_person', 'other'];
const OUTCOMES = ['back_on_track', 'plan_changed', 'no_response', 'not_needed', 'other'];

const text = (value, name, { min = 0, max = 1000 } = {}) => {
  const t = typeof value === 'string' ? value.trim() : '';
  if (t.length < min) throw new HttpError(400, 'INVALID_VALUE', `Write a few words in "${name}".`);
  if (t.length > max) throw new HttpError(400, 'TEXT_TOO_LONG', `Keep "${name}" under ${max} characters.`);
  return t || null;
};

/** A follow-up date: today up to 90 days away. */
function followUp(value, required) {
  if (value == null || value === '') {
    if (required) throw new HttpError(400, 'INVALID_DATE', 'Pick the date you will look at this again.');
    return undefined;
  }
  const day = readDay(value, 'followUpOn');
  const away = dayToMs(day) - Date.now();
  if (away < -DAY_MS || away > 90 * DAY_MS) throw new HttpError(400, 'INVALID_DATE', 'Pick a follow-up date within the next 90 days.');
  return day;
}

/** A case the person asking may work on: a dietitian's own clients', or any for the admin. Others: not found. */
async function requireCase(req) {
  const found = isUuid(req.params.id) ? await cases.get(req.params.id) : null;
  if (!found || (req.staff.role !== 'admin' && found.ownerId !== req.user.id)) throw new HttpError(404, 'CASE_NOT_FOUND', 'That case was not found.');
  return found;
}

const withWords = (c) => ({ ...c, label: rules.TRIGGERS[c.trigger]?.label ?? c.trigger, clinical: !!rules.TRIGGERS[c.trigger]?.clinical });

/** GET /dietitian/cases?state=active|resolved&owner= → { cases, stats } */
async function list(req, res) {
  const admin = req.staff.role === 'admin';
  const state = req.query.state === 'resolved' ? 'resolved' : 'active';
  const ownerId = admin ? (typeof req.query.owner === 'string' && req.query.owner ? req.query.owner.slice(0, 128) : undefined) : req.user.id;
  const [rows, stats] = await Promise.all([cases.list({ ownerId, state }), cases.stats({ ownerId })]);
  res.json({ cases: rows.map(withWords), stats });
}

/** GET /dietitian/cases/:id → { case, events, playbook } */
async function detail(req, res) {
  const found = await requireCase(req);
  record(req, found.memberId, 'GET case');
  const meta = rules.TRIGGERS[found.trigger];
  res.json({ case: withWords(found), events: await cases.events(found.id), playbook: meta?.playbook ?? '', automatic: meta?.automatic ?? null });
}

/**
 * POST /dietitian/cases/:id/actions
 *   { action: 'contacted', channel, body (what they said), followUpOn? }
 *   { action: 'waiting', followUpOn, body? }       waiting to hear back
 *   { action: 'note', body }
 *   { action: 'escalate', body }                   hand it to the admin
 *   { action: 'resolve', outcome, body? }
 *   { action: 'assign', ownerId }                  admin only
 */
async function act(req, res) {
  const found = await requireCase(req);
  if (found.status === 'resolved') throw new HttpError(409, 'CASE_CLOSED', 'This case is already resolved.');
  const b = req.body ?? {};
  const by = req.user.id;
  const meta = rules.TRIGGERS[found.trigger];

  switch (b.action) {
    case 'contacted': {
      if (!CHANNELS.includes(b.channel)) throw new HttpError(400, 'INVALID_VALUE', 'Say how you got in touch.');
      await cases.record(found.id, by, { kind: 'contacted', channel: b.channel, body: text(b.body, 'what they said', { min: 3 }), followUpOn: followUp(b.followUpOn, false) }, { status: 'contacted' });
      break;
    }
    case 'waiting':
      await cases.record(found.id, by, { kind: 'waiting', body: text(b.body, 'note'), followUpOn: followUp(b.followUpOn, true) }, { status: 'waiting' });
      break;
    case 'note':
      await cases.record(found.id, by, { kind: 'note', body: text(b.body, 'note', { min: 1 }) }, {});
      break;
    case 'escalate':
      await cases.record(found.id, by, { kind: 'escalated', body: text(b.body, 'reason', { min: 3 }) }, { status: 'escalated' });
      break;
    case 'resolve': {
      if (meta?.automatic) throw new HttpError(409, 'CASE_AUTOMATIC', meta.automatic);
      if (!OUTCOMES.includes(b.outcome)) throw new HttpError(400, 'INVALID_VALUE', 'Say how it ended.');
      await cases.record(found.id, by, { kind: 'resolved', body: text(b.body, 'note'), outcome: b.outcome }, { status: 'resolved', outcome: b.outcome });
      // The member's journey may now read "reactivated" or "active" again.
      rules.refreshMember(found.memberId);
      break;
    }
    case 'assign': {
      if (req.staff.role !== 'admin') throw new HttpError(403, 'FORBIDDEN', 'Only the admin can hand a case to someone else.');
      const to = typeof b.ownerId === 'string' && b.ownerId.length <= 128 ? await members.get(b.ownerId) : null;
      if (!to || to.role !== 'dietitian' || to.disabled) throw new HttpError(400, 'INVALID_VALUE', 'Choose an active dietitian.');
      await cases.record(found.id, by, { kind: 'assigned', body: `Handed to ${to.name || to.email}.` }, { ownerId: to.id, status: found.status === 'open' || found.status === 'escalated' ? 'assigned' : found.status });
      break;
    }
    default:
      throw new HttpError(400, 'INVALID_VALUE', 'Choose what you did.');
  }
  record(req, found.memberId, `POST case/${b.action}`, { always: true });
  const fresh = await cases.get(found.id);
  res.json({ case: withWords(fresh), events: await cases.events(found.id) });
}

/** GET /dietitian/clients/:id/cases → the client's cases, open ones first */
async function forClient(req, res) {
  const { id } = await requireClient(req);
  const rows = await cases.list({ memberId: id, state: 'all', limit: 30, ownerId: req.staff.role === 'admin' ? undefined : req.user.id });
  res.json({ cases: rows.map(withWords) });
}

/** PUT /dietitian/clients/:id/lifecycle { state, reason, days? } → a coach says where the member really is */
async function setLifecycle(req, res) {
  const { id } = await requireClient(req);
  const b = req.body ?? {};
  if (!lifecycle.STATES.includes(b.state)) throw new HttpError(400, 'INVALID_VALUE', 'Choose a stage.');
  const reason = text(b.reason, 'reason', { min: 5, max: 300 });
  const days = b.days == null ? 14 : b.days;
  if (!Number.isInteger(days) || days < 1 || days > 60) throw new HttpError(400, 'INVALID_NUMBER', '"days" must be a whole number from 1 to 60.');
  await lifecycle.setOverride(id, { state: b.state, reason, days, by: req.user.id });
  res.json({ lifecycle: await lifecycle.get(id) });
}

/** DELETE /dietitian/clients/:id/lifecycle → back to what the rules say */
async function clearLifecycle(req, res) {
  const { id } = await requireClient(req);
  await lifecycle.clearOverride(id);
  res.json({ lifecycle: await lifecycle.get(id) });
}

/** POST /admin/rules/run → look at everyone now instead of waiting for the next half hour */
async function runNow(req, res) {
  res.json(await rules.evaluate());
}

/** GET /admin/lifecycle → how many members are in each stage */
async function lifecycleCounts(req, res) {
  res.json({ counts: await lifecycle.counts() });
}

module.exports = { list, detail, act, forClient, setLifecycle, clearLifecycle, runNow, lifecycleCounts };
