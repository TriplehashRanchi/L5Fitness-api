/**
 * Safe retries for requests that create something (a meal, a drink of water, a weigh-in...).
 *
 * The phone sends an `Idempotency-Key` header (a UUID it made itself). The first request with a key does its
 * work and the server remembers the answer; the same key again gets that answer back, without saving a second
 * copy. This is what lets the app keep logging while offline and send everything later without duplicates.
 *
 *   no header            the request works as it always did
 *   same key, same route the saved answer is replayed (header `Idempotent-Replay: true`)
 *   same key, running    409 IN_PROGRESS: the first attempt has not finished; try again in a moment
 *   same key, other route 422 KEY_REUSED
 *
 * Only successful answers are kept: a request that failed can be sent again with the same key.
 */
const db = require('../services/db');
const { HttpError } = require('./errors');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function claim(userId, key, route) {
  const inserted = await db.query(
    'insert into idempotency_keys (user_id, key, route) values ($1, $2, $3) on conflict do nothing returning key',
    [userId, key, route]
  );
  if (inserted.rowCount) return { state: 'new' };
  const { rows } = await db.query('select route, status, response from idempotency_keys where user_id = $1 and key = $2', [userId, key]);
  const found = rows[0];
  if (!found) return claim(userId, key, route); // removed between the two statements: try once more
  if (found.route !== route) return { state: 'other' };
  if (found.status == null) return { state: 'busy' };
  return { state: 'done', status: found.status, body: found.response };
}

const release = (userId, key) => db.query('delete from idempotency_keys where user_id = $1 and key = $2 and status is null', [userId, key]);
const finish = (userId, key, status, body) =>
  db.query('update idempotency_keys set status = $3, response = $4::jsonb where user_id = $1 and key = $2', [userId, key, status, JSON.stringify(body ?? null)]);

async function idempotent(req, res, next) {
  const key = req.get('idempotency-key');
  if (!key) return next();
  if (!UUID_RE.test(key)) throw new HttpError(400, 'INVALID_KEY', 'The idempotency key must be a UUID.');
  const route = `${req.method} ${req.baseUrl}${req.path}`;
  const userId = req.user.id;

  const claimed = await claim(userId, key, route);
  if (claimed.state === 'other') throw new HttpError(422, 'KEY_REUSED', 'That key was already used for something else.');
  if (claimed.state === 'busy') throw new HttpError(409, 'IN_PROGRESS', 'This request is still being processed. Try again in a moment.');
  if (claimed.state === 'done') {
    res.set('Idempotent-Replay', 'true');
    return res.status(claimed.status).json(claimed.body);
  }

  // First time: let the request run, and keep the answer when it succeeds.
  let kept = false;
  const send = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      kept = true;
      finish(userId, key, res.statusCode, body).catch((err) => console.warn('[idempotency] could not keep an answer:', err.message)).finally(() => send(body));
      return res;
    }
    return send(body);
  };
  // A failure (or a dropped connection) frees the key so the same request can be sent again.
  res.on('close', () => {
    if (!kept) release(userId, key).catch(() => {});
  });
  next();
}

module.exports = { idempotent, UUID_RE };
