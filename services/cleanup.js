/**
 * Tidies what nobody needs any more, so storage and the database do not fill up with leftovers:
 *   - photos that were never finished uploading (a day old), and photos nobody used (three days old: not on a
 *     meal, not in an event and not in a prize claim). The file and its record both go.
 *   - saved answers for safe retries (a week old)
 * Runs every six hours. A photo that cannot be removed from storage is left, and tried again next time.
 */
const db = require('./db');
const storage = require('./storage');

const EVERY_MS = 6 * 3_600_000;
let timer = null;

/** Removes the leftovers. Returns { uploads, keys }: how many photos and retry keys were cleared. */
async function run() {
  const { rows: stale } = await db.query(
    `select u.id, u.object_key as key from uploads u
     where (u.status = 'pending' and u.created_at < now() - interval '1 day')
        or (u.status = 'ready' and u.created_at < now() - interval '3 days'
            and not exists (select 1 from meals m where m.upload_id = u.id)
            and not exists (select 1 from event_entries n where n.upload_id = u.id)
            and not exists (select 1 from challenge_claims c where u.id in (c.body_before_id, c.body_after_id, c.scale_before_id, c.scale_after_id)))
     limit 500`
  );
  let uploads = 0;
  for (const u of stale) {
    try {
      await storage.remove(u.key);
    } catch (err) {
      console.warn('[cleanup] could not remove a stored file, will try again:', err.message);
      continue;
    }
    await db.query('delete from uploads where id = $1', [u.id]);
    uploads += 1;
  }
  const keys = await db.query(`delete from idempotency_keys where created_at < now() - interval '7 days'`);
  return { uploads, keys: keys.rowCount };
}

function start() {
  if (timer) return;
  const go = () => run().then((r) => (r.uploads || r.keys ? console.log(`[cleanup] removed ${r.uploads} unused photo(s) and ${r.keys} old retry key(s)`) : null)).catch((err) => console.error('[cleanup] failed:', err.message));
  setTimeout(go, 120_000).unref();
  timer = setInterval(go, EVERY_MS);
  timer.unref();
}

module.exports = { run, start };
