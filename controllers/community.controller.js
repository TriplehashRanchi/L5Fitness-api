/**
 * Communities, from three sides.
 *
 *   Members   see the communities whose audience rules fit them (and any they were invited to), join an open
 *             one at once, ask to join one that needs approval, accept or decline invitations, and chat and
 *             take part in missions under ONE community name. Nothing about weight, health or photos is shown.
 *   Hosts     the dietitians the admin put in charge of a community: approve requests, invite their clients,
 *             mute or remove people, add and arrange its groups, add missions, post and remove messages. Only in
 *             the communities they host.
 *   Admin     makes communities and sets everything: who sees them, how people get in, size, hosts, groups.
 *
 * A community holds groups ("Announcements", "General", …), each with its own chat; everyone in the community
 * can open all of them.
 *
 * A member who is on a health pause is never ranked, so being ill is not a place on a list.
 */
const crypto = require('node:crypto');

const community = require('../models/community.model');
const consents = require('../models/consent.model');
const members = require('../models/member.model');
const badges = require('../services/badges');
const realtime = require('../services/realtime');
const storage = require('../services/storage');
const notifyMember = require('../services/notify-member');
const db = require('../services/db');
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

const notFound = () => new HttpError(404, 'COMMUNITY_NOT_FOUND', 'That group was not found.');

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

/** A mission as the member sees it: words in their language and, once it has started, the leaderboard. */
async function shownMissions(req, list) {
  const lang = fromRequest(req);
  const out = [];
  for (const m of list)
    out.push({ ...m, metricLabel: fill(lang, community.METRICS[m.metric].label), unit: fill(lang, community.METRICS[m.metric].unit), board: m.upcoming ? null : await board(m, req.user.id) });
  return out;
}

// ── The community's picture ───────────────────────────────────────────────────────────────────
// The admin uploads it straight to storage (never through this API), like a story's video; only its key is
// kept. Everyone gets a short-lived signed link, and the key too, so the app can cache the picture by it.

const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_IMAGE = 5 * 1024 * 1024;
const IMAGE_KEY_RE = /^communities\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;

/** A community with a signed link to its picture (null without one). */
async function withImage(c) {
  return { ...c, image: c.imageKey ? await storage.signDownload(c.imageKey) : null };
}

/** What a member may see of a community (give it one that went through withImage). */
const publicView = (c) => ({
  id: c.id, name: c.name, description: c.description, rules: c.rules, members: c.members,
  joinMode: c.joinMode, groupCount: c.groupCount, full: community.full(c), image: c.image ?? null, imageKey: c.imageKey ?? null,
});

// ── The member's side ─────────────────────────────────────────────────────────────────────────

/**
 * GET /me/community → everything the Community screen shows: the member's community name, the communities
 * they are in (with unread counts and the last message), invitations, requests waiting for approval, the
 * communities they could join, and the missions open to every community member.
 */
async function mine(req, res) {
  const [rows, profile, state, who, all, facts] = await Promise.all([
    community.membershipsOf(req.user.id).then((list) => Promise.all(list.map(withImage))),
    community.profileOf(req.user.id),
    consents.current(req.user.id),
    members.get(req.user.id),
    community.listCohorts({ onlyActive: true }).then((list) => Promise.all(list.map(withImage))),
    community.memberFacts([req.user.id]),
  ]);
  const me = facts[0] ?? {};
  const inIds = new Set(rows.map((r) => r.id));
  const active = rows.filter((r) => r.status === 'active');
  const [lasts, inside] = await Promise.all([
    community.lastMessages(active.map((r) => r.id), req.user.id),
    // Each community's groups, as WhatsApp lists them under the community.
    Promise.all(active.map((r) => community.groupsOf(r.id, req.user.id, { member: true }))),
  ]);
  const now = Date.now();
  const missions = active.length ? await shownMissions(req, await community.missionsFor(req.user.id, [], { everyone: true })) : [];
  res.json({
    profile,
    suggestedName: (who?.name ?? '').trim().split(/\s+/)[0]?.slice(0, 24) ?? '',
    consentGranted: state.community?.granted === true,
    communities: active.map((r, i) => ({
      ...publicView(r), unread: r.unread, last: lasts.get(r.id) ?? null,
      chat: split(inside[i]).chat && groupView(split(inside[i]).chat), groups: split(inside[i]).groups.map(groupView),
      mutedUntil: r.mutedUntil && new Date(r.mutedUntil).getTime() > now ? r.mutedUntil : null,
    })),
    invitations: rows.filter((r) => r.status === 'invited').map((r) => ({ ...publicView(r), invitedBy: r.invitedBy })),
    requested: rows.filter((r) => r.status === 'requested').map(publicView),
    discover: all.filter((c) => !inIds.has(c.id) && c.joinMode !== 'invite' && community.fits(c.audience, me)).map(publicView),
    missions,
  });
}

