/**
 * Privacy tools for the member: what they agreed to, a copy of everything stored about them, and (for
 * the admin) the log of who looked at member data.
 */
const db = require('../services/db');
const consents = require('../models/consent.model');
const accessLog = require('../models/access-log.model');
const { HttpError } = require('../middleware/errors');

// ── Consent ───────────────────────────────────────────────────────────────────────────────────

/** GET /me/consents → { version, consents: { purpose: { granted, at, version } | null } } */
async function myConsents(req, res) {
  res.json({ version: consents.VERSION, consents: await consents.current(req.user.id) });
}

/** PUT /me/consents { purpose, granted }: saying yes or taking it back. Every change is kept in the history. */
async function setConsent(req, res) {
  const { purpose, granted } = req.body ?? {};
  if (!consents.PURPOSES.includes(purpose)) throw new HttpError(400, 'INVALID_VALUE', 'Choose what you are agreeing to.');
  if (typeof granted !== 'boolean') throw new HttpError(400, 'INVALID_VALUE', 'Say yes or no.');
  const now = await consents.current(req.user.id);
  // Saving the same answer again is not a change.
  if (now[purpose]?.granted !== granted) await consents.set(req.user.id, purpose, granted);
  // Taking back the community consent removes them from every community and leaderboard at once.
  if (purpose === 'community' && !granted) {
    const community = require('../models/community.model');
    const left = await community.leaveAll(req.user.id);
    require('../services/realtime').leaveGroups(req.user.id, await community.groupIdsOf(left));
  }
  res.json({ version: consents.VERSION, consents: await consents.current(req.user.id) });
}

// ── Export ────────────────────────────────────────────────────────────────────────────────────

// What is stored about a member, as [name in the file, table, the column holding the member's id, newest-first ordering].
const SECTIONS = [
  ['profile', 'body_profiles', 'user_id', null],
  ['weights', 'weight_logs', 'user_id', 'local_day desc, created_at desc'],
  ['meals', 'meals', 'user_id', 'eaten_at desc'],
  ['water', 'water_logs', 'user_id', 'local_day desc'],
  ['steps', 'step_logs', 'user_id', 'local_day desc'],
  ['workouts', 'workout_logs', 'user_id', 'local_day desc'],
  ['classBookings', 'class_bookings', 'user_id', 'class_date desc'],
  ['dietPlan', 'diet_items', 'member_id', 'plan_day desc'],
  ['dietTicks', 'diet_completions', 'member_id', null],
  ['targets', 'client_targets', 'member_id', null],
  ['pauses', 'health_pauses', 'member_id', 'started_at desc'],
  ['measurements', 'measurements', 'member_id', 'local_day desc'],
  ['checkins', 'daily_checkins', 'member_id', 'local_day desc'],
  ['coachNotes', 'ai_member_notes', 'member_id', 'created_at desc'],
  ['weeklyActions', 'weekly_actions', 'member_id', 'week_start desc'],
  ['weeklyReviews', 'weekly_reviews', 'member_id', 'week_start desc'],
  ['community', 'cohort_members', 'member_id', 'created_at desc'],
  ['communityName', 'community_profiles', 'member_id', null],
  ['communityMessages', 'cohort_messages', 'member_id', 'created_at desc'],
  ['badges', 'badges', 'member_id', 'earned_at desc'],
  ['points', 'member_points', 'member_id', 'day desc'],
  ['events', 'event_members', 'member_id', 'joined_at desc'],
  ['eventDays', 'event_entries', 'member_id', 'day desc'],
  ['story', 'stories', 'member_id', null],
  ['storyCheers', 'story_cheers', 'member_id', 'created_at desc'],
  ['calls', 'appointment_slots', 'member_id', 'starts_at desc'],
  ['family', 'family_members', 'member_id', 'joined_at desc'],
  ['consents', 'consents', 'member_id', 'id desc'],
  ['challenge', 'challenge_entries', 'member_id', 'created_at desc'],
];
const cooldown = new Map();
const COOLDOWN_MS = 30_000;

/** GET /me/export: everything stored about the member, as one JSON document. */
async function exportMine(req, res) {
  const id = req.user.id;
  if (Date.now() - (cooldown.get(id) ?? 0) < COOLDOWN_MS)
    throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Your data was just prepared. Wait a minute and try again.');
  cooldown.set(id, Date.now());
  if (cooldown.size > 5000) cooldown.delete(cooldown.keys().next().value);

  const out = { format: 'l5fitness-export-1', exportedAt: new Date().toISOString() };
  const who = await db.query('select name, email, created_at as "joinedAt" from members where user_id = $1', [id]);
  out.account = who.rows[0] ?? null;
  for (const [name, table, column, order] of SECTIONS) {
    const { rows } = await db.query(`select * from ${table} where ${column} = $1${order ? ` order by ${order}` : ''} limit 20000`, [id]);
    out[name] = rows;
  }
  // The prize claim holds the member's own bank or UPI details; photos are listed by name, not included.
  // The conversation with their dietitian(s): every thread that belongs to this member.
  out.messages = (await db.query(
    `select m.id, m.sender_role as "from", m.body, m.created_at as "sentAt", m.read_at as "readAt"
     from chat_messages m join chat_threads t on t.id = m.thread_id where t.kind = 'client' and t.member_id = $1
     order by m.created_at limit 20000`, [id])).rows;
  out.prizeClaims = (await db.query('select * from challenge_claims where member_id = $1', [id])).rows;
  out.files = (await db.query('select id, object_key as "name", created_at as "uploadedAt" from uploads where user_id = $1', [id])).rows;
  res.set('Cache-Control', 'no-store');
  res.json(out);
}

// ── Access log (admin) ────────────────────────────────────────────────────────────────────────

/** GET /admin/access-log?member=&actor=&before=&limit= */
async function accessLogList(req, res) {
  const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  const text = (v) => (typeof v === 'string' && v && v.length <= 128 ? v : undefined);
  const before = /^\d{1,18}$/.test(String(req.query.before ?? '')) ? String(req.query.before) : undefined;
  const entries = await accessLog.list({ memberId: text(req.query.member), actorId: text(req.query.actor), before, limit });
  res.json({ entries, next: entries.length === limit ? entries[entries.length - 1].id : null });
}

module.exports = { myConsents, setConsent, exportMine, accessLogList };
