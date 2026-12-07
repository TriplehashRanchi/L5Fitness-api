const db = require('../services/db');

/** `mine`: written by someone in the viewer's role (a member, a dietitian or the admin). */
const COLUMNS = `id, body, created_at as "createdAt", read_at as "readAt", sender_role as "from", client_id as "clientId"`;
const shape = (row, role) => ({ id: row.id, body: row.body, createdAt: row.createdAt, readAt: row.readAt, clientId: row.clientId, mine: row.from === role });

// ── Threads ───────────────────────────────────────────────────────────────────────────────────

const THREAD = `id, kind, member_id as "memberId", dietitian_id as "dietitianId"`;

/** The thread of a member and a dietitian, made the first time it is needed. */
async function clientThread(memberId, dietitianId) {
  const { rows } = await db.query(
    `insert into chat_threads (kind, member_id, dietitian_id) values ('client', $1, $2)
     on conflict (member_id, dietitian_id) where kind = 'client' do update set kind = 'client'
     returning ${THREAD}`, [memberId, dietitianId]);
  return rows[0];
}

/** The thread of a dietitian and the admin. */
async function staffThread(dietitianId) {
  const { rows } = await db.query(
    `insert into chat_threads (kind, dietitian_id) values ('staff', $1)
     on conflict (dietitian_id) where kind = 'staff' do update set kind = 'staff'
     returning ${THREAD}`, [dietitianId]);
  return rows[0];
}

async function getThread(id) {
  const { rows } = await db.query(`select ${THREAD} from chat_threads where id = $1`, [id]);
  return rows[0] ?? null;
}

/** Thread ids a member takes part in (to cut live connections when their dietitian changes). */
async function threadIdsOfMember(memberId) {
  const { rows } = await db.query(`select id from chat_threads where member_id = $1`, [memberId]);
  return rows.map((r) => r.id);
}

// ── Messages ──────────────────────────────────────────────────────────────────────────────────

/**
 * A page of a thread, oldest first.
 *   after:  only messages newer than this time (an open screen catching up)
 *   before: the page of older messages ending AT this time (scrolling back; the app drops the one it has)
 *   neither: the newest page
 * `hasMore` says whether still older messages exist (not given for `after`).
 */
async function list(threadId, role, { after, before, limit = 40 } = {}) {
  if (after) {
    // "From this time on", at the millisecond the app was given: the newest message it has comes back too
    // (the app drops what it already holds), so one written in that same millisecond is never missed.
    const { rows } = await db.query(
      `select ${COLUMNS} from chat_messages
       where thread_id = $1 and date_trunc('milliseconds', created_at) >= $2
       order by created_at limit 200`, [threadId, after]);
    return { messages: rows.map((r) => shape(r, role)) };
  }
  const { rows } = await db.query(
    `select ${COLUMNS} from chat_messages
     where thread_id = $1 and ($2::timestamptz is null or date_trunc('milliseconds', created_at) <= $2)
     order by created_at desc limit $3`, [threadId, before ?? null, limit + 1]);
  const hasMore = rows.length > limit;
  return { messages: rows.slice(0, limit).reverse().map((r) => shape(r, role)), hasMore };
}

/**
 * Saves a message. With a `clientId` the same message sent again (a retry after a lost answer) is not
 * stored twice: the first one comes back, and `fresh` is false.
 */
async function add(threadId, sender, body, clientId) {
  const { rows } = await db.query(
    `insert into chat_messages (thread_id, sender_id, sender_role, body, client_id) values ($1, $2, $3, $4, $5)
     on conflict (sender_id, client_id) where client_id is not null do update set client_id = excluded.client_id
     returning ${COLUMNS}, thread_id as "threadId", (xmax = 0) as fresh`,
    [threadId, sender.id, sender.role, body, clientId ?? null]);
  const row = rows[0];
  // The same id used again in ANOTHER thread is not a retry: refuse it rather than answer with a stranger's message.
  if (row.threadId !== threadId) return null;
  return { message: shape(row, sender.role), from: row.from, fresh: row.fresh };
}

/** The reader has now seen everything the other side wrote. Returns how many were new to them. */
async function markRead(threadId, role) {
  const { rowCount } = await db.query(
    `update chat_messages set read_at = now() where thread_id = $1 and read_at is null and sender_role <> $2`, [threadId, role]);
  return rowCount;
}

/** When the other side last read one of this role's messages (so an open screen can show "seen"). */
async function lastSeen(threadId, role) {
  const { rows } = await db.query(`select max(read_at) as at from chat_messages where thread_id = $1 and sender_role = $2`, [threadId, role]);
  return rows[0]?.at ?? null;
}

/** How many messages this person sent in the last minute (a brake on flooding). */
async function sentLastMinute(senderId) {
  const { rows } = await db.query(
    `select count(*)::int as n from chat_messages where sender_id = $1 and created_at > now() - interval '1 minute'`, [senderId]);
  return rows[0].n;
}

