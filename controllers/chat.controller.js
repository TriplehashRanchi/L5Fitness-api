/**
 * Chat. Two kinds of conversation, each between exactly two sides:
 *   a member and their own dietitian   (GET/POST /chat, /dietitian/clients/:id/chat)
 *   a dietitian and the admin          (GET/POST /dietitian/admin-chat, /admin/chats/:dietitianId)
 * Who may open which thread is decided in services/chat-access.js, for the API and the live connection alike.
 */
const chat = require('../models/chat.model');
const coaching = require('../models/coaching.model');
const members = require('../models/member.model');
const access = require('../services/chat-access');
const { HttpError } = require('../middleware/errors');
const { fromRequest, fill } = require('../services/language');
const notifyMember = require('../services/notify-member');
const realtime = require('../services/realtime');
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

module.exports = { myChat, sendMine, clientChat, sendToClient, unread, inbox, adminChat, sendToAdmin, staffChats, staffChat, sendToDietitian };
