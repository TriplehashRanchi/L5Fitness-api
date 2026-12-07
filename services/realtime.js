/**
 * Live updates over Socket.IO, on the same port as the API.
 *
 * What it carries: chat. Messages are still SAVED through the normal API (POST /chat …), where
 * sign-in, validation and limits already live; this file only tells the people who have a chat open
 * that something happened, so they do not have to ask again:
 *   chat:message  a new message in a thread
 *   chat:read     one side has now read the thread
 *   chat:typing   the other side is writing
 *   chat:new      a thread you take part in has a new message (for unread badges and the inbox)
 *   chat:presence the other person of an open chat came online or went away
 *
 * Rooms: every socket is in `user:<id>`; the admin is also in `admins`. A thread's room is
 * `thread:<thread id>`, and nobody is in it until they ask (chat:join) and services/chat-access.js
 * says they may. That answer is asked again at least once a minute while they stay, and the room is
 * emptied at once when the admin changes who a member's dietitian is or disables someone.
 *
 * Presence ("online", "last seen") is told only to someone who has a chat with that person open:
 * joining a thread also puts the socket in `presence:<the other person's id>`.
 *
 * One server process is assumed (rooms are kept in memory). To run several, add the Socket.IO
 * Redis adapter and sticky sessions at the load balancer.
 */
const { Server } = require('socket.io');

const auth = require('./firebase-auth');
const adminSession = require('./admin-session');
const access = require('./chat-access');
const members = require('../models/member.model');
const chat = require('../models/chat.model');
const community = require('../models/community.model');

let io = null;

const threadRoom = (threadId) => `thread:${threadId}`;
const userRoom = (userId) => `user:${userId}`;
const presenceRoom = (userId) => `presence:${userId}`;
const ADMINS = 'admins';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A community group's chat is named `cgroup:<group id>`; it has its own room and no "seen" or presence. */
const GROUP_RE = /^cgroup:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * May this person be in that group's chat? The admin: every one; a dietitian: those of communities they host;
 * a member: those of communities they are in.
 */
async function mayJoinGroup(user, groupId) {
  const group = await community.getGroup(groupId);
  if (!group) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'dietitian') return community.isHost(group.cohortId, user.id);
  return (await community.membershipIn(group.cohortId, user.id))?.status === 'active';
}
/** How long a "yes, you may be in this thread" is trusted before it is asked again. */
const ACCESS_TTL_MS = 60_000;

// ── Presence ──────────────────────────────────────────────────────────────────────────────────
// Kept in memory: how many live connections each person has, and when the last one closed.

const connections = new Map();
const lastSeen = new Map();
const goingAway = new Map();
/** A phone that drops and reconnects within this time never shows as "offline" in between. */
const AWAY_GRACE_MS = 6000;

const isOnline = (userId) => (connections.get(userId) ?? 0) > 0 || goingAway.has(userId);
const presenceOf = (userId) => ({ id: userId, online: isOnline(userId), lastSeenAt: isOnline(userId) ? null : lastSeen.get(userId) ?? null });

function arrived(userId) {
  const wasOnline = isOnline(userId);
  clearTimeout(goingAway.get(userId));
  goingAway.delete(userId);
  connections.set(userId, (connections.get(userId) ?? 0) + 1);
  if (!wasOnline) io?.to(presenceRoom(userId)).emit('chat:presence', presenceOf(userId));
}

function left(userId) {
  const n = (connections.get(userId) ?? 1) - 1;
  if (n > 0) return void connections.set(userId, n);
  connections.delete(userId);
  clearTimeout(goingAway.get(userId));
  const timer = setTimeout(() => {
    goingAway.delete(userId);
    if (connections.has(userId)) return;
    lastSeen.set(userId, new Date().toISOString());
    if (lastSeen.size > 20_000) lastSeen.delete(lastSeen.keys().next().value);
    io?.to(presenceRoom(userId)).emit('chat:presence', presenceOf(userId));
  }, AWAY_GRACE_MS);
  timer.unref?.();
  goingAway.set(userId, timer);
}

/** The other person of a thread, seen from someone speaking with `role` in it. */
function peerOf(thread, role) {
  if (thread.kind === 'client') return role === 'member' ? thread.dietitianId : thread.memberId;
  return role === 'admin' ? thread.dietitianId : adminSession.ADMIN_ID;
}

/** Who is connecting? The same tokens as the API: the admin's own, or a Firebase sign-in. */
async function identify(token) {
  const admin = await adminSession.verify(token);
  if (admin) return { id: admin.id, name: admin.name, role: 'admin' };
  const session = await auth.getSession(token);
  if (!session) return null;
  const { role, disabled } = await members.accessOf(session.user.id);
  if (disabled) return null;
  return { id: session.user.id, name: session.user.name, role };
}