/** The member's name and agreement, set while joining when they have none yet. */
async function ensureProfile(req) {
  const [profile, state] = await Promise.all([community.profileOf(req.user.id), consents.current(req.user.id)]);
  const agreed = state.community?.granted === true;
  const wanted = req.body?.displayName;
  if (wanted !== undefined && wanted !== null && wanted !== '') {
    const name = readName(wanted);
    if (name !== profile?.displayName) {
      if (await community.setProfile(req.user.id, name)) throw new HttpError(409, 'NAME_TAKEN', 'Someone already uses that name. Try another.');
    }
  } else if (!profile) {
    throw new HttpError(400, 'NAME_REQUIRED', 'Choose the name others will see first.');
  }
  if (!agreed) {
    if (req.body?.agree !== true) throw new HttpError(400, 'CONSENT_REQUIRED', 'Say you agree to be shown to the group by this name.');
    await consents.set(req.user.id, 'community', true);
  }
}

/** PUT /me/community/profile { displayName, agree } */
async function setProfile(req, res) {
  await ensureProfile(req);
  res.json({ profile: await community.profileOf(req.user.id) });
}

async function cohortForMember(req) {
  const c = isUuid(req.params.id) ? await community.getCohort(req.params.id) : null;
  if (!c || !c.active) throw notFound();
  return c;
}

/** The people who run a community (its hosts), or the admin when it has none, hear about a request. */
async function tellHosts(c, member) {
  const hosts = c.hosts.map((h) => h.id);
  for (const id of hosts) notifyMember.communityRequest(id, c.name, member);
}

/** POST /me/communities/:id/join { displayName?, agree? }: in at once (open), or a request (ask to join). */
async function join(req, res) {
  const c = await cohortForMember(req);
  const mine = await community.membershipIn(c.id, req.user.id);
  if (mine?.status === 'active') return mine_(req, res);
  if (mine?.status === 'invited') return accept(req, res);
  if (c.joinMode === 'invite') throw notFound();
  const [facts] = await community.memberFacts([req.user.id]);
  if (!facts || !community.fits(c.audience, facts)) throw new HttpError(403, 'NOT_FOR_YOU', 'This community is for a different group of members.');
  if (c.joinMode === 'open' && community.full(c)) throw new HttpError(409, 'COMMUNITY_FULL', 'This community is full.');
  await ensureProfile(req);
  if (c.joinMode === 'open') {
    await community.setStatus(c.id, req.user.id, 'active');
  } else if (mine?.status !== 'requested') {
    await community.setStatus(c.id, req.user.id, 'requested');
    void tellHosts(c, req.user);
  }
  return mine_(req, res);
}

/** POST /me/communities/:id/accept { displayName?, agree? }: takes up an invitation. */
async function accept(req, res) {
  const c = await cohortForMember(req);
  const mine = await community.membershipIn(c.id, req.user.id);
  if (mine?.status === 'active') return mine_(req, res);
  if (mine?.status !== 'invited') throw notFound();
  if (community.full(c)) throw new HttpError(409, 'COMMUNITY_FULL', 'This community is full.');
  await ensureProfile(req);
  await community.setStatus(c.id, req.user.id, 'active');
  return mine_(req, res);
}

