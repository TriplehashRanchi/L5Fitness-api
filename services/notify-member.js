/**
 * Every notification is sent from here, by itself, when something happens: nobody writes them by hand.
 * To a member: a dietitian was assigned, the diet plan, exercise plan or targets changed.
 * To a dietitian: the admin assigned them clients. Either way: a new chat message. Never throws.
 *
 * Each one is written in the receiving person's saved language (services/language.js): the inbox and the phone
 * alert. Alerts to browsers are the web console's, which is in English. Names, message previews and titles
 * typed by people go in as they were typed.
 */
const notifications = require('../models/notification.model');
const push = require('./push');
const webPush = require('./web-push');
const healthPause = require('../models/health-pause.model');
const languages = require('../models/language.model');
const { fill } = require('./language');

// One alert per person and kind in this time, so adding 10 meals in a row sends one alert, not ten.
const QUIET_MS = 30 * 60_000;
const lastPing = new Map();

/** True the first time in a while for this key; false while it is still quiet time. */
function due(key) {
  const now = Date.now();
  if (now - (lastPing.get(key) ?? 0) < QUIET_MS) return false;
  lastPing.set(key, now);
  if (lastPing.size > 5000) lastPing.delete(lastPing.keys().next().value);
  return true;
}

/** A sentence with blanks, written once the reader's language is known. `title` and `body` may also be plain typed text. */
const words = (english, vars) => ({ english, vars });

/** The database's limits (db/migrations/009_notifications.sql), counted in characters. */
const LIMITS = { title: 60, body: 240 };
const length = (text) => [...text].length;
const cut = (text, max) => (length(text) > max ? `${[...text].slice(0, max - 1).join('')}…` : text);

/**
 * The text in `lang`, no longer than `max`. A translation is often longer than the English, so a long name or
 * title inside it is shortened first, which keeps the end of the sentence.
 */
function write(lang, text, max) {
  if (typeof text === 'string') return cut(text, max);
  const out = fill(lang, text.english, text.vars);
  const typed = ['name', 'title'].find((key) => typeof text.vars?.[key] === 'string');
  const over = length(out) - max;
  if (over <= 0 || !typed) return cut(out, max);
  const room = Math.max(8, length(text.vars[typed]) - over);
  return cut(fill(lang, text.english, { ...text.vars, [typed]: cut(text.vars[typed], room) }), max);
}

/** The reader's language. If it cannot be read, the alert still goes out, in English. */
async function readerLanguage(userId) {
  try {
    return await languages.languageOf(userId);
  } catch (err) {
    console.warn('[notify] could not read the language:', err.message);
    return 'en';
  }
}

async function tell(userId, { title, body, screen, kind = 'general', sender }) {
  try {
    const lang = await readerLanguage(userId);
    const inLanguage = (l) => ({ title: write(l, title, LIMITS.title), body: write(l, body, LIMITS.body) });
    const mine = inLanguage(lang);
    const from = typeof sender.name === 'string' ? sender : { ...sender, name: write(lang, sender.name, LIMITS.title) };
    const notification = await notifications.create({ sender: from, audience: 'user', ...mine, screen, kind, userIds: [userId] });
    const devices = await notifications.tokensFor([userId]);
    const data = { notificationId: notification.id, screen, kind };
    const phones = devices.filter((d) => d.platform !== 'web').map((d) => d.token);
    const browsers = devices.filter((d) => d.platform === 'web').map((d) => d.token);
    const [a, b] = await Promise.all([
      push.sendToTokens(phones, { ...mine, data }),
      webPush.sendToTokens(browsers, { ...inLanguage('en'), data }),
    ]);
    await notifications.recordResult(notification.id, { sent: a.sent + b.sent, failed: a.failed + b.failed });
  } catch (err) {
    console.warn('[notify] could not tell member:', err.message);
  }
}

/**
 * A plan reminder (diet, exercise, targets). Not sent while the member's plan is paused for illness, injury or a
 * clinician's restriction, and a held-back one does not use up the quiet time. Messages, assignments and the
 * pause notices themselves always go through.
 */
async function planNudge(memberId, kind, message) {
  try {
    if (await healthPause.active(memberId)) return;
  } catch (err) {
    console.warn('[notify] could not check pause:', err.message);
  }
  if (due(`${kind}:${memberId}`)) await tell(memberId, message);
}

/** Fire and forget: never slows or fails the request that triggered it. */
const assigned = (memberId, dietitianName, actor) =>
  void tell(memberId, {
    title: words('Your dietitian is ready'),
    body: words('{name} will now send your diet and exercise plans.', { name: dietitianName || ((lang) => fill(lang, 'Your dietitian')) }),
    screen: 'home', kind: 'care',
    sender: actor.role === 'admin' ? fromAdmin(actor) : { id: actor.id, role: actor.role, name: actor.name },
  });

