/**
 * Chat. Two kinds of conversation, each between exactly two sides:
 *   a member and their own dietitian   (GET/POST /chat, /dietitian/clients/:id/chat)
 *   a dietitian and the admin          (GET/POST /dietitian/admin-chat, /admin/chats/:dietitianId)
 * Who may open which thread is decided in services/chat-access.js, for the API and the live connection alike.
 */
const chat = require('../models/chat.model');
const coaching = require('../models/coaching.model');
const community = require('../models/community.model');
const members = require('../models/member.model');
const access = require('../services/chat-access');
const { HttpError } = require('../middleware/errors');
const { fromRequest, fill } = require('../services/language');
const notifyMember = require('../services/notify-member');
const realtime = require('../services/realtime');
const storage = require('../services/storage');
const { ADMIN_ID } = require('../services/admin-session');
const { isUuid } = require('./validate');

const MAX_LENGTH = 2000;
const MAX_PER_MINUTE = 20;

function readBody(value) {
  // Control characters (other than new lines and tabs) have no place in a message.
  // eslint-disable-next-line no-control-regex
  const body = typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim() : '';
  if (!body) throw new HttpError(400, 'EMPTY_MESSAGE', 'Write a message first.');
  if (body.length > MAX_LENGTH) throw new HttpError(400, 'MESSAGE_TOO_LONG', `A message can be up to ${MAX_LENGTH} characters.`);
  return body;
}

/** The id the app gave this message, so sending it again does not store it twice. Optional. */
function readClientId(value) {
  if (value === undefined || value === null) return null;
  if (!isUuid(value)) throw new HttpError(400, 'INVALID_VALUE', '"clientId" must be a UUID.');
  return value.toLowerCase();
}

function readTime(value, name) {
  if (value === undefined || value === '') return undefined;
  const at = typeof value === 'string' ? new Date(value) : null;
  if (!at || Number.isNaN(at.getTime())) throw new HttpError(400, 'INVALID_DATE', `"${name}" must be a date and time.`);
  return at.toISOString();
}

/** The thread, only if the person asking may use it; and the role they speak with in it. */
async function enter(thread, userId) {
  const role = await access.roleIn(thread, userId);
  if (!role) throw new HttpError(404, 'CHAT_NOT_FOUND', 'This chat is not available to you.');
  return role;
}

/** What an open chat screen needs. Opening (or refreshing) the newest part marks the other side's messages as read. */
async function page(thread, role, query) {
  const after = readTime(query.after, 'after');
  const before = after ? undefined : readTime(query.before, 'before');
  if (!before && (await chat.markRead(thread.id, role))) realtime.read(thread.id, role);
  const [list, seenAt] = await Promise.all([chat.list(thread.id, role, { after, before }), chat.lastSeen(thread.id, role)]);
  return { threadId: thread.id, ...list, seenAt };
}

async function post(thread, role, req) {
  const body = readBody(req.body?.body);
  const clientId = readClientId(req.body?.clientId);
  if ((await chat.sentLastMinute(req.user.id)) >= MAX_PER_MINUTE)
    throw new HttpError(429, 'TOO_MANY_MESSAGES', 'You are sending messages very quickly. Wait a moment and try again.');
  const saved = await chat.add(thread.id, { id: req.user.id, role }, body, clientId);
  if (!saved) throw new HttpError(409, 'DUPLICATE_ID', 'That message id was already used. Please send it again.');
  // A retry of a message that already went through tells nobody twice.
  if (saved.fresh) realtime.message(thread, saved.message, role, { id: req.user.id, name: role === 'admin' ? 'Admin' : req.user.name });
  return { saved, body };
}

// ── Member ↔ their dietitian ──────────────────────────────────────────────────────────────────

/** GET /chat?after=&before= */
async function myChat(req, res) {
  const care = await coaching.status(req.user.id);
  if (care.status !== 'accepted') return res.json({ coaching: care, dietitian: null, threadId: null, messages: [], hasMore: false, seenAt: null });
  const thread = await chat.clientThread(req.user.id, care.dietitianId);
  const role = await enter(thread, req.user.id);
  const dietitian = await members.get(care.dietitianId);
  res.json({
    coaching: care,
    dietitian: { name: care.dietitianName || fill(fromRequest(req), 'Your dietitian'), image: dietitian?.image ?? null },
    ...(await page(thread, role, req.query)),
  });
}

