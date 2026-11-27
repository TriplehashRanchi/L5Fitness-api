const db = require('../services/db');

/** What a member may see of a story. */
const PUBLIC = `s.id, s.display_name as name, s.body as text, s.programme_day as "programmeDay",
  (select count(*)::int from story_cheers c where c.story_id = s.id) as cheers, (s.video_key is not null) as "hasVideo"`;

/** A story the admin adds: shown at once, and it takes `day`, even from one already there. */
async function add(adminId, { name, text, programmeDay, videoKey }, day) {
  await db.transaction(async (client) => {
    const { rows } = await client.query(
      `insert into stories (display_name, body, programme_day, status, reviewed_by, reviewed_at, video_key)
       values ($1,$2,$3,'approved',$4,now(),$5) returning id`, [name, text, programmeDay, adminId, videoKey ?? null]);
    await client.query(
      'insert into story_days (day, story_id) values ($1,$2) on conflict (day) do update set story_id = excluded.story_id', [day, rows[0].id]);
  });
}

/** Deletes a story, with its days and cheers. False when there is none. */
async function remove(id) {
  const { rowCount } = await db.query('delete from stories where id = $1', [id]);
  return rowCount === 1;
}

/** Gives `day` its story if it has none yet: the one never put first, or put first longest ago. */
const pick = (day) => db.query(
  `insert into story_days (day, story_id)
   select $1, s.id from stories s where s.status = 'approved'
   order by (select max(day) from story_days d where d.story_id = s.id) asc nulls first, s.reviewed_at, s.id
   limit 1
   on conflict (day) do nothing`, [day]);

/** The stories for Home's row: the day's one first, then the newest. */
async function forHome(day, viewerId, limit = 10) {
  const { rows } = await db.query(
    `select ${PUBLIC},
       exists (select 1 from story_cheers c where c.story_id = s.id and c.member_id = $2) as cheered
     from stories s left join story_days d on d.story_id = s.id and d.day = $1
     where s.status = 'approved'
     order by (d.day is not null) desc, s.reviewed_at desc, s.id
     limit $3`, [day, viewerId, limit]);
  return rows;
}

/** A story's video file: { videoKey } (null when it has none), or null when there is no such story. */
async function file(id) {
  const { rows } = await db.query('select video_key as "videoKey" from stories where id = $1', [id]);
  return rows[0] ?? null;
}

/** True when a story already shows this file. */
const usesVideo = async (key) => (await db.query('select 1 from stories where video_key = $1', [key])).rowCount > 0;

/** A shown story by id. */
async function approved(id) {
  const { rows } = await db.query(`select id, video_key as "videoKey" from stories where id = $1 and status = 'approved'`, [id]);
  return rows[0] ?? null;
}

const cheer = (id, memberId) => db.query('insert into story_cheers (story_id, member_id) values ($1,$2) on conflict do nothing', [id, memberId]);
const uncheer = (id, memberId) => db.query('delete from story_cheers where story_id = $1 and member_id = $2', [id, memberId]);
const cheerCount = async (id) => (await db.query('select count(*)::int n from story_cheers where story_id = $1', [id])).rows[0].n;

/** Every story, newest first, for the console. */
async function all() {
  const { rows } = await db.query(`select ${PUBLIC}, s.created_at as "addedAt" from stories s order by s.created_at desc`);
  return rows;
}

module.exports = { add, remove, pick, forHome, file, usesVideo, approved, cheer, uncheer, cheerCount, all };