/** POST /me/communities/:id/decline: turns down an invitation (or takes back a request). */
async function decline(req, res) {
  const c = await cohortForMember(req);
  const mine = await community.membershipIn(c.id, req.user.id);
  if (mine && mine.status !== 'active') await community.removeMember(c.id, req.user.id);
  return mine_(req, res);
}

/** POST /me/communities/:id/leave */
async function leaveOne(req, res) {
  if (!isUuid(req.params.id)) throw notFound();
  if (await community.removeMember(req.params.id, req.user.id)) realtime.leaveGroups(req.user.id, await community.groupIdsOf(req.params.id));
  return mine_(req, res);
}
const mine_ = mine;

/** What a member sees of a group in the list: no staff details. */
const groupView = (g) => ({ id: g.id, name: g.name, description: g.description, chatMode: g.chatMode, unread: g.unread, last: g.last });

/** A community's own chat, and apart from it the groups someone added. */
const split = (list) => ({ chat: list.find((g) => g.main) ?? null, groups: list.filter((g) => !g.main) });

/**
 * GET /me/communities/:id → one community the member is in (or was invited to): about it, its groups (each
 * with the last message and what is unread) and its missions. Someone not in it yet sees the group names only.
 */
async function detail(req, res) {
  const c = await withImage(await cohortForMember(req));
  const mineRow = await community.membershipIn(c.id, req.user.id);
  if (!mineRow) throw notFound();
  const active = mineRow.status === 'active';
  const [missions, groups] = await Promise.all([
    active ? community.missionsFor(req.user.id, [c.id], { everyone: false }).then((list) => shownMissions(req, list)) : [],
    community.groupsOf(c.id, req.user.id, { member: active }),
  ]);
  res.json({
    community: { ...publicView(c), hosts: c.hosts.map((h) => ({ name: h.name, image: h.image })) },
    status: mineRow.status,
    mutedUntil: mineRow.mutedUntil && new Date(mineRow.mutedUntil).getTime() > Date.now() ? mineRow.mutedUntil : null,
    chat: active && split(groups).chat ? groupView(split(groups).chat) : null,
    groups: active ? split(groups).groups.map(groupView) : split(groups).groups.map((g) => ({ id: g.id, name: g.name, description: g.description, chatMode: g.chatMode, unread: 0, last: null })),
    missions,
  });
}

/** POST /me/community/leave: out of every community and mission, and the consent is taken back */
async function leave(req, res) {
  const left = await community.leaveAll(req.user.id);
  realtime.leaveGroups(req.user.id, await community.groupIdsOf(left));
  if (!(await consents.isWithdrawn(req.user.id, 'community'))) await consents.set(req.user.id, 'community', false);
  res.json({ left: left.length });
}

async function missionOf(req) {
  const mission = isUuid(req.params.mid) ? await community.getMission(req.params.mid) : null;
  if (!mission || !mission.active) throw new HttpError(404, 'MISSION_NOT_FOUND', 'That mission was not found.');
  const ids = await community.activeCohortIds(req.user.id);
  // A community's mission is for its members; one for everyone is for anybody in at least one community.
  if (mission.cohortId ? !ids.includes(mission.cohortId) : !ids.length) throw new HttpError(404, 'MISSION_NOT_FOUND', 'That mission was not found.');
  return mission;
}

/** The answer after joining or leaving a mission: the community it belongs to, or the whole Community screen. */
async function afterMission(req, res, mission) {
  if (mission.cohortId && req.query.from === 'community') {
    req.params.id = mission.cohortId;
    return detail(req, res);
  }
  return mine(req, res);
}

