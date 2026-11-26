/**
 * Community: regional cohorts, Fitathon missions with a leaderboard, and milestones.
 *
 * Everything is opt-in. A member agrees to the "community" consent, picks a cohort and a display name, and
 * is then shown to the cohort by that name with a count of actions. Nobody sees weight, health details or
 * photos. A member who is on a health pause is never ranked, so being ill is not a place on a list.
 */
const community = require('../models/community.model');
const consents = require('../models/consent.model');
const members = require('../models/member.model');
const badges = require('../services/badges');
const { fromRequest, fill } = require('../services/language');
const { HttpError } = require('../middleware/errors');
const { isUuid, readDay, readToday } = require('./validate');

const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,23}$/u;

function readName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!NAME_RE.test(name)) throw new HttpError(400, 'INVALID_NAME', 'Choose a name of 2 to 24 letters or numbers. It is what others in your group will see, so a nickname is fine.');
  return name;
}

const text = (value, max, name) => {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(400, 'INVALID_VALUE', `"${name}" must be text.`);
  const t = value.trim();
  if (t.length > max) throw new HttpError(400, 'TEXT_TOO_LONG', `Keep "${name}" under ${max} characters.`);
  return t || null;
};

/** The leaderboard for one mission, as the requesting member sees it: names and counts only, no ids. */
async function board(mission, memberId) {
  const rows = await community.standings(mission);
  const ranked = rows.filter((r) => !r.onBreak).sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
  let rank = 0;
  let previous = null;
  const withRank = ranked.map((r, i) => {
    if (r.value !== previous) rank = i + 1;
    previous = r.value;
    return { rank, name: r.name, value: r.value, you: r.memberId === memberId, reached: r.value >= mission.goal };
  });
  const top = withRank.slice(0, 10);
  const me = withRank.find((r) => r.you);
  const mine = rows.find((r) => r.memberId === memberId);
  return {
    top: me && !top.includes(me) ? [...top, me] : top,
    participants: rows.length,
    reached: rows.filter((r) => r.value >= mission.goal).length,
    total: rows.reduce((n, r) => n + r.value, 0),
    onBreak: rows.filter((r) => r.onBreak).length,
    mine: mine ? { value: mine.value, onBreak: mine.onBreak } : null,
  };
}

// ── The member's community ────────────────────────────────────────────────────────────────────

/** GET /me/community → whether they joined, their cohort and its missions with leaderboards, or the cohorts they could join */
async function mine(req, res) {
  const [mem, state, who] = await Promise.all([community.membership(req.user.id), consents.current(req.user.id), members.get(req.user.id)]);
  const suggestion = (who?.name ?? '').trim().split(/\s+/)[0]?.slice(0, 24) ?? '';
  if (!mem) {
    return res.json({ joined: false, suggestedName: suggestion, cohorts: await community.listCohorts({ onlyActive: true }), regions: community.REGIONS });
  }
  const missions = await community.missionsFor(req.user.id, mem.cohort.id);
  const shown = [];
  const lang = fromRequest(req);
  for (const m of missions) shown.push({ ...m, metricLabel: fill(lang, community.METRICS[m.metric].label), unit: fill(lang, community.METRICS[m.metric].unit), board: m.upcoming ? null : await board(m, req.user.id) });
  res.json({ joined: true, consentGranted: state.community?.granted === true, cohort: mem.cohort, displayName: mem.displayName, missions: shown });
}

/** POST /me/community/join { cohortId, displayName }: agreeing to be shown to the cohort by that name */
async function join(req, res) {
  if (!isUuid(req.body?.cohortId)) throw new HttpError(400, 'INVALID_VALUE', 'Choose a group.');
  const cohort = await community.getCohort(req.body.cohortId);
  if (!cohort || !cohort.active) throw new HttpError(404, 'COHORT_NOT_FOUND', 'That group was not found.');
  const name = readName(req.body.displayName);
  if (req.body.agree !== true) throw new HttpError(400, 'CONSENT_REQUIRED', 'Say you agree to be shown to the group by this name.');
  const problem = await community.join(req.user.id, cohort.id, name);
  if (problem) throw new HttpError(409, 'NAME_TAKEN', 'Someone in this group already uses that name. Try another.');
  await consents.set(req.user.id, 'community', true);
  return mine(req, res);
}

/** POST /me/community/leave: out of the group and every mission, and the consent is taken back */
async function leave(req, res) {
  await community.leave(req.user.id);
  if (!(await consents.isWithdrawn(req.user.id, 'community'))) await consents.set(req.user.id, 'community', false);
  res.json({ joined: false });
}

async function missionOf(req) {
  const mem = await community.membership(req.user.id);
  const mission = isUuid(req.params.mid) ? await community.getMission(req.params.mid) : null;
  if (!mem || !mission || !mission.active || (mission.cohortId && mission.cohortId !== mem.cohort.id)) throw new HttpError(404, 'MISSION_NOT_FOUND', 'That mission was not found.');
  return mission;
}