/** A small brake per socket: at most `max` of one kind of event per `ms`. */
function allow(socket, kind, max, ms) {
  const now = Date.now();
  const seen = (socket.data.seen ??= {});
  const recent = (seen[kind] ?? []).filter((t) => now - t < ms);
  if (recent.length >= max) return false;
  recent.push(now);
  seen[kind] = recent;
  return true;
}

/**
 * The role this socket speaks with in a thread, or null if it may not be there (it is then put out of
 * the room). The answer is remembered for a minute.
 */
async function roleIn(socket, threadId, { fresh = false } = {}) {
  if (typeof threadId !== 'string' || !UUID_RE.test(threadId)) return null;
  const known = (socket.data.threads ??= new Map());
  const hit = known.get(threadId);
  if (!fresh && hit && Date.now() - hit.at < ACCESS_TTL_MS) return hit.role;
  const thread = await chat.getThread(threadId);
  const role = await access.roleIn(thread, socket.data.user.id);
  if (role) {
    known.set(threadId, { role, at: Date.now(), peerId: peerOf(thread, role) });
  } else {
    if (hit?.peerId) socket.leave(presenceRoom(hit.peerId));
    known.delete(threadId);
    socket.leave(threadRoom(threadId));
  }
  return role;
}

function attach(server) {
  io = new Server(server, {
    // The same rule as the API: open CORS is fine, sign-in is a bearer token and never a cookie.
    cors: { origin: '*' },
    // Chat messages are short; nothing big ever comes in over the socket.
    maxHttpBufferSize: 20_000,
    // A dead connection (a phone that walked out of Wi-Fi) is noticed within about half a minute.
    pingInterval: 20_000,
    pingTimeout: 15_000,
  });

  io.use(async (socket, next) => {
    try {
      const user = await identify(socket.handshake.auth?.token);
      if (!user) return next(new Error('UNAUTHORIZED'));
      socket.data.user = user;
      next();
    } catch (err) {
      console.warn('[realtime] sign-in check failed:', err.message);
      next(new Error('UNAVAILABLE'));
    }
  });

  io.on('connection', (socket) => {
    const { user } = socket.data;
    socket.join(userRoom(user.id));
    if (user.role === 'admin') socket.join(ADMINS);
    arrived(user.id);
    socket.on('disconnect', () => left(user.id));

    // Someone opens a chat. They get in only if the thread is theirs.
    socket.on('chat:join', async (threadId, done) => {
      const reply = typeof done === 'function' ? done : () => {};
      try {
        if (!allow(socket, 'join', 40, 60_000)) return reply({ ok: false });
        const group = typeof threadId === 'string' ? GROUP_RE.exec(threadId) : null;
        if (group) {
          if (!(await mayJoinGroup(user, group[1].toLowerCase()))) return reply({ ok: false });
          socket.join(threadRoom(threadId));
          return reply({ ok: true, role: user.role, peer: null });
        }
        const role = await roleIn(socket, threadId, { fresh: true });
        if (!role) return reply({ ok: false });
        const { peerId } = socket.data.threads.get(threadId);
        socket.join(threadRoom(threadId));
        socket.join(presenceRoom(peerId));
        reply({ ok: true, role, peer: presenceOf(peerId) });
      } catch {
        reply({ ok: false });
      }
    });

    socket.on('chat:leave', (threadId) => {
      if (typeof threadId === 'string' && GROUP_RE.test(threadId)) return void socket.leave(threadRoom(threadId));
      if (typeof threadId !== 'string' || !UUID_RE.test(threadId)) return;
      socket.leave(threadRoom(threadId));
      const peerId = socket.data.threads?.get(threadId)?.peerId;
      socket.data.threads?.delete(threadId);
      // Still told about that person only if another open chat is with them too.
      if (peerId && ![...(socket.data.threads?.values() ?? [])].some((t) => t.peerId === peerId)) socket.leave(presenceRoom(peerId));
    });

    // "I have the chat open and have seen what you wrote."
    socket.on('chat:read', async (payload) => {
      try {
        const threadId = payload?.threadId;
        if (!socket.rooms.has(threadRoom(threadId)) || !allow(socket, 'read', 60, 60_000)) return;
        const role = await roleIn(socket, threadId);
        if (role && (await chat.markRead(threadId, role))) read(threadId, role);
      } catch (err) {
        console.warn('[realtime] chat:read failed:', err.message);
      }
    });

    socket.on('chat:typing', async (payload) => {
      try {
        const threadId = payload?.threadId;
        if (!socket.rooms.has(threadRoom(threadId)) || !allow(socket, 'typing', 40, 60_000)) return;
        const role = await roleIn(socket, threadId);
        if (role) socket.to(threadRoom(threadId)).emit('chat:typing', { threadId, from: role, typing: !!payload?.typing });
      } catch (err) {
        console.warn('[realtime] chat:typing failed:', err.message);
      }
    });
  });

  return io;
}