/** POST /me/missions/:mid/join */
async function joinMission(req, res) {
  const mission = await missionOf(req);
  if (mission.ended) throw new HttpError(409, 'MISSION_ENDED', 'That mission has finished.');
  const { rows } = await db.query(`select 1 from health_pauses where member_id = $1 and status <> 'resumed'`, [req.user.id]);
  if (rows[0]) throw new HttpError(409, 'ON_BREAK', 'Your plan is paused, so rest first. You can join a mission when you are back.');
  await community.joinMission(mission.id, req.user.id);
  return afterMission(req, res, mission);
}

/** DELETE /me/missions/:mid/join */
async function leaveMission(req, res) {
  const mission = await missionOf(req);
  await community.leaveMission(mission.id, req.user.id);
  return afterMission(req, res, mission);
}

/** GET /me/milestones?today= → every badge, earned or not, with progress for the counting ones */
async function milestones(req, res) {
  const out = await badges.milestones(req.user.id, readToday(req.query.today, 'today'));
  // How each badge is earned, in the app's language (the app writes the titles itself, from the code).
  const lang = fromRequest(req);
  res.json({ ...out, badges: out.badges.map((b) => ({ ...b, how: fill(lang, b.how) })) });
}

// ── Hosts and the admin ───────────────────────────────────────────────────────────────────────

/** The community, if the staff member asking runs it (the admin runs all of them). */
async function staffCohort(req, id = req.params.cohortId) {
  const c = isUuid(id) ? await community.getCohort(id) : null;
  if (!c) throw notFound();
  if (req.staff.role !== 'admin' && !(await community.isHost(c.id, req.user.id))) throw notFound();
  return c;
}

/**
 * GET /dietitian/community → the communities this person runs, with the last message, what waits for them,
 * and each community's groups (with their last message). The list is called `groups` for older apps.
 */
async function staffList(req, res) {
  const list = await Promise.all((await community.listCohorts({ onlyActive: true, hostId: req.staff.role === 'admin' ? null : req.user.id })).map(withImage));
  const [lasts, inside] = await Promise.all([
    community.lastMessages(list.map((c) => c.id), req.user.id),
    Promise.all(list.map((c) => community.groupsOf(c.id, req.user.id))),
  ]);
  res.json({ groups: list.map((c, i) => ({ ...c, last: lasts.get(c.id) ?? null, chats: inside[i] })), canCreate: req.staff.role === 'admin' });
}

/** GET /dietitian/community/:cohortId → settings, groups, people (by status), missions */
async function staffDetail(req, res) {
  const c = await staffCohort(req);
  const [people, missions, groups] = await Promise.all([community.people(c.id), community.missionsOfCohort(c.id), community.groupsOf(c.id, req.user.id)]);
  // Whether each person still fits the rules (a profile can change after joining).
  const facts = new Map((await community.memberFacts(people.map((p) => p.memberId))).map((f) => [f.id, f]));
  res.json({
    community: await withImage(c),
    ...split(groups),
    people: people.map((p) => ({ ...p, fits: facts.has(p.memberId) ? community.fits(c.audience, facts.get(p.memberId)) : false })),
    missions: missions.map((m) => ({ ...m, metricLabel: community.METRICS[m.metric].label, unit: community.METRICS[m.metric].unit })),
    metrics: community.METRICS,
    canEdit: req.staff.role === 'admin',
  });
}

/**
 * GET /dietitian/community/:cohortId/candidates?q= → members who could be invited: the audience fits them and they
 * are not in yet. A dietitian sees only their own clients; the admin sees everyone.
 */
async function candidates(req, res) {
  const c = await staffCohort(req);
  const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase().slice(0, 60) : '';
  const inIds = new Set((await community.people(c.id)).map((p) => p.memberId));
  let list = (await community.memberFacts()).filter((f) => !inIds.has(f.id));
  if (req.staff.role !== 'admin') list = list.filter((f) => f.dietitian === req.user.id);
  const showAll = req.query.all === '1';
  list = list
    .map((f) => ({ memberId: f.id, name: f.name, email: f.email, image: f.image, fits: community.fits(c.audience, f) }))
    .filter((f) => (showAll || f.fits) && (!q || (f.name ?? '').toLowerCase().includes(q) || (f.email ?? '').toLowerCase().includes(q)))
    .sort((a, b) => (b.fits - a.fits) || (a.name ?? '').localeCompare(b.name ?? ''));
  res.json({ candidates: list.slice(0, 100), total: list.length });
}