/** POST /chat { body, clientId } */
async function sendMine(req, res) {
  const care = await coaching.status(req.user.id);
  if (care.status !== 'accepted')
    throw new HttpError(403, 'ACCEPTANCE_REQUIRED', 'You can chat once a dietitian has been assigned to you.');
  const thread = await chat.clientThread(req.user.id, care.dietitianId);
  const role = await enter(thread, req.user.id);
  const { saved, body } = await post(thread, role, req);
  if (saved.fresh) notifyMember.chatFromMember(care.dietitianId, { id: req.user.id, name: req.user.name }, body);
  res.status(201).json({ message: saved.message });
}

/** The thread between the dietitian asking and one of THEIR clients. The admin has no way in. */
async function clientThreadFor(req) {
  if (req.staff.role !== 'dietitian') throw new HttpError(403, 'FORBIDDEN', "A client's chat is only for their own dietitian.");
  const memberId = req.params.id;
  if (typeof memberId !== 'string' || !memberId || memberId.length > 128) throw new HttpError(404, 'CHAT_NOT_FOUND', 'This chat is not available to you.');
  // Checked BEFORE a thread row is made, so asking about a stranger creates nothing.
  if (!(await members.isAssigned(memberId, req.user.id))) throw new HttpError(404, 'CHAT_NOT_FOUND', 'This chat is not available to you.');
  const thread = await chat.clientThread(memberId, req.user.id);
  return { thread, role: await enter(thread, req.user.id) };
}

/** GET /dietitian/clients/:id/chat */
async function clientChat(req, res) {
  const { thread, role } = await clientThreadFor(req);
  res.json(await page(thread, role, req.query));
}

/** POST /dietitian/clients/:id/chat */
async function sendToClient(req, res) {
  const { thread, role } = await clientThreadFor(req);
  const { saved, body } = await post(thread, role, req);
  if (saved.fresh) notifyMember.chatFromDietitian(thread.memberId, req.user, body);
  res.status(201).json({ message: saved.message });
}

/** GET /dietitian/chat/unread: unread from each client, and from the admin. */
async function unread(req, res) {
  if (req.staff.role !== 'dietitian') return res.json({ clients: [], admin: 0 });
  const [clients, admin] = await Promise.all([chat.unreadFromClients(req.user.id), chat.unreadFromAdmin(req.user.id)]);
  res.json({ clients, admin });
}

/**
 * GET /dietitian/chats: the dietitian's inbox. Every client they have now (with the last thing said,
 * what is unread and whether the client is in the app right now), and their thread with the admin.
 */
async function inbox(req, res) {
  if (req.staff.role !== 'dietitian') return res.json({ clients: [], admin: null });
  const [clients, admin] = await Promise.all([chat.clientThreads(req.user.id), chat.staffSummary(req.user.id)]);
  res.json({
    clients: clients.map((c) => ({ ...c, online: realtime.isOnline(c.memberId) })),
    admin: { ...admin, online: realtime.isOnline(ADMIN_ID) },
  });
}

// ── Dietitian ↔ admin ─────────────────────────────────────────────────────────────────────────

async function myStaffThread(req) {
  if (req.staff.role !== 'dietitian') throw new HttpError(403, 'FORBIDDEN', 'This chat is for dietitians.');
  const thread = await chat.staffThread(req.user.id);
  return { thread, role: await enter(thread, req.user.id) };
}

/** GET /dietitian/admin-chat */
async function adminChat(req, res) {
  const { thread, role } = await myStaffThread(req);
  res.json(await page(thread, role, req.query));
}

/** POST /dietitian/admin-chat */
async function sendToAdmin(req, res) {
  const { thread, role } = await myStaffThread(req);
  const { saved } = await post(thread, role, req);
  res.status(201).json({ message: saved.message });
}

/** GET /admin/chats: every dietitian, with the last message and what is unread. */
async function staffChats(req, res) {
  res.json({ dietitians: (await chat.staffThreads()).map((d) => ({ ...d, online: realtime.isOnline(d.dietitianId) })) });
}

async function staffThreadWith(req) {
  const id = req.params.dietitianId;
  const who = typeof id === 'string' && id && id.length <= 128 ? await members.get(id) : null;
  if (!who || who.role !== 'dietitian') throw new HttpError(404, 'DIETITIAN_NOT_FOUND', 'Dietitian not found.');
  const thread = await chat.staffThread(id);
  return { thread, role: await enter(thread, req.user.id), who };
}

