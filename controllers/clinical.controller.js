/**
 * Clinical safety: pausing the plan during illness, injury or a clinician's restriction, and the
 * dietitian's review of a member's health screening answers.
 *
 * A member can pause at once and can ask to restart, but only staff confirm the restart (the clinical
 * review before restarting). While a pause is open the plan reminders stop (see services/notify-member.js).
 */
const pauses = require('../models/health-pause.model');
const profiles = require('../models/body-profile.model');
const members = require('../models/member.model');
const coaching = require('../models/coaching.model');
const notifyMember = require('../services/notify-member');
const rules = require('../services/rules');
const memberships = require('../models/membership.model');
const { requireClient } = require('./diet.controller');
const { withAge } = require('./profile.controller');
const { fromRequest } = require('../services/language');
const { HttpError } = require('../middleware/errors');

function readPause(b) {
  if (!pauses.REASONS.includes(b?.reason)) throw new HttpError(400, 'INVALID_VALUE', 'Choose why the plan is paused.');
  const note = typeof b.note === 'string' ? b.note.trim() : '';
  if (note.length > 300) throw new HttpError(400, 'TEXT_TOO_LONG', 'Keep the note under 300 characters.');
  return { reason: b.reason, note: note || null };
}

async function requireMember(req) {
  if ((await members.roleOf(req.user.id)) !== 'member') throw new HttpError(403, 'FORBIDDEN', 'Only members can pause their plan.');
}

/** The dietitian looking after this member, if any, to tell them what happened. */
async function dietitianOf(memberId) {
  const care = await coaching.status(memberId);
  return care.status === 'accepted' ? care.dietitianId : null;
}

// ── Member ────────────────────────────────────────────────────────────────────────────────────

/** GET /me/pause → { pause } (null when the plan is running normally) */
async function mine(req, res) {
  res.json({ pause: await pauses.active(req.user.id) });
}

/** POST /me/pause { reason, note? } */
async function startMine(req, res) {
  await requireMember(req);
  const input = readPause(req.body);
  const existing = await pauses.active(req.user.id);
  const pause = await pauses.start(req.user.id, input, req.user.id);
  if (!existing) {
    const dietitianId = await dietitianOf(req.user.id);
    if (dietitianId) notifyMember.pauseStarted(dietitianId, { id: req.user.id, name: req.user.name }, input.reason);
  }
  rules.refreshMember(req.user.id);
  res.status(201).json({ pause });
}

/** POST /me/pause/restart: "I feel ready". Staff confirm before the plan restarts. */
async function requestRestart(req, res) {
  await requireMember(req);
  const before = await pauses.active(req.user.id);
  if (!before) throw new HttpError(404, 'NOT_PAUSED', 'Your plan is not paused.');
  const pause = await pauses.requestRestart(req.user.id);
  if (before.status === 'paused') {
    const dietitianId = await dietitianOf(req.user.id);
    if (dietitianId) notifyMember.restartRequested(dietitianId, { id: req.user.id, name: req.user.name });
  }
  rules.refreshMember(req.user.id);
  res.json({ pause });
}

// ── Dietitian and admin ───────────────────────────────────────────────────────────────────────

/** POST /dietitian/clients/:id/pause { reason, note? } */
async function pauseClient(req, res) {
  const { id } = await requireClient(req);
  const input = readPause(req.body);
  const existing = await pauses.active(id);
  const pause = await pauses.start(id, input, req.user.id);
  if (!existing) notifyMember.pausedByStaff(id, { id: req.user.id, name: req.user.name });
  rules.refreshMember(id);
  res.status(201).json({ pause });
}

/** POST /dietitian/clients/:id/resume: the clinical review is done, the plan restarts. */
async function resumeClient(req, res) {
  const { id } = await requireClient(req);
  const ended = await pauses.resume(id, req.user.id);
  if (!ended) throw new HttpError(404, 'NOT_PAUSED', 'This plan is not paused.');
  // A pause for health does not use up the membership: its days are added to the end.
  if (ended.medical) await memberships.extendForPause(id, ended.days);
  notifyMember.resumed(id, { id: req.user.id, name: req.user.name });
  rules.refreshMember(id);
  res.json({ pause: null });
}

/** POST /dietitian/clients/:id/screening/review: "I have looked at these answers". */
async function reviewScreening(req, res) {
  const { id } = await requireClient(req);
  const profile = await profiles.markScreeningReviewed(id, req.user.id);
  rules.refreshMember(id);
  res.json({ profile: withAge(profile, fromRequest(req)) });
}

module.exports = { mine, startMine, requestRestart, pauseClient, resumeClient, reviewScreening };