/** POST /dietitian/community/:cohortId/invite { memberIds } */
async function invite(req, res) {
  const c = await staffCohort(req);
  const ids = Array.isArray(req.body?.memberIds) ? [...new Set(req.body.memberIds.filter((x) => typeof x === 'string' && x.length <= 128))].slice(0, 200) : [];
  if (!ids.length) throw new HttpError(400, 'INVALID_VALUE', 'Choose who to invite.');
  let facts = await community.memberFacts(ids);
  if (req.staff.role !== 'admin') facts = facts.filter((f) => f.dietitian === req.user.id);
  const already = new Map((await community.people(c.id)).map((p) => [p.memberId, p.status]));
  let invited = 0;
  for (const f of facts) {
    const was = already.get(f.id);
    if (was === 'active' || was === 'invited') continue;
    // Someone who asked to join is simply let in.
    if (was === 'requested') {
      await community.setStatus(c.id, f.id, 'active');
      notifyMember.communityApproved(f.id, c.name);
    } else {
      await community.setStatus(c.id, f.id, 'invited', req.user.id);
      notifyMember.communityInvited(f.id, c.name);
    }
    invited += 1;
  }
  res.json({ invited });
}

async function personIn(req, c) {
  const memberId = String(req.params.memberId ?? '').slice(0, 128);
  const row = memberId ? await community.membershipIn(c.id, memberId) : null;
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'That person is not in this community.');
  return { memberId, row };
}

/** POST /dietitian/community/:cohortId/people/:memberId/approve */
async function approve(req, res) {
  const c = await staffCohort(req);
  const { memberId, row } = await personIn(req, c);
  if (row.status === 'active') return res.json({ ok: true });
  if (row.status !== 'requested') throw new HttpError(409, 'NOT_REQUESTED', 'This person has not asked to join.');
  if (community.full(c)) throw new HttpError(409, 'COMMUNITY_FULL', 'This community is full. Raise its size limit first.');
  await community.setStatus(c.id, memberId, 'active');
  notifyMember.communityApproved(memberId, c.name);
  res.json({ ok: true });
}

/** DELETE /dietitian/community/:cohortId/people/:memberId: decline a request, withdraw an invitation, or remove a member */
async function removePerson(req, res) {
  const c = await staffCohort(req);
  const { memberId } = await personIn(req, c);
  await community.removeMember(c.id, memberId);
  realtime.leaveGroups(memberId, await community.groupIdsOf(c.id));
  res.status(204).end();
}

/** PUT /dietitian/community/:cohortId/people/:memberId/mute { hours }: hours null = unmute, 0 = until unmuted */
async function mutePerson(req, res) {
  const c = await staffCohort(req);
  const { memberId } = await personIn(req, c);
  const hours = req.body?.hours;
  if (hours !== null && !(Number.isInteger(hours) && hours >= 0 && hours <= 24 * 365)) throw new HttpError(400, 'INVALID_NUMBER', 'Choose how long to mute for.');
  // "Until unmuted" is a date far ahead (Postgres' 'infinity' reads back as a number the rest of the code cannot compare).
  const until = hours === null ? null : hours === 0 ? '9999-12-31T00:00:00Z' : new Date(Date.now() + hours * 3_600_000).toISOString();
  if (!(await community.mute(c.id, memberId, until))) throw new HttpError(409, 'NOT_ACTIVE', 'Only members can be muted.');
  res.json({ ok: true });
}