/** GET /admin/chats/:dietitianId */
async function staffChat(req, res) {
  const { thread, role, who } = await staffThreadWith(req);
  res.json({ dietitian: { id: who.id, name: who.name, email: who.email, image: who.image, disabled: who.disabled }, ...(await page(thread, role, req.query)) });
}

/** POST /admin/chats/:dietitianId */
async function sendToDietitian(req, res) {
  const { thread, role, who } = await staffThreadWith(req);
  if (who.disabled) throw new HttpError(409, 'DIETITIAN_DISABLED', 'This dietitian is disabled and cannot read messages.');
  const { saved, body } = await post(thread, role, req);
  if (saved.fresh) notifyMember.chatFromAdmin(who.id, req.user, body);
  res.status(201).json({ message: saved.message });
}

// ── Community group chats ─────────────────────────────────────────────────────────────────────

const GROUP_MAX_LENGTH = 1000;
const GROUP_MAX_PER_MINUTE = 10;
/** The id the app and the live connection use for a group's chat (a dietitian chat's id is a bare UUID). */
const threadOf = (groupId) => `cgroup:${groupId}`;
const isMuted = (row) => !!row?.mutedUntil && new Date(row.mutedUntil).getTime() > Date.now();

/** Why someone may not write in this group right now, or null. Staff always may. */
function cannotWrite(g, { staff, row }) {
  if (staff) return null;
  if (g.chatMode === 'staff') return 'staff';
  if (isMuted(row)) return 'muted';
  return null;
}

/** Checks a message and saves it in the group from `sender` { id, role, name }; tells everyone with it open. */
async function postGroup(g, sender, req) {
  const body = readBody(req.body?.body);
  if (body.length > GROUP_MAX_LENGTH) throw new HttpError(400, 'MESSAGE_TOO_LONG', `A message can be up to ${GROUP_MAX_LENGTH} characters.`);
  const clientId = readClientId(req.body?.clientId);
  if ((await community.groupSentLastMinute(sender.id)) >= GROUP_MAX_PER_MINUTE)
    throw new HttpError(429, 'TOO_MANY_MESSAGES', 'You are sending messages very quickly. Wait a moment and try again.');
  const saved = await community.addGroupMessage(g, sender, body, clientId);
  if (!saved) throw new HttpError(409, 'DUPLICATE_ID', 'That message id was already used. Please send it again.');
  if (saved.fresh) {
    // Others get a short one-way code of a member sender, so a phone that blocked them can hide it as it arrives.
    const senderKey = sender.role === 'member' ? community.senderKeyOf(sender.id) : null;
    realtime.groupMessage(threadOf(g.id), sender.id, { ...saved.message, senderKey });
  }
  return saved.message;
}

function readWindow(query) {
  const after = readTime(query.after, 'after');
  return { after, before: after ? undefined : readTime(query.before, 'before') };
}

const groupNotFound = () => new HttpError(404, 'COMMUNITY_NOT_FOUND', 'Join this community first.');

/** The group, its community and the member's place in it; only an active member of the community gets in. */
async function memberGroup(req) {
  const g = isUuid(req.params.gid) ? await community.getGroup(req.params.gid) : null;
  const c = g ? await community.getCohort(g.cohortId) : null;
  const row = c?.active ? await community.membershipIn(c.id, req.user.id) : null;
  if (!g || !c || !c.active || row?.status !== 'active') throw groupNotFound();
  return { g, c, row };
}

const groupInfo = async (g, c) => ({
  id: g.id, name: g.name, description: g.description, chatMode: g.chatMode, main: g.main,
  communityId: c.id, communityName: c.name, members: c.members, active: c.active,
  communityImage: c.imageKey ? await storage.signDownload(c.imageKey) : null, communityImageKey: c.imageKey ?? null,
});

/** GET /me/community-groups/:gid/chat?after=&before= — reading the newest part marks it read */
async function groupChat(req, res) {
  const { g, c, row } = await memberGroup(req);
  const w = readWindow(req.query);
  const list = await community.groupMessages(g.id, req.user.id, w);
  if (!w.before) await community.markGroupRead(g.id, req.user.id);
  const profile = await community.profileOf(req.user.id);
  res.json({
    joined: true, group: await groupInfo(g, c), displayName: profile?.displayName ?? null,
    cannotWrite: cannotWrite(g, { staff: false, row }), mutedUntil: isMuted(row) ? row.mutedUntil : null,
    threadId: threadOf(g.id), ...list, seenAt: null, blocked: await community.blockedKeys(req.user.id),
  });
}

