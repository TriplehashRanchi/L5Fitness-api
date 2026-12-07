/**
 * The admin's controls for the AI planner (services/ai-planner.js).
 *   GET  /admin/ai-planner                     settings, every member's month and today's re-plans
 *   PUT  /admin/ai-planner                     { mode, audience, planIds }
 *   POST /admin/ai-planner/run                 write every month that is due now, without the usual wait (background)
 *   POST /admin/ai-planner/members/:id/plan    write one member's month again now
 *   PUT  /admin/ai-planner/members/:id         { off } switch AI plans off or on for one member
 */
const planner = require('../models/ai-planner.model');
const memberships = require('../models/membership.model');
const aiPlanner = require('../services/ai-planner');
const coach = require('../services/ai-coach');
const { HttpError } = require('../middleware/errors');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function overview(req, res) {
  const [settings, members, runs, plans, cycles] = await Promise.all([planner.settings(), planner.members(), planner.recentRuns(300), memberships.listPlans(), planner.cycles()]);
  const byKey = new Map(runs.map((r) => [`${r.memberId}:${r.day}`, r]));
  res.json({
    enabled: coach.enabled(),
    model: aiPlanner.MODEL,
    settings,
    membershipPlans: plans.map((p) => ({ id: p.id, name: p.name, active: p.active })),
    members: members.map((m) => {
      const { on, reason } = aiPlanner.aiPlansFor(m, settings);
      const { day } = aiPlanner.localNow(m.timeZone);
      const run = byKey.get(`${m.id}:${day}`) ?? null;
      const c = cycles.get(m.id);
      return {
        id: m.id,
        name: m.name,
        day,
        on: on && m.hasProfile,
        why: !on ? reason : m.hasProfile ? null : 'Profile not finished',
        aiOff: m.aiOff,
        hasDietitian: m.hasDietitian,
        today: run?.replans ? { reason: run.reason, replans: run.replans, at: run.updatedAt } : null,
        month: c ? {
          startsOn: c.startsOn, endsOn: c.endsOn, reason: c.reason, summary: c.summary, at: c.startsOn ? c.updatedAt : null,
          pending: c.pendingReason, failures: c.failures, error: c.failures ? c.lastError : null,
        } : null,
      };
    }),
    runs: runs.slice(0, 100),
  });
}

async function save(req, res) {
  const b = req.body ?? {};
  const current = await planner.settings();
  const next = { ...current };
  if (b.mode !== undefined) {
    if (!planner.MODES.includes(b.mode)) throw new HttpError(400, 'INVALID_VALUE', 'Choose who writes plans.');
    next.mode = b.mode;
  }
  if (b.audience !== undefined) {
    if (!planner.AUDIENCES.includes(b.audience)) throw new HttpError(400, 'INVALID_VALUE', 'Choose who gets AI plans.');
    next.audience = b.audience;
  }
  if (b.planIds !== undefined) {
    if (!Array.isArray(b.planIds) || b.planIds.length > 50 || !b.planIds.every((id) => typeof id === 'string' && UUID_RE.test(id))) throw new HttpError(400, 'INVALID_VALUE', 'Choose membership plans from the list.');
    next.planIds = [...new Set(b.planIds)];
  }
  delete next.hour; // from the daily planner; months need no hour
  if (next.audience === 'plans' && !next.planIds.length) throw new HttpError(400, 'INVALID_VALUE', 'Pick at least one membership plan, or give AI plans to everyone.');
  res.json({ settings: await planner.saveSettings(next, req.user.id) });
}

async function runNow(req, res) {
  if (!coach.enabled()) throw new HttpError(503, 'AI_NOT_CONFIGURED', 'Add OPENAI_API_KEY to the API first.');
  // Only members whose month is due are written (new, changed, or running out); about a minute each. It
  // carries on after this answer, and the page reads the results.
  void aiPlanner.run({ force: true }).catch((err) => console.error('[ai-planner] manual run failed:', err.message));
  res.status(202).json({ started: true });
}

async function planOne(req, res) {
  if (!coach.enabled()) throw new HttpError(503, 'AI_NOT_CONFIGURED', 'Add OPENAI_API_KEY to the API first.');
  const member = await planner.member(req.params.id);
  if (!member) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Member not found.');
  if (!member.hasProfile) throw new HttpError(409, 'PROFILE_REQUIRED', 'This member has not finished their profile, so there is nothing to plan from.');
  const settings = await planner.settings();
  const { on, reason } = aiPlanner.aiPlansFor(member, settings);
  if (!on) throw new HttpError(409, 'AI_PLANS_OFF', `${reason}.`);
  try {
    const out = await aiPlanner.rewrite(member);
    res.json({ startsOn: out.start, endsOn: out.end, days: out.written, summary: out.week.summary });
  } catch (err) {
    console.error('[ai-planner] could not write one member\'s month:', err.message);
    throw new HttpError(502, 'AI_FAILED', 'The plan could not be written just now. Try again in a minute.');
  }
}

async function setMember(req, res) {
  if (typeof req.body?.off !== 'boolean') throw new HttpError(400, 'INVALID_VALUE', '"off" must be true or false.');
  if (!(await planner.setMemberOff(req.params.id, req.body.off))) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Member not found.');
  res.json({ id: req.params.id, aiOff: req.body.off });
}

module.exports = { overview, save, runNow, planOne, setMember };
