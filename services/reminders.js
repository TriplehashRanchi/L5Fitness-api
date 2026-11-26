/**
 * Reminds people about booked calls and live sessions about an hour before they start. Runs every ten
 * minutes. Quiet hours and snooze still apply (the message waits in the inbox instead of buzzing).
 */
const sessions = require('../models/session.model');
const notifyMember = require('./notify-member');

const EVERY_MS = 10 * 60_000;
let timer = null;

/** Sends what is due. Returns how many reminders went out. */
async function run() {
  const { calls, sessions: live } = await sessions.dueReminders();
  const { words } = notifyMember;
  for (const c of calls) {
    notifyMember.reminder(c.memberId, words(c.kind === 'video' ? 'Your video call is in about an hour' : 'Your call is in about an hour'), c.startsAt);
    notifyMember.reminder(c.dietitianId, words('A client call is in about an hour'), c.startsAt);
  }
  for (const s of live) notifyMember.reminder(s.memberId, words('Live session soon: {title}', { title: s.title.slice(0, 50) }), s.startsAt);
  return calls.length * 2 + live.length;
}

function start() {
  if (timer) return;
  const go = () => run().catch((err) => console.error('[reminders] run failed:', err.message));
  setTimeout(go, 90_000).unref();
  timer = setInterval(go, EVERY_MS);
  timer.unref();
}

module.exports = { run, start };