/** POST /me/community-groups/:gid/chat { body, clientId } */
async function sendGroup(req, res) {
  const { g, row } = await memberGroup(req);
  const why = cannotWrite(g, { staff: false, row });
  if (why === 'muted') throw new HttpError(403, 'MUTED', 'You are muted in this community for now.');
  if (why === 'staff') throw new HttpError(403, 'STAFF_ONLY', 'Only the L5 team writes in this group.');
  res.status(201).json({ message: await postGroup(g, { id: req.user.id, role: 'member' }, req) });
}

/** DELETE /me/community/chat/:mid: a member takes back a message of their own. */
async function deleteMyGroupMessage(req, res) {
  if (!isUuid(req.params.mid)) throw new HttpError(404, 'MESSAGE_NOT_FOUND', 'That message was not found.');
  const groupId = await community.deleteGroupMessage(req.params.mid, { senderId: req.user.id });
  if (!groupId) throw new HttpError(404, 'MESSAGE_NOT_FOUND', 'That message was not found.');
  realtime.groupDeleted(threadOf(groupId), req.params.mid);
  res.status(204).end();
}

// Report and block (App Store guideline 1.2): a member reports a message to the team, or blocks its writer.

async function readableMessage(req) {
  if (!isUuid(req.params.mid)) throw new HttpError(404, 'MESSAGE_NOT_FOUND', 'That message was not found.');
  return req.params.mid;
}

/** POST /me/community/chat/:mid/report { reason }: the team reviews it in the console; the reporter stops seeing it. */
async function reportMessage(req, res) {
  const id = await readableMessage(req);
  const reason = community.REPORT_REASONS.includes(req.body?.reason) ? req.body.reason : null;
  if (!reason) throw new HttpError(400, 'INVALID_VALUE', 'Choose a reason for the report.');
  if (!(await community.reportMessage(id, req.user.id, reason))) throw new HttpError(404, 'MESSAGE_NOT_FOUND', 'That message was not found.');
  res.status(201).json({ ok: true });
}

/** POST /me/community/chat/:mid/block: stops showing this member's messages to the one asking (staff cannot be blocked). */
async function blockWriter(req, res) {
  const id = await readableMessage(req);
  const who = await community.blockSenderOf(id, req.user.id);
  if (!who) throw new HttpError(404, 'MESSAGE_NOT_FOUND', 'That member cannot be blocked.');
  res.status(201).json({ blocked: who });
}

/** GET /me/community/blocks */
async function myBlocks(req, res) {
  res.json({ blocks: await community.blocksOf(req.user.id) });
}

/** DELETE /me/community/blocks/:id */
async function unblockPerson(req, res) {
  if (!isUuid(req.params.id) || !(await community.unblock(req.params.id, req.user.id))) throw new HttpError(404, 'NOT_FOUND', 'That block was not found.');
  res.status(204).end();
}

// Staff: the admin in every community, a dietitian in the ones they host.

/** Who staff write as: a dietitian by their own name, the admin as the gym. */
const staffSender = (req) => ({ id: req.user.id, role: req.staff.role === 'admin' ? 'admin' : 'dietitian', name: req.staff.role === 'admin' ? 'L5 Fitness' : req.user.name });

async function cohortFor(req, id) {
  const c = isUuid(id) ? await community.getCohort(id) : null;
  if (!c || (req.staff.role !== 'admin' && !(await community.isHost(c.id, req.user.id)))) throw new HttpError(404, 'COMMUNITY_NOT_FOUND', 'That community was not found.');
  return c;
}

/** The group, if the staff member asking runs its community. */
async function staffGroup(req) {
  const g = isUuid(req.params.gid) ? await community.getGroup(req.params.gid) : null;
  if (!g) throw new HttpError(404, 'COMMUNITY_NOT_FOUND', 'That group was not found.');
  return { g, c: await cohortFor(req, g.cohortId) };
}

/** GET /dietitian/community/groups/:gid/chat?after=&before= */
async function staffGroupChat(req, res) {
  const { g, c } = await staffGroup(req);
  const list = await community.groupMessages(g.id, req.user.id, readWindow(req.query));
  res.json({ joined: true, group: await groupInfo(g, c), cannotWrite: null, threadId: threadOf(g.id), ...list, seenAt: null });
}