/** POST /dietitian/community/:cohortId/missions and PUT …/missions/:mid: a host adds a mission to their community */
async function saveCohortMission(req, res) {
  const c = await staffCohort(req);
  const m = { ...readMission(req.body), cohortId: c.id };
  if (req.params.mid) {
    const old = isUuid(req.params.mid) ? await community.getMission(req.params.mid) : null;
    if (!old || old.cohortId !== c.id) throw new HttpError(404, 'MISSION_NOT_FOUND', 'Mission not found.');
    return res.json({ mission: await community.saveMission(old.id, m, req.user.id) });
  }
  res.status(201).json({ mission: await community.saveMission(null, m, req.user.id) });
}

// ── Groups inside a community (hosts and the admin) ───────────────────────────────────────────

const MAX_GROUPS = 30;

function readGroup(b) {
  const name = typeof b?.name === 'string' ? b.name.trim().replace(/\s+/g, ' ') : '';
  if (name.length < 1 || name.length > 40) throw new HttpError(400, 'INVALID_NAME', 'Give the group a name of up to 40 characters.');
  const chatMode = b.chatMode ?? 'everyone';
  if (!community.CHAT_MODES.includes(chatMode)) throw new HttpError(400, 'INVALID_VALUE', 'Choose who can write in the group.');
  return { name, chatMode, description: text(b.description, 200, 'description') };
}

/** The group, if it belongs to the community in the address. */
async function groupIn(req, c) {
  const g = isUuid(req.params.gid) ? await community.getGroup(req.params.gid) : null;
  if (!g || g.main || g.cohortId !== c.id) throw new HttpError(404, 'NOT_FOUND', 'That group was not found.');
  return g;
}

/** POST /dietitian/community/:cohortId/groups { name, description, chatMode } */
async function createGroup(req, res) {
  const c = await staffCohort(req);
  const g = readGroup(req.body);
  if (c.groupCount >= MAX_GROUPS) throw new HttpError(409, 'TOO_MANY_GROUPS', `A community can have up to ${MAX_GROUPS} groups.`);
  res.status(201).json({ group: await community.saveGroup(null, c.id, g, req.user.id) });
}

/** PUT /dietitian/community/:cohortId/groups/:gid { name, description, chatMode } */
async function updateGroup(req, res) {
  const c = await staffCohort(req);
  const old = await groupIn(req, c);
  res.json({ group: await community.saveGroup(old.id, c.id, readGroup(req.body), req.user.id) });
}

/** POST /dietitian/community/:cohortId/groups/:gid/move { step: -1 | 1 } */
async function moveGroup(req, res) {
  const c = await staffCohort(req);
  const g = await groupIn(req, c);
  const step = req.body?.step;
  if (step !== -1 && step !== 1) throw new HttpError(400, 'INVALID_VALUE', 'Move a group up (-1) or down (1).');
  await community.moveGroup(g.id, step);
  res.json({ groups: split(await community.groupsOf(c.id, req.user.id)).groups });
}

/** DELETE /dietitian/community/:cohortId/groups/:gid: the group and its chat are gone. */
async function deleteGroup(req, res) {
  const c = await staffCohort(req);
  const g = await groupIn(req, c);
  await community.deleteGroup(g.id);
  realtime.closeGroup(g.id);
  res.status(204).end();
}

// ── The admin: making communities ─────────────────────────────────────────────────────────────

const list = (value, allowed, name, max = 50) => {
  if (value == null) return undefined;
  if (!Array.isArray(value)) throw new HttpError(400, 'INVALID_VALUE', `"${name}" must be a list.`);
  const out = [...new Set(value.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean))].slice(0, max);
  if (allowed && out.some((x) => !allowed.includes(x))) throw new HttpError(400, 'INVALID_VALUE', `Something in "${name}" is not a choice.`);
  return out.length ? out : undefined;
};
const age = (value, name) => {
  if (value == null || value === '') return undefined;
  if (!Number.isInteger(value) || value < 13 || value > 100) throw new HttpError(400, 'INVALID_NUMBER', `"${name}" must be an age from 13 to 100.`);
  return value;
};