const fromDietitian = (dietitian) => ({ id: dietitian.id, role: 'dietitian', name: dietitian.name || words('Your dietitian') });
const fromAdmin = (admin) => ({ id: admin.id, role: 'admin', name: words('Admin') });
const fromClient = (member) => ({ id: member.id, role: 'member', name: member.name || words('A client') });
const fromGym = (id) => ({ id, role: 'admin', name: 'L5 Fitness' });

/** A person's name as a blank in a title (kept to 40 characters), or the translated word for who they are. */
const named = (person, otherwise) => (person.name ? person.name.slice(0, 40) : (lang) => fill(lang, otherwise));

/** The dietitian added or copied meals. */
function dietUpdated(memberId, dietitian) {
  void planNudge(memberId, 'diet', {
    title: words('Your diet plan was updated'),
    body: words('Your dietitian added new meals. Open the app to see your plan.'),
    // Home shows the day's meals; the member's Diet tab is now their chat.
    screen: 'home', kind: 'meals',
    sender: fromDietitian(dietitian),
  });
}

/**
 * L5 Coach wrote the member's plan: `kind` 'month' (a new month) or 'update' (rewritten after a change), or
 * 'day' (today only). `summary` is the planner's own line, already in the member's language. Not sent while
 * the plan is paused, like other plan reminders.
 */
const AI_PLAN_TITLES = { month: 'Your plan for the month is ready', update: 'Your plan was updated', day: 'Your plan for today is ready' };
function aiPlanReady(memberId, summary, kind = 'day') {
  void planNudge(memberId, 'ai-plan', {
    title: words(AI_PLAN_TITLES[kind] ?? AI_PLAN_TITLES.day),
    body: summary || words('Open the app to see today\'s meals and workout.'),
    screen: 'home', kind: 'plan',
    sender: { id: 'l5-coach', role: 'admin', name: 'L5 Coach' },
  });
}

/** To a member, in the morning: today's plan is lighter because yesterday went over (services/calories.js). */
function lighterDay(memberId, { over, kcal }) {
  void planNudge(memberId, 'lighter-day', {
    title: words('Today is a lighter day'),
    body: words('Yesterday was about {over} kcal over. Today’s meals add up to {kcal} kcal, and your workout is ready too.', { over, kcal }),
    screen: 'home', kind: 'plan',
    sender: { id: 'l5-coach', role: 'admin', name: 'L5 Coach' },
  });
}

/** The dietitian saved an exercise plan for a day. */
function trainingUpdated(memberId, dietitian, title) {
  void planNudge(memberId, 'training', {
    title: words('New exercise plan'),
    body: title
      ? words('"{title}" is ready for you. Open the app to start it.', { title: title.slice(0, 80) })
      : words('A workout is ready for you. Open the app to start it.'),
    screen: 'home', kind: 'workout',
    sender: fromDietitian(dietitian),
  });
}

/** The dietitian changed the daily targets (water, steps, calories…). */
function targetsUpdated(memberId, dietitian) {
  void planNudge(memberId, 'targets', {
    title: words('Your daily targets changed'),
    body: words('Your dietitian set new targets for you. Open the app to see them.'),
    screen: 'home', kind: 'plan',
    sender: fromDietitian(dietitian),
  });
}

/** To a dietitian: the admin gave them clients. `name` is used when it is one person. */
function clientsAssigned(dietitianId, count, name, admin) {
  if (!count) return;
  void tell(dietitianId, {
    title: count === 1 ? words('New client') : words('{count} new clients', { count }),
    body: count > 1
      ? words('{count} clients were assigned to you. You can set their plans now.', { count })
      : name
        ? words('{name} was assigned to you. You can set their plan now.', { name })
        : words('A new client was assigned to you. You can set their plan now.'),
    screen: 'home', kind: 'care',
    sender: fromAdmin(admin),
  });
}

const preview = (text) => (text.length > 120 ? `${text.slice(0, 117)}…` : text);

// A chat alert at most once every two minutes per thread and direction: the first message of a burst
// tells them, the rest are waiting in the chat when they open it.
const CHAT_QUIET_MS = 2 * 60_000;
const lastChatPing = new Map();
function chatDue(key) {
  const now = Date.now();
  if (now - (lastChatPing.get(key) ?? 0) < CHAT_QUIET_MS) return false;
  lastChatPing.set(key, now);
  if (lastChatPing.size > 5000) lastChatPing.delete(lastChatPing.keys().next().value);
  return true;
}

