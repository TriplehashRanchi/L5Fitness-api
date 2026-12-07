/** Booked one-to-one calls and live group sessions. */
const db = require('../services/db');

/** A member cannot book or cancel a call closer than this to its start. */
const BOOK_NOTICE_HOURS = 2;
/** At most this many future calls booked at once. */
const MAX_BOOKED = 2;

// ── One-to-one calls ──────────────────────────────────────────────────────────────────────────

const SLOT = `s.id, s.starts_at as "startsAt", s.duration_min as "durationMin", s.kind, s.status, s.dietitian_id as "dietitianId", s.member_id as "memberId"`;

/** A dietitian offers times. Times already offered are skipped. Returns how many were added. */
async function offer(dietitianId, times, { durationMin, kind, joinNote }) {
  let added = 0;
  for (const startsAt of times) {
    const { rowCount } = await db.query(
      `insert into appointment_slots (dietitian_id, starts_at, duration_min, kind, join_note) values ($1,$2,$3,$4,$5) on conflict (dietitian_id, starts_at) do nothing`,
      [dietitianId, startsAt, durationMin, kind, joinNote]
    );
    added += rowCount;
  }
  return added;
}

/** A dietitian's own times from today on (and the last week), with who booked each. `all` is for the admin. */
async function forDietitian(dietitianId) {
  const { rows } = await db.query(
    `select ${SLOT}, s.join_note as "joinNote", m.name as "memberName", d.name as "dietitianName",
            coalesce((select c.granted from consents c where c.member_id = s.member_id and c.purpose = 'call_recording' order by c.id desc limit 1), false) as "recordingAllowed"
     from appointment_slots s left join members m on m.user_id = s.member_id left join members d on d.user_id = s.dietitian_id
     where ($1::text is null or s.dietitian_id = $1) and s.starts_at > now() - interval '7 days' order by s.starts_at`,
    [dietitianId]
  );
  return rows;
}

/** What a member sees: their own booked calls (with how to join), and their dietitian's open times in the next two weeks. */
async function forMember(memberId, dietitianId) {
  const [booked, open] = await Promise.all([
    db.query(
      `select ${SLOT}, s.join_note as "joinNote", d.name as "dietitianName" from appointment_slots s join members d on d.user_id = s.dietitian_id
       where s.member_id = $1 and s.status = 'booked' and s.starts_at > now() - interval '1 hour' order by s.starts_at`, [memberId]),
    dietitianId
      ? db.query(
          `select ${SLOT} from appointment_slots s where s.dietitian_id = $1 and s.status = 'open'
             and s.starts_at > now() + make_interval(hours => $2) and s.starts_at < now() + interval '14 days' order by s.starts_at`, [dietitianId, BOOK_NOTICE_HOURS])
      : { rows: [] },
  ]);
  return { booked: booked.rows, open: open.rows };
}

/** Books an open time of the member's own dietitian. Returns the slot, or { error }. */
async function book(slotId, memberId, dietitianId) {
  return db.transaction(async (client) => {
    const { rows: count } = await client.query(`select count(*)::int n from appointment_slots where member_id = $1 and status = 'booked' and starts_at > now()`, [memberId]);
    if (count[0].n >= MAX_BOOKED) return { error: 'TOO_MANY' };
    const { rows } = await client.query(
      `update appointment_slots set status = 'booked', member_id = $2, booked_at = now()
       where id = $1 and status = 'open' and dietitian_id = $3 and starts_at > now() + make_interval(hours => $4) returning id`,
      [slotId, memberId, dietitianId, BOOK_NOTICE_HOURS]
    );
    if (!rows[0]) return { error: 'UNAVAILABLE' };
    return (await client.query(`select ${SLOT}, s.join_note as "joinNote" from appointment_slots s where s.id = $1`, [slotId])).rows[0];
  });
}

/** The member gives the time back (it becomes open again), if there is still notice. Returns the slot or null. */
async function cancelByMember(slotId, memberId) {
  const { rows } = await db.query(
    `update appointment_slots set status = 'open', member_id = null, booked_at = null, reminded_at = null
     where id = $1 and member_id = $2 and status = 'booked' and starts_at > now() + make_interval(hours => $3) returning dietitian_id as "dietitianId", starts_at as "startsAt"`,
    [slotId, memberId, BOOK_NOTICE_HOURS]
  );
  return rows[0] ?? null;
}

async function get(slotId) {
  const { rows } = await db.query(`select ${SLOT}, s.join_note as "joinNote" from appointment_slots s where s.id = $1`, [slotId]);
  return rows[0] ?? null;
}

/** The dietitian takes a time away. A booked one is marked cancelled (the member is told); an open one just goes. */
async function withdraw(slotId) {
  const slot = await get(slotId);
  if (!slot) return null;
  if (slot.status === 'booked') await db.query(`update appointment_slots set status = 'cancelled' where id = $1`, [slotId]);
  else if (slot.status === 'open') await db.query("delete from appointment_slots where id = $1 and status = 'open'", [slotId]);
  return slot;
}

async function markDone(slotId) {
  const { rowCount } = await db.query(`update appointment_slots set status = 'done' where id = $1 and status = 'booked'`, [slotId]);
  return rowCount > 0;
}