/** POST /dietitian/community/groups/:gid/chat { body, clientId } */
async function staffSendGroup(req, res) {
  const { g, c } = await staffGroup(req);
  if (!c.active) throw new HttpError(409, 'COHORT_CLOSED', 'This community is switched off.');
  res.status(201).json({ message: await postGroup(g, staffSender(req), req) });
}

/** DELETE /dietitian/community/messages/:mid: staff remove a message that should not be there. */
async function staffDeleteGroupMessage(req, res) {
  if (!isUuid(req.params.mid)) throw new HttpError(404, 'MESSAGE_NOT_FOUND', 'That message was not found.');
  const where = await community.messageGroup(req.params.mid);
  if (!where) throw new HttpError(404, 'MESSAGE_NOT_FOUND', 'That message was not found.');
  await cohortFor(req, where.cohortId);
  await community.deleteGroupMessage(req.params.mid);
  realtime.groupDeleted(threadOf(where.groupId), req.params.mid);
  res.status(204).end();
}

/** GET /dietitian/community/reports?status=open|removed|dismissed|all */
async function staffReports(req, res) {
  const status = ['open', 'removed', 'dismissed', 'all'].includes(req.query.status) ? req.query.status : 'open';
  const hostId = req.staff.role === 'admin' ? null : req.user.id;
  const [reports, open] = await Promise.all([community.listReports({ hostId, status }), community.openReportCount({ hostId })]);
  res.json({ reports: reports.map(({ senderId, ...r }) => r), open });
}

/** POST /dietitian/community/reports/:id { action: 'remove' | 'dismiss' }: remove the message, or leave it and close the report. */
async function handleReport(req, res) {
  const r = isUuid(req.params.id) ? await community.getReport(req.params.id) : null;
  if (!r) throw new HttpError(404, 'NOT_FOUND', 'That report was not found.');
  await cohortFor(req, r.cohortId);
  const action = req.body?.action;
  if (action !== 'remove' && action !== 'dismiss') throw new HttpError(400, 'INVALID_VALUE', 'Choose remove or dismiss.');
  if (action === 'remove' && r.messageId) {
    const groupId = await community.deleteGroupMessage(r.messageId);
    if (groupId) realtime.groupDeleted(threadOf(groupId), r.messageId);
  }
  await community.closeReport(r.id, action === 'remove' ? 'removed' : 'dismissed', req.user.id);
  res.json({ ok: true, open: await community.openReportCount({ hostId: req.staff.role === 'admin' ? null : req.user.id }) });
}

/**
 * GET /me/chats → what the member's Chat tab lists: their dietitian (last message, unread) and their
 * communities (how many, unread, the newest message). Opening this marks nothing read.
 */
async function myChats(req, res) {
  const [care, rows] = await Promise.all([coaching.status(req.user.id), community.membershipsOf(req.user.id)]);
  let dietitian = null;
  if (care.status === 'accepted') {
    const [thread, who] = await Promise.all([chat.clientThread(req.user.id, care.dietitianId), members.get(care.dietitianId)]);
    dietitian = {
      name: care.dietitianName || fill(fromRequest(req), 'Your dietitian'),
      image: who?.image ?? null,
      online: realtime.isOnline(care.dietitianId),
      ...(await chat.memberSummary(thread.id)),
    };
  }
  const active = rows.filter((r) => r.status === 'active');
  const lasts = await community.lastMessages(active.map((r) => r.id), req.user.id);
  let newest = null;
  for (const r of active) {
    const last = lasts.get(r.id);
    if (last && (!newest || last.createdAt > newest.last.createdAt)) newest = { last, name: last.group ? `${r.name} · ${last.group}` : r.name };
  }
  res.json({
    coaching: care,
    dietitian,
    community: {
      count: active.length,
      unread: active.reduce((n, r) => n + r.unread, 0),
      invitations: rows.filter((r) => r.status === 'invited').length,
      last: newest?.last ?? null,
      lastIn: newest?.name ?? null,
    },
  });
}

module.exports = { reportMessage, blockWriter, myBlocks, unblockPerson, staffReports, handleReport, myChats, groupChat, sendGroup, deleteMyGroupMessage, staffGroupChat, staffSendGroup, staffDeleteGroupMessage, myChat, sendMine, clientChat, sendToClient, unread, inbox, adminChat, sendToAdmin, staffChats, staffChat, sendToDietitian };