/** To a member: their dietitian wrote in the chat. Opens the Diet tab, which is the chat. */
function chatFromDietitian(memberId, dietitian, text) {
  if (!chatDue(`to-member:${memberId}`)) return;
  void tell(memberId, {
    title: words('{name} sent a message', { name: named(dietitian, 'Your dietitian') }),
    body: preview(text),
    screen: 'diet', kind: 'message',
    sender: fromDietitian(dietitian),
  });
}

/** To a dietitian: the admin wrote to them. */
function chatFromAdmin(dietitianId, admin, text) {
  if (!chatDue(`admin-to:${dietitianId}`)) return;
  void tell(dietitianId, { title: words('The admin sent a message'), body: preview(text), screen: 'diet', kind: 'message', sender: fromAdmin(admin) });
}

/** To a dietitian: one of their clients wrote in the chat. */
function chatFromMember(dietitianId, member, text) {
  if (!dietitianId || !chatDue(`to-dietitian:${member.id}`)) return;
  void tell(dietitianId, {
    title: words('{name} sent a message', { name: named(member, 'A client') }),
    body: preview(text),
    screen: 'diet', kind: 'message',
    sender: fromClient(member),
  });
}

const REASON_WORDS = { illness: 'illness', injury: 'an injury', clinician: "a clinician's advice", other: 'a break' };

/** To a dietitian: a client paused their plan. */
function pauseStarted(dietitianId, member, reason) {
  void tell(dietitianId, {
    title: words('{name} paused their plan', { name: named(member, 'A client') }),
    body: words('Because of {reason}. Their reminders are off until you confirm a restart.', { reason: (lang) => fill(lang, REASON_WORDS[reason] ?? 'a break') }),
    screen: 'home', kind: 'care',
    sender: fromClient(member),
  });
}

/** To a dietitian: a paused client says they feel ready. */
function restartRequested(dietitianId, member) {
  void tell(dietitianId, {
    title: words('{name} is ready to restart', { name: named(member, 'A client') }),
    body: words('Check how they are, then confirm the restart in their profile.'),
    screen: 'home', kind: 'care',
    sender: fromClient(member),
  });
}

/** To a member: their dietitian paused the plan. */
function pausedByStaff(memberId, staff) {
  void tell(memberId, {
    title: words('Your plan is paused'),
    body: words('Rest and recover. Your reminders are off. Your dietitian will tell you when to restart.'),
    screen: 'home', kind: 'care',
    sender: fromDietitian(staff),
  });
}

/** To a member: the review is done and the plan runs again. */
function resumed(memberId, staff) {
  void tell(memberId, {
    title: words('Welcome back'),
    body: words('Your dietitian restarted your plan. Take it easy and build up slowly.'),
    screen: 'home', kind: 'care',
    sender: fromDietitian(staff),
  });
}

/** To a dietitian: the rules engine opened new cases for their clients. One message however many. */
function casesOpened(dietitianId, count) {
  if (!count) return;
  void tell(dietitianId, {
    title: count === 1 ? words('A client needs you') : words('{count} clients need you', { count }),
    body: words('Open Cases in the console to see who to get in touch with, and why.'),
    screen: 'home', kind: 'care',
    sender: fromGym('rules'),
  });
}

/** To a member: a gentle check-in from the rules engine. Not sent while their plan is paused. */
function checkIn(memberId, trigger) {
  void planNudge(memberId, `checkin-${trigger}`, {
    title: words(trigger === 'no_first_action' ? 'Ready when you are' : 'How is the plan going?'),
    body: words(trigger === 'no_first_action'
      ? 'Start small: log a glass of water or a meal photo. Your dietitian is here to help.'
      : 'No pressure. If the plan feels like too much, tell your dietitian and they will make it easier.'),
    screen: 'home', kind: 'checkin',
    sender: fromGym('rules'),
  });
}

/** To a dietitian: a client asked to cancel their membership. */
function cancelRequested(dietitianId, member) {
  void tell(dietitianId, {
    title: words('{name} asked to cancel', { name: named(member, 'A client') }),
    body: words('Talk to them first: find out why, and whether a pause or a lighter plan would help. The admin confirms the cancellation.'),
    screen: 'home', kind: 'care',
    sender: fromClient(member),
  });
}

/** A date and time at the gym, written the way the reader's language writes dates. */
const when = (iso) => (lang) => new Date(iso).toLocaleString(`${lang}-IN`, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });

