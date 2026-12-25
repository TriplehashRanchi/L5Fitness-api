const db = require('../services/db');

const COLUMNS = `e.id, e.title, e.description, e.image_key as "imageKey", e.starts_on::text as "startsOn", e.ends_on::text as "endsOn",
  e.closed_at as "closedAt", (select count(*)::int from event_members p where p.event_id = e.id) as people`;

/** Every event, newest first, for the console. `$1` is today at the gym. */
async function all(today) {
  const { rows } = await db.query(
    `select ${COLUMNS}, (select count(*)::int from event_entries n where n.event_id = e.id and n.day = $1) as "photosToday",
       (select count(distinct r.upload_id)::int from event_photo_reports r join event_entries n on n.upload_id = r.upload_id
        where n.event_id = e.id and r.status = 'open') as reports
     from events e order by e.starts_on desc, e.created_at desc`, [today]);
  return rows;
}

async function find(id) {
  const { rows } = await db.query(`select ${COLUMNS} from events e where e.id = $1`, [id]);
  return rows[0] ?? null;
}

async function create(adminId, e) {
  const { rows } = await db.query(
    `insert into events (title, description, image_key, starts_on, ends_on, created_by) values ($1,$2,$3,$4,$5,$6) returning id`,
    [e.title, e.description, e.imageKey, e.startsOn, e.endsOn, adminId]);
  return rows[0].id;
}

const update = (id, e) => db.query(
  'update events set title = $2, description = $3, image_key = $4, starts_on = $5, ends_on = $6 where id = $1',
  [id, e.title, e.description, e.imageKey, e.startsOn, e.endsOn]);

/** Ends it today. False when it had already ended. */
async function close(id, today) {
  const { rowCount } = await db.query(
    'update events set closed_at = now(), ends_on = least(ends_on, $2::date) where id = $1 and closed_at is null and ends_on >= $2', [id, today]);
  return rowCount === 1;
}

const remove = (id) => db.query('delete from events where id = $1', [id]);
const usesImage = async (key) => (await db.query('select 1 from events where image_key = $1', [key])).rowCount > 0;

/**
 * What Home shows this member: events that are on, those starting within a week, and for `resultDays` days after
 * the end, the results of the ones they took part in.
 */
async function forMember(memberId, today, resultDays) {
  const { rows } = await db.query(
    `select ${COLUMNS}, (m.member_id is not null) as joined,
       (select count(*)::int from event_entries n where n.event_id = e.id and n.member_id = $1) as "myDays",
       exists (select 1 from event_entries n where n.event_id = e.id and n.member_id = $1 and n.day = $2) as "doneToday"
     from events e left join event_members m on m.event_id = e.id and m.member_id = $1
     where (e.closed_at is null and e.ends_on >= $2 and e.starts_on <= $2::date + 7)
        or (m.member_id is not null and (e.closed_at is not null or e.ends_on < $2) and e.ends_on >= $2::date - $3::int)
     order by e.ends_on, e.created_at`, [memberId, today, resultDays]);
  return rows;
}

const isIn = async (id, memberId) => (await db.query('select 1 from event_members where event_id = $1 and member_id = $2', [id, memberId])).rowCount > 0;
const join = (id, memberId) => db.query('insert into event_members (event_id, member_id) values ($1,$2) on conflict do nothing', [id, memberId]);
const leave = (id, memberId) => db.query('delete from event_members where event_id = $1 and member_id = $2', [id, memberId]);

/** The day's one photo. False when that day already has another; the same photo sent again is fine. */
async function addEntry(id, memberId, day, uploadId) {
  const { rowCount } = await db.query(
    `insert into event_entries (event_id, member_id, day, upload_id) values ($1,$2,$3,$4)
     on conflict (event_id, member_id, day) do update set upload_id = excluded.upload_id where event_entries.upload_id = excluded.upload_id`,
    [id, memberId, day, uploadId]);
  return rowCount === 1;
}

/** A member's photos in an event, newest first. */
async function entries(id, memberId) {
  const { rows } = await db.query(
    `select n.day::text as day, n.upload_id as "uploadId", u.object_key as key from event_entries n join uploads u on u.id = n.upload_id
     where n.event_id = $1 and n.member_id = $2 order by n.day desc`, [id, memberId]);
  return rows;
}

/** How many did it on a day. */
const doneOn = async (id, day) => (await db.query('select count(*)::int as n from event_entries where event_id = $1 and day = $2', [id, day])).rows[0].n;

/** What other members may see someone as: the name they chose for the community, or their first name. */
const PUBLIC_NAME = `coalesce(cp.display_name, nullif(split_part(trim(m.name), ' ', 1), ''))`;

/**
 * Everyone's photos in an event as one member sees them, newest first: without members who hide from leaderboards,
 * members they blocked and photos they reported. `before` is the last photo of the page before. `count` is how many
 * days that member had done with it. A photo is known by its upload: no member ids leave the server.
 */