// ── Live sessions ─────────────────────────────────────────────────────────────────────────────

const LIVE = `l.id, l.title, l.description, l.starts_at as "startsAt", l.duration_min as "durationMin", l.cohort_id as "cohortId", l.capacity, l.status,
  h.name as "hostName", (select count(*)::int from live_rsvps r where r.session_id = l.id) as going`;

async function createLive(hostId, s) {
  const { rows } = await db.query(
    `insert into live_sessions (title, description, starts_at, duration_min, host_id, join_url, cohort_id, capacity) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [s.title, s.description, s.startsAt, s.durationMin, hostId, s.joinUrl, s.cohortId, s.capacity]
  );
  return getLive(rows[0].id);
}

async function getLive(id) {
  const { rows } = await db.query(`select ${LIVE}, l.join_url as "joinUrl", l.host_id as "hostId" from live_sessions l left join members h on h.user_id = l.host_id where l.id = $1`, [id]);
  return rows[0] ?? null;
}

/** Sessions the member may go to (open to everyone, or for one of their communities), from an hour ago on. The link only comes with a place. */
async function liveForMember(memberId, cohortIds) {
  const { rows } = await db.query(
    `select ${LIVE}, (r.member_id is not null) as going_me, l.join_url as "joinUrl"
     from live_sessions l left join members h on h.user_id = l.host_id left join live_rsvps r on r.session_id = l.id and r.member_id = $1
     where l.status = 'scheduled' and l.starts_at > now() - interval '1 hour' and l.starts_at < now() + interval '60 days'
       and (l.cohort_id is null or l.cohort_id = any($2::uuid[])) order by l.starts_at`,
    [memberId, cohortIds]
  );
  return rows.map(({ going_me: goingMe, joinUrl, ...s }) => ({ ...s, rsvp: goingMe, joinUrl: goingMe ? joinUrl : null, full: s.capacity != null && s.going >= s.capacity && !goingMe }));
}

/** Takes a place. Returns 'FULL' when there is none left. */
async function rsvp(sessionId, memberId) {
  return db.transaction(async (client) => {
    const { rows } = await client.query('select capacity, (select count(*)::int from live_rsvps where session_id = $1) as going from live_sessions where id = $1 for update', [sessionId]);
    if (rows[0].capacity != null && rows[0].going >= rows[0].capacity) {
      const mine = await client.query('select 1 from live_rsvps where session_id = $1 and member_id = $2', [sessionId, memberId]);
      if (!mine.rows[0]) return 'FULL';
    }
    await client.query('insert into live_rsvps (session_id, member_id) values ($1, $2) on conflict do nothing', [sessionId, memberId]);
    return null;
  });
}
async function unrsvp(sessionId, memberId) {
  await db.query('delete from live_rsvps where session_id = $1 and member_id = $2', [sessionId, memberId]);
}

/** For staff: upcoming (and the last week's) sessions, all of them or just a host's. */
async function liveForStaff(hostId) {
  const { rows } = await db.query(
    `select ${LIVE}, l.join_url as "joinUrl", c.name as "cohortName" from live_sessions l left join members h on h.user_id = l.host_id left join cohorts c on c.id = l.cohort_id
     where ($1::text is null or l.host_id = $1) and l.starts_at > now() - interval '7 days' order by l.starts_at`,
    [hostId]
  );
  return rows;
}

/** Cancels a session. Returns the people who had a place, so they can be told. */
async function cancelLive(id) {
  const { rows } = await db.query(`update live_sessions set status = 'cancelled' where id = $1 and status = 'scheduled' returning title, starts_at as "startsAt"`, [id]);
  if (!rows[0]) return null;
  const going = await db.query('select member_id as "memberId" from live_rsvps where session_id = $1', [id]);
  return { ...rows[0], people: going.rows.map((r) => r.memberId) };
}

// ── Reminders ─────────────────────────────────────────────────────────────────────────────────

/** Calls and sessions starting in 30 to 90 minutes that have not been reminded about yet. Marks them, and returns who to tell. */
async function dueReminders() {
  const calls = await db.query(
    `update appointment_slots set reminded_at = now() where status = 'booked' and reminded_at is null
       and starts_at between now() + interval '30 minutes' and now() + interval '90 minutes'
     returning member_id as "memberId", dietitian_id as "dietitianId", starts_at as "startsAt", kind`);
  const sessions = await db.query(
    `with due as (update live_sessions set reminded_at = now() where status = 'scheduled' and reminded_at is null
        and starts_at between now() + interval '30 minutes' and now() + interval '90 minutes' returning id, title, starts_at)
     select d.title, d.starts_at as "startsAt", r.member_id as "memberId" from due d join live_rsvps r on r.session_id = d.id`);
  return { calls: calls.rows, sessions: sessions.rows };
}

module.exports = {
  BOOK_NOTICE_HOURS, MAX_BOOKED,
  offer, forDietitian, forMember, book, cancelByMember, get, withdraw, markDone,
  createLive, getLive, liveForMember, rsvp, unrsvp, liveForStaff, cancelLive, dueReminders,
};