/** To a dietitian: a client booked one of their call times. */
function callBooked(dietitianId, member, startsAt) {
  void tell(dietitianId, { title: words('{name} booked a call', { name: named(member, 'A client') }), body: words('{when} (India time).', { when: when(startsAt) }), screen: 'home', kind: 'session', sender: fromClient(member) });
}
/** To a dietitian: a client gave a booked call back, so the time is open again. */
function callGivenBack(dietitianId, member, startsAt) {
  void tell(dietitianId, { title: words('{name} cancelled a call', { name: named(member, 'A client') }), body: words('{when} is open again.', { when: when(startsAt) }), screen: 'home', kind: 'session', sender: fromClient(member) });
}
/** To a member: their dietitian cancelled a booked call. */
function callCancelled(memberId, staff, startsAt) {
  void tell(memberId, { title: words('Your call was cancelled'), body: words('{when}. Open the app to book another time, or message your dietitian.', { when: when(startsAt) }), screen: 'home', kind: 'session', sender: fromDietitian(staff) });
}
/** To everyone with a place: the live session was cancelled. */
function liveCancelled(memberId, title, startsAt) {
  void tell(memberId, { title: words('A live session was cancelled'), body: words('"{title}" on {when} is not happening.', { title: String(title).slice(0, 60), when: when(startsAt) }), screen: 'home', kind: 'session', sender: fromGym('sessions') });
}
/** An hour before: a call (to the member and their dietitian) or a live session (to everyone with a place). `title` is made with `words`. */
function reminder(userId, title, startsAt) {
  void tell(userId, { title, body: words('Starts at {when} (India time).', { when: when(startsAt) }), screen: 'home', kind: 'session', sender: fromGym('sessions') });
}


// ── Leaderboard ───────────────────────────────────────────────────────────────────────────────

/** Monday, to a member who scored last week: where they finished (`name` is their community, or the app). */
function leaderboardWeek(memberId, { rank, count, name, points }) {
  void tell(memberId, {
    title: words(rank <= 3 ? 'You made the top 3 last week!' : "Last week's leaderboard"),
    body: words('You finished #{rank} of {count} in {name} with {points} points. A new week starts now.', { rank, count, name: String(name).slice(0, 40), points }),
    screen: 'home', kind: 'leaderboard', sender: fromGym('leaderboard'),
  });
}

// ── Events ────────────────────────────────────────────────────────────────────────────────────

// Kind 'general': apps from before events do not know another one. Home shows the event.

/** To a member: an event is on. */
function eventStarted(memberId, { title, totalDays }) {
  void tell(memberId, {
    title: words('New event: {title}', { title }),
    body: words("Join it from Home and add one photo a day. Days: {count}.", { count: totalDays }),
    screen: 'home', kind: 'general', sender: fromGym('events'),
  });
}

/** To someone who took part: it is over. `rank` is missing for a member who hides, or who did no day. */
function eventEnded(memberId, { title, rank, days }) {
  void tell(memberId, {
    title: words('The event results are out'),
    body: rank
      ? words('You finished #{rank} in {title}. Days done: {count}.', { rank, title, count: days })
      : words('See who did the most days in {title}.', { title }),
    screen: 'home', kind: 'general', sender: fromGym('events'),
  });
}

// ── Communities ───────────────────────────────────────────────────────────────────────────────

/** To a member: staff invited them to a community. Opens the Chat tab, where Community lists it. */
function communityInvited(memberId, communityName) {
  void tell(memberId, {
    title: words('You are invited to a community'),
    body: words('Join {name} to chat and take on missions together.', { name: communityName.slice(0, 60) }),
    screen: 'diet', kind: 'general', sender: fromGym('community'),
  });
}

/** To a member: their request to join was approved. */
function communityApproved(memberId, communityName) {
  void tell(memberId, {
    title: words('You are in!'),
    body: words('Your request to join {name} was approved. Say hello to the group.', { name: communityName.slice(0, 60) }),
    screen: 'diet', kind: 'general', sender: fromGym('community'),
  });
}

/** To a host dietitian: a member asked to join their community. At most one alert per community in a while. */
function communityRequest(hostId, communityName, member) {
  if (!due(`community-request:${hostId}:${communityName}`)) return;
  void tell(hostId, {
    title: words('New request to join {name}', { name: communityName.slice(0, 40) }),
    body: words('{name} asked to join. Approve or decline in Community groups.', { name: named(member, 'A member') }),
    screen: 'diet', kind: 'general', sender: fromGym('community'),
  });
}

module.exports = {
  eventStarted, eventEnded,
  communityInvited, communityApproved, communityRequest,
  words,
  callBooked, callGivenBack, callCancelled, liveCancelled, reminder, leaderboardWeek,
  cancelRequested,
  casesOpened, checkIn,
  pauseStarted, restartRequested, pausedByStaff, resumed, assigned, aiPlanReady, lighterDay, dietUpdated, trainingUpdated, targetsUpdated, clientsAssigned, chatFromDietitian, chatFromMember, chatFromAdmin };