// ── Unread counts and lists ───────────────────────────────────────────────────────────────────

/** For a dietitian: unread messages from each client they have NOW. */
async function unreadFromClients(dietitianId) {
  const { rows } = await db.query(
    `select t.member_id as "memberId", count(*)::int as unread, max(c.created_at) as "lastAt"
     from chat_threads t
     join client_assignments a on a.member_id = t.member_id and a.dietitian_id = t.dietitian_id and a.accepted_at is not null
     join chat_messages c on c.thread_id = t.id and c.sender_role = 'member' and c.read_at is null
     where t.kind = 'client' and t.dietitian_id = $1
     group by t.member_id`, [dietitianId]);
  return rows;
}

/** For a dietitian: unread messages from the admin. */
async function unreadFromAdmin(dietitianId) {
  const { rows } = await db.query(
    `select count(*)::int as n from chat_threads t
     join chat_messages c on c.thread_id = t.id and c.sender_role = 'admin' and c.read_at is null
     where t.kind = 'staff' and t.dietitian_id = $1`, [dietitianId]);
  return rows[0].n;
}

const LAST = `left join lateral (select body, created_at, sender_role from chat_messages where thread_id = t.id order by created_at desc limit 1) l on true`;

/** For a dietitian's inbox: every client they have NOW, with the last thing said and how much is unread. */
async function clientThreads(dietitianId) {
  const { rows } = await db.query(
    `select m.user_id as "memberId", m.name, m.email, m.image, t.id as "threadId",
       l.body as "lastBody", l.created_at as "lastAt", l.sender_role as "lastFrom",
       coalesce(u.n, 0)::int as unread
     from client_assignments a
     join members m on m.user_id = a.member_id and m.role = 'member' and not m.disabled
     join body_profiles b on b.user_id = m.user_id and b.share_with_dietitian
     left join chat_threads t on t.kind = 'client' and t.member_id = a.member_id and t.dietitian_id = a.dietitian_id
     ${LAST}
     left join lateral (select count(*) as n from chat_messages where thread_id = t.id and sender_role = 'member' and read_at is null) u on true
     where a.dietitian_id = $1 and a.accepted_at is not null
     order by coalesce(u.n, 0) desc, l.created_at desc nulls last, lower(m.name) limit 300`, [dietitianId]);
  return rows;
}

/** For a dietitian's inbox: their thread with the admin in one line. */
async function staffSummary(dietitianId) {
  const { rows } = await db.query(
    `select t.id as "threadId", l.body as "lastBody", l.created_at as "lastAt", l.sender_role as "lastFrom",
       (select count(*)::int from chat_messages where thread_id = t.id and sender_role = 'admin' and read_at is null) as unread
     from chat_threads t ${LAST}
     where t.kind = 'staff' and t.dietitian_id = $1`, [dietitianId]);
  return rows[0] ?? { threadId: null, lastBody: null, lastAt: null, lastFrom: null, unread: 0 };
}

/** For the admin: every dietitian, with the last thing said and how much is unread. Busiest first. */
async function staffThreads() {
  const { rows } = await db.query(
    `select d.user_id as "dietitianId", d.name, d.email, d.image, d.disabled,
       l.body as "lastBody", l.created_at as "lastAt", l.sender_role as "lastFrom",
       coalesce(u.n, 0)::int as unread
     from members d
     left join chat_threads t on t.kind = 'staff' and t.dietitian_id = d.user_id
     left join lateral (select body, created_at, sender_role from chat_messages where thread_id = t.id order by created_at desc limit 1) l on true
     left join lateral (select count(*) as n from chat_messages where thread_id = t.id and sender_role = 'dietitian' and read_at is null) u on true
     where d.role = 'dietitian'
     order by coalesce(u.n, 0) desc, l.created_at desc nulls last, d.name limit 300`);
  return rows;
}

/** For a member's list of chats: the last thing said in their thread and how many of the dietitian's messages they have not read. Marks nothing read. */
async function memberSummary(threadId) {
  const { rows } = await db.query(
    `select l.body, l.created_at as "createdAt", l.sender_role as "from",
       (select count(*)::int from chat_messages where thread_id = $1 and sender_role <> 'member' and read_at is null) as unread
     from (select 1) x left join lateral (select body, created_at, sender_role from chat_messages where thread_id = $1 order by created_at desc limit 1) l on true`,
    [threadId]);
  const r = rows[0];
  return { last: r.body ? { body: r.body, createdAt: r.createdAt, mine: r.from === 'member' } : null, unread: r.unread };
}

module.exports = {
  memberSummary,
  clientThread, staffThread, getThread, threadIdsOfMember,
  list, add, markRead, lastSeen, sentLastMinute,
  unreadFromClients, unreadFromAdmin, staffThreads, clientThreads, staffSummary,
};
