/**
 * Writes the access log: every time staff read or change one member's data, who, whom and what.
 * It runs after the request has been allowed and only records requests that succeeded.
 * Reads of the same thing by the same person within five minutes count once (a screen that reloads
 * itself must not fill the log); changes are always recorded.
 */
const accessLog = require('../models/access-log.model');

const QUIET_MS = 5 * 60_000;
const lastSeen = new Map();

function quiet(key) {
  const now = Date.now();
  if (now - (lastSeen.get(key) ?? 0) < QUIET_MS) return true;
  lastSeen.set(key, now);
  if (lastSeen.size > 5000) lastSeen.delete(lastSeen.keys().next().value);
  return false;
}

/** Records one access. Never throws and never slows the request. */
function record(req, memberId, action, { always = false } = {}) {
  const role = req.staff?.role;
  if (!role || !req.user?.id) return;
  if (!always && quiet(`${req.user.id}|${memberId}|${action}`)) return;
  accessLog.add({ actorId: req.user.id, actorRole: role, memberId, action }).catch((err) => console.warn('[audit] could not write the access log:', err.message));
}

/** Middleware for routes with a member's id in `:id`, mounted where req.staff is already set. */
function auditMember(prefix) {
  return (req, res, next) => {
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      const rest = req.path === '/' ? '' : req.path.replace(/\/$/, '');
      const write = req.method !== 'GET';
      record(req, req.params.id, `${req.method} ${prefix}${rest}`, { always: write });
    });
    next();
  };
}

module.exports = { auditMember, record };