async function feed(id, viewerId, { before = null, limit }) {
  const { rows } = await db.query(
    `select n.upload_id as id, n.day::text as day, n.created_at as "createdAt", u.object_key as key, n.member_id = $2 as mine,
       ${PUBLIC_NAME} as name, m.image,
       (select count(*)::int from event_entries x where x.event_id = n.event_id and x.member_id = n.member_id and x.day <= n.day) as count
     from event_entries n join uploads u on u.id = n.upload_id join members m on m.user_id = n.member_id
     left join community_profiles cp on cp.member_id = n.member_id
     where n.event_id = $1 and not m.disabled and (n.member_id = $2 or not m.leaderboard_hidden)
       and not exists (select 1 from member_blocks b where b.blocker_id = $2 and b.blocked_id = n.member_id)
       and not exists (select 1 from event_photo_reports r where r.reporter_id = $2 and r.upload_id = n.upload_id)
       and ($3::uuid is null or (n.created_at, n.upload_id) < (select l.created_at, l.upload_id from event_entries l where l.upload_id = $3))
     order by n.created_at desc, n.upload_id desc limit $4`, [id, viewerId, before, limit + 1]);
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
}

/** Whose photo it is, when it is someone else's in an event this member is in. */
async function ownerOf(uploadId, viewerId) {
  const { rows } = await db.query(
    `select n.member_id as id from event_entries n join event_members me on me.event_id = n.event_id and me.member_id = $2
     where n.upload_id = $1 and n.member_id <> $2`, [uploadId, viewerId]);
  return rows[0]?.id ?? null;
}
const report = (uploadId, reporterId, reason) => db.query(
  `insert into event_photo_reports (upload_id, reporter_id, reason) values ($1,$2,$3)
   on conflict (upload_id, reporter_id) do update set reason = excluded.reason`, [uploadId, reporterId, reason]);
const block = (blockerId, blockedId) => db.query('insert into member_blocks (blocker_id, blocked_id) values ($1,$2) on conflict do nothing', [blockerId, blockedId]);

/** Photos in an event with a report the admin has not looked at. */
async function openReports(id) {
  const { rows } = await db.query(
    `select n.upload_id as id, n.member_id as "memberId", n.day::text as day, u.object_key as key, m.name as "fullName", m.email,
       array_agg(distinct r.reason) as reasons, count(*)::int as people
     from event_photo_reports r join event_entries n on n.upload_id = r.upload_id join uploads u on u.id = n.upload_id
       join members m on m.user_id = n.member_id
     where n.event_id = $1 and r.status = 'open'
     group by n.upload_id, n.member_id, n.day, u.object_key, m.name, m.email order by min(r.created_at)`, [id]);
  return rows;
}
const keepPhoto = (id, uploadId) => db.query(
  `update event_photo_reports r set status = 'kept' from event_entries n
   where n.upload_id = r.upload_id and n.event_id = $1 and r.upload_id = $2`, [id, uploadId]);

/** Everyone taking part, with the days each one did. `name` is what other members may see. */
async function people(id) {
  const { rows } = await db.query(
    `select m.user_id as "memberId", m.name as "fullName", m.email, m.image, m.leaderboard_hidden as hidden,
       ${PUBLIC_NAME} as name,
       coalesce(array_agg(n.day::text order by n.day) filter (where n.day is not null), '{}') as days
     from event_members p join members m on m.user_id = p.member_id
     left join community_profiles cp on cp.member_id = m.user_id
     left join event_entries n on n.event_id = p.event_id and n.member_id = p.member_id
     where p.event_id = $1 and not m.disabled
     group by m.user_id, m.name, m.email, m.image, m.leaderboard_hidden, cp.display_name`, [id]);
  return rows;
}

/** Events that are on and not yet announced, marked as announced in the same step so it happens once. */
async function claimStarted(today) {
  const { rows } = await db.query(
    `update events set start_told_at = now() where start_told_at is null and closed_at is null and starts_on <= $1 and ends_on >= $1
     returning id, title, (ends_on - starts_on + 1) as "totalDays"`, [today]);
  return rows;
}
/** The same for events that are over. */
async function claimEnded(today) {
  const { rows } = await db.query(
    `update events set end_told_at = now() where end_told_at is null and (closed_at is not null or ends_on < $1) returning id, title`, [today]);
  return rows;
}

/** Members to tell about a new event: not the ones whose plan is paused for health. */
async function audience() {
  const { rows } = await db.query(
    `select m.user_id as id from members m where m.role = 'member' and not m.disabled
       and not exists (select 1 from health_pauses h where h.member_id = m.user_id and h.status <> 'resumed')`);
  return rows.map((r) => r.id);
}

module.exports = { all, find, create, update, close, remove, usesImage, forMember, isIn, join, leave, addEntry, entries, doneOn, feed, ownerOf, report, block, openReports, keepPhoto, people, claimStarted, claimEnded, audience };
