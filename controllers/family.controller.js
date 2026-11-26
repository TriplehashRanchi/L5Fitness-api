/**
 * Family groups. Everyone keeps their own account and consents. By default a family shares nothing: each
 * person can choose to show the others one small summary (agreed actions done this week, and their streak).
 * Weight, health details and meal photos are never part of it.
 */
const family = require('../models/family.model');
const members = require('../models/member.model');
const progress = require('../services/progress');
const badges = require('../services/badges');
const db = require('../services/db');
const { fromRequest, fill } = require('../services/language');
const { HttpError } = require('../middleware/errors');
const { isUuid, readToday } = require('./validate');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The address invitations are matched against: only an email the sign-in provider says is verified. */
async function verifiedEmail(userId) {
  const { rows } = await db.query('select email, email_verified as "verified" from members where user_id = $1', [userId]);
  return rows[0]?.verified && rows[0].email ? rows[0].email.toLowerCase() : null;
}

/** What one person chose to show: agreed actions done this week, and their streak. Nothing about their body or health. */
async function summaryOf(memberId, today) {
  const week = await progress.weekCard(memberId, progress.mondayOf(today), today);
  const days = await db.query(
    `select distinct d::text as day from (select local_day d from meals where user_id = $1 union select local_day from water_logs where user_id = $1
       union select local_day from workout_logs where user_id = $1 union select local_day from daily_checkins where member_id = $1) x where d <= $2 and d >= $2::date - 60`,
    [memberId, today]
  );
  return { agreed: week.agreed, streak: badges.streakOf(days.rows.map((r) => r.day), today) };
}

/** GET /me/family?today= → their family, the others in it (with a summary only for those who chose to show one), and invitations waiting for them */
async function mine(req, res) {
  const today = readToday(req.query.today ?? req.body?.today, 'today');
  const [mine, email] = await Promise.all([family.of(req.user.id), verifiedEmail(req.user.id)]);
  const invitations = mine ? [] : await family.invitationsFor(email);
  if (!mine) return res.json({ family: null, invitations, maxMembers: family.MAX_MEMBERS });
  const [people, invited] = await Promise.all([family.people(mine.id), mine.role === 'owner' ? family.invites(mine.id) : []]);
  const shown = [];
  for (const p of people) {
    const you = p.memberId === req.user.id;
    shown.push({
      id: you ? 'me' : p.memberId, name: p.firstName || fill(fromRequest(req), 'Member'), role: p.role, you, sharing: p.shareProgress,
      summary: p.shareProgress || you ? await summaryOf(p.memberId, today) : null,
    });
  }
  res.json({ family: { id: mine.id, name: mine.name, role: mine.role, shareProgress: mine.shareProgress, people: shown, invites: invited }, invitations: [], maxMembers: family.MAX_MEMBERS });
}

/** POST /me/family { name } */
async function create(req, res) {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (name.length < 1 || name.length > 40) throw new HttpError(400, 'INVALID_NAME', 'Give your family a name of up to 40 characters.');
  if (!(await family.create(req.user.id, name))) throw new HttpError(409, 'IN_FAMILY', 'You are already in a family. Leave it first.');
  return mine(req, res);
}

async function ownerFamily(req) {
  const f = await family.of(req.user.id);
  if (!f) throw new HttpError(404, 'NO_FAMILY', 'You are not in a family.');
  if (f.role !== 'owner') throw new HttpError(403, 'FORBIDDEN', 'Only the person who started the family can do that.');
  return f;
}

/** POST /me/family/invites { email } */
async function invite(req, res) {
  const f = await ownerFamily(req);
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, 'INVALID_EMAIL', 'Enter a valid email address.');
  const problem = await family.invite(f.id, email, req.user.id);
  if (problem === 'FULL') throw new HttpError(409, 'FULL', `A family can have up to ${family.MAX_MEMBERS} people.`);
  if (problem === 'ALREADY_IN') throw new HttpError(409, 'ALREADY_IN', 'That person is already in your family.');
  if (problem === 'ALREADY_INVITED') throw new HttpError(409, 'ALREADY_INVITED', 'You already invited that address.');
  return mine(req, res);
}

/** DELETE /me/family/invites/:id */
async function removeInvite(req, res) {
  const f = await ownerFamily(req);
  if (!isUuid(req.params.id) || !(await family.removeInvite(f.id, req.params.id))) throw new HttpError(404, 'NOT_FOUND', 'That invitation was not found.');
  return mine(req, res);
}

/** POST /me/family/invitations/:id/accept: joining is the invited person's own choice */
async function accept(req, res) {
  const email = await verifiedEmail(req.user.id);
  const result = isUuid(req.params.id) && email ? await family.accept(req.params.id, req.user.id, email) : 'GONE';
  if (result === 'GONE') throw new HttpError(404, 'NOT_FOUND', 'That invitation was not found. It may have been taken back.');
  if (result === 'IN_FAMILY') throw new HttpError(409, 'IN_FAMILY', 'You are already in a family. Leave it first.');
  if (result === 'FULL') throw new HttpError(409, 'FULL', 'That family is full.');
  return mine(req, res);
}

/** POST /me/family/invitations/:id/decline */
async function decline(req, res) {
  const email = await verifiedEmail(req.user.id);
  if (!isUuid(req.params.id) || !email || !(await family.decline(req.params.id, email))) throw new HttpError(404, 'NOT_FOUND', 'That invitation was not found.');
  return mine(req, res);
}

/** PUT /me/family/share { share } → show (or stop showing) the others a progress summary. Off until they turn it on. */
async function share(req, res) {
  if (typeof req.body?.share !== 'boolean') throw new HttpError(400, 'INVALID_VALUE', 'Say whether to show your progress.');
  if (!(await family.of(req.user.id))) throw new HttpError(404, 'NO_FAMILY', 'You are not in a family.');
  await family.setShare(req.user.id, req.body.share);
  return mine(req, res);
}

/** POST /me/family/leave */
async function leave(req, res) {
  await family.leave(req.user.id);
  res.json({ family: null, invitations: [], maxMembers: family.MAX_MEMBERS });
}

/** DELETE /me/family/members/:memberId (the owner only) */
async function removeMember(req, res) {
  const f = await ownerFamily(req);
  const id = String(req.params.memberId).slice(0, 128);
  if (!(await members.get(id)) || !(await family.remove(f.id, id))) throw new HttpError(404, 'NOT_FOUND', 'That person is not in your family.');
  return mine(req, res);
}

module.exports = { mine, create, invite, removeInvite, accept, decline, share, leave, removeMember };