/**
 * A message was saved. `from` is the role that wrote it ('member', 'dietitian' or 'admin'), `sender` who.
 * The nudge to the other side carries the first words, so an inbox or an alert can show them at once.
 */
function message(thread, saved, from, sender) {
  if (!io) return;
  io.to(threadRoom(thread.id)).emit('chat:message', {
    threadId: thread.id,
    message: { id: saved.id, body: saved.body, createdAt: saved.createdAt, readAt: saved.readAt, clientId: saved.clientId, from },
  });
  // A nudge for the other side's unread badges, wherever in the app they are.
  const nudge = {
    threadId: thread.id, kind: thread.kind, memberId: thread.memberId ?? null, dietitianId: thread.dietitianId,
    from, senderId: sender?.id ?? null, senderName: sender?.name ?? null,
    messageId: saved.id, preview: saved.body.length > 140 ? `${saved.body.slice(0, 137)}…` : saved.body, at: saved.createdAt,
  };
  if (thread.kind === 'client') io.to(userRoom(from === 'member' ? thread.dietitianId : thread.memberId)).emit('chat:new', nudge);
  else io.to(from === 'admin' ? userRoom(thread.dietitianId) : ADMINS).emit('chat:new', nudge);
}

/**
 * A message was saved in a community group's chat. Everyone with it open is told; the sender's own
 * devices get it marked as theirs.
 */
function groupMessage(groupId, senderId, saved) {
  if (!io) return;
  const { mine, ...message } = saved;
  io.to(threadRoom(groupId)).except(userRoom(senderId)).emit('chat:message', { threadId: groupId, message: { ...message, mine: false } });
  io.to(userRoom(senderId)).emit('chat:message', { threadId: groupId, message: { ...message, mine: true } });
}

/** A message was removed from a community group's chat. */
function groupDeleted(groupId, messageId) {
  io?.to(threadRoom(groupId)).emit('chat:deleted', { threadId: groupId, messageId });
}

/** A member left (or was taken out of) a community: their open chats of its groups close and ask again. */
function leaveGroups(memberId, groupIds) {
  if (!io) return;
  for (const id of groupIds ?? []) {
    const threadId = `cgroup:${id}`;
    io.in(userRoom(memberId)).socketsLeave(threadRoom(threadId));
    io.to(userRoom(memberId)).emit('chat:reset', { threadId });
  }
}

/** A group was removed: everyone with it open is told and taken out. */
function closeGroup(groupId) {
  if (!io) return;
  const threadId = `cgroup:${groupId}`;
  io.to(threadRoom(threadId)).emit('chat:reset', { threadId });
  io.in(threadRoom(threadId)).socketsLeave(threadRoom(threadId));
}

/** One side has read the thread up to now. */
function read(threadId, role) {
  io?.to(threadRoom(threadId)).emit('chat:read', { threadId, by: role, at: new Date().toISOString() });
}

/**
 * A member's dietitian changed, or they stopped sharing: everybody is put out of that member's chat
 * rooms. Whoever still belongs there is let back in when their screen asks again (it does so by itself).
 */
async function resetMember(memberId) {
  if (!io) return;
  try {
    for (const id of await chat.threadIdsOfMember(memberId)) {
      for (const socket of await io.in(threadRoom(id)).fetchSockets()) {
        const peerId = socket.data.threads?.get(id)?.peerId;
        if (peerId) socket.leave(presenceRoom(peerId));
        socket.data.threads?.delete(id);
      }
      io.in(threadRoom(id)).emit('chat:reset', { threadId: id });
      io.in(threadRoom(id)).socketsLeave(threadRoom(id));
    }
  } catch (err) {
    console.warn('[realtime] could not reset a member\'s chats:', err.message);
  }
}

/** This person was disabled, demoted or deleted: every live connection of theirs is closed now. */
function kick(userId) {
  io?.in(userRoom(userId)).disconnectSockets(true);
}

/** Sends one event to every device this person has connected right now (the AI coach's answer, as it is written). */
function toUser(userId, event, payload) {
  io?.to(userRoom(userId)).emit(event, payload);
}

/** Stop taking part (used on shutdown). */
const close = () => new Promise((resolve) => (io ? io.close(() => resolve()) : resolve()));

module.exports = { attach, message, groupMessage, groupDeleted, leaveGroups, closeGroup, read, resetMember, kick, close, isOnline, presenceOf, toUser };