/** POST /me/missions/:mid/join */
async function joinMission(req, res) {
  const mission = await missionOf(req);
  if (mission.ended) throw new HttpError(409, 'MISSION_ENDED', 'That mission has finished.');
  const { rows } = await require('../services/db').query(`select 1 from health_pauses where member_id = $1 and status <> 'resumed'`, [req.user.id]);
  if (rows[0]) throw new HttpError(409, 'ON_BREAK', 'Your plan is paused, so rest first. You can join a mission when you are back.');
  await community.joinMission(mission.id, req.user.id);
  return mine(req, res);
}

/** DELETE /me/missions/:mid/join */
async function leaveMission(req, res) {
  const mission = await missionOf(req);
  await community.leaveMission(mission.id, req.user.id);
  return mine(req, res);
}

/** GET /me/milestones?today= → every badge, earned or not, with progress for the counting ones */
async function milestones(req, res) {
  const out = await badges.milestones(req.user.id, readToday(req.query.today, 'today'));
  // How each badge is earned, in the app's language (the app writes the titles itself, from the code).
  const lang = fromRequest(req);
  res.json({ ...out, badges: out.badges.map((b) => ({ ...b, how: fill(lang, b.how) })) });
}

// ── The gym's side: cohorts and missions (admin) ──────────────────────────────────────────────

function readCohort(b) {
  const name = typeof b?.name === 'string' ? b.name.trim() : '';
  if (name.length < 1 || name.length > 60) throw new HttpError(400, 'INVALID_NAME', 'Give the group a name of up to 60 characters.');
  if (!community.REGIONS.includes(b.region ?? 'general')) throw new HttpError(400, 'INVALID_VALUE', 'Choose a region.');
  return { name, region: b.region ?? 'general', description: text(b.description, 300, 'description'), active: b.active !== false };
}

async function listCohorts(req, res) {
  res.json({ cohorts: await community.listCohorts(), regions: community.REGIONS });
}
async function createCohort(req, res) {
  res.status(201).json({ cohort: await community.saveCohort(null, readCohort(req.body), req.user.id) });
}
async function updateCohort(req, res) {
  if (!isUuid(req.params.id) || !(await community.getCohort(req.params.id))) throw new HttpError(404, 'COHORT_NOT_FOUND', 'Group not found.');
  res.json({ cohort: await community.saveCohort(req.params.id, readCohort(req.body), req.user.id) });
}
/** GET /admin/cohorts/:id/people → who is in it, under the name they chose (and their real name, so a poor choice can be removed) */
async function cohortPeople(req, res) {
  if (!isUuid(req.params.id)) throw new HttpError(404, 'COHORT_NOT_FOUND', 'Group not found.');
  res.json({ people: await community.cohortPeople(req.params.id) });
}
async function removePerson(req, res) {
  if (!isUuid(req.params.id) || !(await community.removeFromCohort(req.params.id, String(req.params.memberId).slice(0, 128)))) throw new HttpError(404, 'NOT_FOUND', 'That person is not in the group.');
  res.status(204).end();
}

function readMission(b) {
  const title = typeof b?.title === 'string' ? b.title.trim() : '';
  if (title.length < 1 || title.length > 80) throw new HttpError(400, 'INVALID_NAME', 'Give the mission a title of up to 80 characters.');
  if (!community.METRICS[b.metric]) throw new HttpError(400, 'INVALID_VALUE', 'Choose what the mission counts.');
  if (!Number.isInteger(b.goal) || b.goal < 1 || b.goal > 10_000_000) throw new HttpError(400, 'INVALID_NUMBER', 'The goal is a whole number above zero.');
  const startsOn = readDay(b.startsOn, 'startsOn');
  const endsOn = readDay(b.endsOn, 'endsOn');
  if (endsOn < startsOn) throw new HttpError(400, 'INVALID_DATE', 'The mission cannot end before it starts.');
  if (b.cohortId != null && b.cohortId !== '' && !isUuid(b.cohortId)) throw new HttpError(400, 'INVALID_VALUE', 'Choose a group, or leave it open to everyone.');
  return { cohortId: b.cohortId || null, title, description: text(b.description, 300, 'description'), metric: b.metric, goal: b.goal, startsOn, endsOn, active: b.active !== false };
}

async function listMissions(req, res) {
  res.json({ missions: (await community.listAllMissions()).map((m) => ({ ...m, metricLabel: community.METRICS[m.metric].label, unit: community.METRICS[m.metric].unit })), metrics: community.METRICS });
}
async function createMission(req, res) {
  res.status(201).json({ mission: await community.saveMission(null, readMission(req.body), req.user.id) });
}
async function updateMission(req, res) {
  if (!isUuid(req.params.id) || !(await community.getMission(req.params.id))) throw new HttpError(404, 'MISSION_NOT_FOUND', 'Mission not found.');
  res.json({ mission: await community.saveMission(req.params.id, readMission(req.body), req.user.id) });
}

module.exports = { mine, join, leave, joinMission, leaveMission, milestones, listCohorts, createCohort, updateCohort, cohortPeople, removePerson, listMissions, createMission, updateMission };