/** The audience rules, cleaned: only what is set is kept. */
function readAudience(a) {
  if (a == null) return {};
  if (typeof a !== 'object' || Array.isArray(a)) throw new HttpError(400, 'INVALID_VALUE', 'The audience must be a set of rules.');
  const out = {
    goals: list(a.goals, community.GOALS, 'goals'),
    sexes: list(a.sexes, community.SEXES, 'sexes'),
    diets: list(a.diets, community.DIETS, 'diets'),
    ageMin: age(a.ageMin, 'ageMin'),
    ageMax: age(a.ageMax, 'ageMax'),
    states: list(a.states, null, 'states')?.map((x) => x.slice(0, 80)),
    cities: list(a.cities, null, 'cities')?.map((x) => x.slice(0, 80)),
    gym: typeof a.gym === 'boolean' ? a.gym : undefined,
    dietitians: list(a.dietitians, null, 'dietitians'),
    plans: list(a.plans, null, 'plans'),
  };
  if (out.ageMin && out.ageMax && out.ageMin > out.ageMax) throw new HttpError(400, 'INVALID_NUMBER', 'The youngest age cannot be above the oldest.');
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

/** POST /admin/cohorts/image { contentType, size }: where to upload a community's picture. */
async function startImageUpload(req, res) {
  const contentType = typeof req.body?.contentType === 'string' ? req.body.contentType.toLowerCase() : '';
  const extension = IMAGE_TYPES[contentType];
  if (!extension) throw new HttpError(400, 'UNSUPPORTED_TYPE', 'Only JPG, PNG or WebP pictures can be uploaded.');
  const size = req.body?.size;
  if (!Number.isInteger(size) || size <= 0) throw new HttpError(400, 'INVALID_SIZE', 'File size is missing.');
  if (size > MAX_IMAGE) throw new HttpError(413, 'FILE_TOO_LARGE', 'The picture is larger than 5 MB.');
  const key = `communities/${crypto.randomUUID()}.${extension}`;
  res.status(201).json({ key, uploadUrl: await storage.signUpload(key, { contentType, size }), headers: { 'Content-Type': contentType } });
}

/** The picture's key: undefined keeps the one it has, null takes it away, a key must have arrived in storage. */
async function readImage(key) {
  if (key === undefined) return undefined;
  if (key === null || key === '') return null;
  if (typeof key !== 'string' || !IMAGE_KEY_RE.test(key)) throw new HttpError(400, 'INVALID_VALUE', 'Choose the picture again.');
  const stored = await storage.stat(key);
  if (!stored) throw new HttpError(409, 'NOT_UPLOADED', 'The picture has not been uploaded yet.');
  if (stored.size > MAX_IMAGE) throw new HttpError(413, 'FILE_TOO_LARGE', 'The picture is larger than 5 MB.');
  return key;
}

/** Removes a picture no community uses any more (best effort: a stray file is harmless). */
async function dropImage(key) {
  if (key && !(await community.usesImage(key))) await storage.remove(key).catch((e) => console.error('[community] picture not removed:', e.message));
}

async function readCohort(b) {
  const name = typeof b?.name === 'string' ? b.name.trim() : '';
  if (name.length < 1 || name.length > 60) throw new HttpError(400, 'INVALID_NAME', 'Give the community a name of up to 60 characters.');
  const joinMode = b.joinMode ?? 'open';
  if (!community.JOIN_MODES.includes(joinMode)) throw new HttpError(400, 'INVALID_VALUE', 'Choose who can join.');
  const capacity = b.capacity == null || b.capacity === '' ? null : b.capacity;
  if (capacity !== null && !(Number.isInteger(capacity) && capacity >= 2 && capacity <= 100000)) throw new HttpError(400, 'INVALID_NUMBER', 'The size limit is a whole number from 2, or empty for no limit.');
  let hosts;
  if (b.hosts != null) {
    hosts = list(b.hosts, null, 'hosts', 30) ?? [];
    for (const id of hosts) if ((await members.roleOf(id)) !== 'dietitian') throw new HttpError(400, 'INVALID_VALUE', 'Hosts must be dietitians.');
  }
  return {
    imageKey: await readImage(b.imageKey),
    // Who may write is set per group now; the community's own column is kept at its default.
    name, joinMode, chatMode: 'everyone', capacity, hosts,
    description: text(b.description, 300, 'description'),
    rules: text(b.rules, 600, 'rules'),
    audience: readAudience(b.audience),
    active: b.active !== false,
  };
}

/** GET /admin/cohorts → every community */
async function listCohorts(req, res) {
  res.json({ cohorts: await Promise.all((await community.listCohorts()).map(withImage)) });
}

/** GET /admin/cohorts/options → what the audience rules can pick from: places members gave, dietitians, plans */
async function options(req, res) {
  const [places, dietitians, plans, everyone] = await Promise.all([
    db.query(`select initcap(lower(trim(state))) as state, initcap(lower(trim(city))) as city, count(*)::int as n from body_profiles
              where coalesce(trim(state), '') <> '' or coalesce(trim(city), '') <> '' group by 1, 2 order by n desc limit 500`),
    db.query(`select user_id as id, name, email, image from members where role = 'dietitian' and not disabled order by name`),
    db.query(`select id, name, active from plans order by active desc, sort_order, name`),
    community.memberFacts(),
  ]);
  const states = new Map();
  const cities = new Map();
  for (const r of places.rows) {
    if (r.state) states.set(r.state, (states.get(r.state) ?? 0) + r.n);
    if (r.city) cities.set(r.city, (cities.get(r.city) ?? 0) + r.n);
  }
  res.json({
    goals: community.GOALS, sexes: community.SEXES, diets: community.DIETS,
    states: [...states].map(([name, n]) => ({ name, n })), cities: [...cities].map(([name, n]) => ({ name, n })),
    dietitians: dietitians.rows, plans: plans.rows, members: everyone.length,
  });
}

/** POST /admin/cohorts/preview { audience } → how many members these rules fit, and a few of them */
async function preview(req, res) {
  const fit = await community.fitting(readAudience(req.body?.audience));
  res.json({ count: fit.length, total: (await community.memberFacts()).length, sample: fit.slice(0, 8).map((f) => ({ name: f.name, image: f.image })) });
}

async function createCohort(req, res) {
  res.status(201).json({ cohort: await withImage(await community.saveCohort(null, await readCohort(req.body), req.user.id)) });
}
async function updateCohort(req, res) {
  const old = isUuid(req.params.id) ? await community.getCohort(req.params.id) : null;
  if (!old) throw notFound();
  const saved = await community.saveCohort(old.id, await readCohort(req.body), req.user.id);
  if (old.imageKey !== saved.imageKey) await dropImage(old.imageKey);
  res.json({ cohort: await withImage(saved) });
}
/** DELETE /admin/cohorts/:id: gone, with its chat and missions. (Switching it off keeps everything.) */
async function deleteCohort(req, res) {
  if (!isUuid(req.params.id)) throw notFound();
  const [ids, groupIds, old] = await Promise.all([community.memberIdsWith(req.params.id, 'active'), community.groupIdsOf(req.params.id), community.getCohort(req.params.id)]);
  if (!(await community.deleteCohort(req.params.id))) throw notFound();
  await dropImage(old?.imageKey);
  for (const id of ids) realtime.leaveGroups(id, groupIds);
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

module.exports = {
  mine, setProfile, join, accept, decline, leaveOne, detail, leave, joinMission, leaveMission, milestones,
  staffList, staffDetail, candidates, invite, approve, removePerson, mutePerson, saveCohortMission,
  createGroup, updateGroup, moveGroup, deleteGroup,
  listCohorts, options, preview, createCohort, updateCohort, deleteCohort, startImageUpload,
  listMissions, createMission, updateMission,
};
