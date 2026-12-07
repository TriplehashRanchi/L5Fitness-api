const db = require('../services/db');

// ── Phones ────────────────────────────────────────────────────────────────────────────────────

/** Remembers a phone for this member. If the phone was last used by someone else, it moves over. */
async function saveToken({ userId, token, platform, deviceName }) {
  await db.query(
    `insert into push_tokens (token, user_id, platform, device_name) values ($1, $2, $3, $4)
     on conflict (token) do update set user_id = excluded.user_id, platform = excluded.platform,
       device_name = excluded.device_name, last_seen_at = now()`,
    [token, userId, platform, deviceName]
  );
}

/** Only removes the token when it still belongs to this member. */
async function removeToken(userId, token) {
  await db.query('delete from push_tokens where token = $1 and user_id = $2', [token, userId]);
}

async function getPreferences(userId) {
  const { rows } = await db.query('select push_enabled as "pushEnabled" from members where user_id = $1', [userId]);
  return rows[0] ?? { pushEnabled: true };
}

/** The member's reminder settings, as the app shows them. */
async function getReminders(userId) {
  const { rows } = await db.query(
    `select quiet_start as "quietStart", quiet_end as "quietEnd", snooze_until as "snoozeUntil", push_enabled as "pushEnabled"
     from members where user_id = $1`, [userId]);
  return rows[0] ?? { quietStart: null, quietEnd: null, snoozeUntil: null, pushEnabled: true };
}

/** Saves quiet hours (both null = none), a snooze end time (null = none) and the phone's UTC offset. Only what is passed changes. */
async function setReminders(userId, { quietStart, quietEnd, snoozeUntil, utcOffsetMin }) {
  const sets = [];
  const params = [userId];
  const add = (column, value) => { params.push(value); sets.push(`${column} = $${params.length}`); };
  if (quietStart !== undefined) { add('quiet_start', quietStart); add('quiet_end', quietEnd); }
  if (snoozeUntil !== undefined) add('snooze_until', snoozeUntil);
  if (utcOffsetMin !== undefined) add('utc_offset_min', utcOffsetMin);
  if (sets.length) await db.query(`update members set ${sets.join(', ')} where user_id = $1`, params);
}

async function setPushEnabled(userId, enabled) {
  await db.query('update members set push_enabled = $2 where user_id = $1', [userId, enabled]);
}

async function create({ sender, audience, title, body, screen, kind = 'general', userIds }) {
  return db.transaction(async (client) => {
    const { rows } = await client.query(
      `insert into notifications (sender_id, sender_role, sender_name, audience, title, body, screen, kind, recipient_count)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       returning id, audience, title, body, screen, kind, recipient_count as "recipientCount", created_at as "createdAt"`,
      [sender.id, sender.role, sender.name, audience, title, body, screen, kind, userIds.length]
    );
    const notification = rows[0];
    if (userIds.length) {
      await client.query(
        `insert into notification_recipients (notification_id, user_id)
         select $1, unnest($2::text[]) on conflict do nothing`,
        [notification.id, userIds]
      );
    }
    return notification;
  });
}

// The member's own clock in minutes after midnight (the gym's India time until their phone has told us its offset).
const LOCAL_MINUTE = `(((extract(hour from now() at time zone 'UTC') * 60 + extract(minute from now() at time zone 'UTC') + coalesce(m.utc_offset_min, 330))::int % 1440 + 1440) % 1440)`;
const IN_QUIET_HOURS = `(m.quiet_start is not null and m.quiet_end is not null and m.quiet_start <> m.quiet_end and
  case when m.quiet_start < m.quiet_end then ${LOCAL_MINUTE} >= m.quiet_start and ${LOCAL_MINUTE} < m.quiet_end
       else ${LOCAL_MINUTE} >= m.quiet_start or ${LOCAL_MINUTE} < m.quiet_end end)`;

/**
 * The phones and browsers to alert: members who have not muted pushes, are not snoozing, and are not in
 * their quiet hours. Whoever is left out still finds the message in the app's inbox.
 */
async function tokensFor(userIds) {
  if (!userIds.length) return [];
  const { rows } = await db.query(
    `select t.token, t.platform from push_tokens t join members m on m.user_id = t.user_id
     where t.user_id = any($1::text[]) and m.push_enabled
       and (m.snooze_until is null or m.snooze_until <= now()) and not ${IN_QUIET_HOURS}`,
    [userIds]
  );
  return rows;
}

async function recordResult(id, { sent, failed }) {
  await db.query('update notifications set push_sent = $2, push_failed = $3 where id = $1', [id, sent, failed]);
}

// ── A member's inbox ──────────────────────────────────────────────────────────────────────────

async function inbox(userId, { before, limit = 30 }) {
  const { rows } = await db.query(
    `select n.id, n.title, n.body, n.screen, n.kind, n.sender_name as "from", n.sender_role as "fromRole",
            n.created_at as "createdAt", (r.read_at is not null) as read
     from notification_recipients r join notifications n on n.id = r.notification_id
     where r.user_id = $1 and ($2::timestamptz is null or n.created_at < $2::timestamptz)
     order by n.created_at desc limit $3`,
    [userId, before ?? null, limit]
  );
  return rows;
}

async function unreadCount(userId) {
  const { rows } = await db.query(
    'select count(*)::int as n from notification_recipients where user_id = $1 and read_at is null',
    [userId]
  );
  return rows[0].n;
}

/** ids = specific messages, or null for "everything". */
async function markRead(userId, ids) {
  await db.query(
    `update notification_recipients set read_at = now()
     where user_id = $1 and read_at is null and ($2::uuid[] is null or notification_id = any($2::uuid[]))`,
    [userId, ids]
  );
}

module.exports = {
  saveToken, removeToken, getPreferences, setPushEnabled, getReminders, setReminders,
  create, tokensFor, recordResult,
  inbox, unreadCount, markRead,
};
