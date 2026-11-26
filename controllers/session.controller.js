/**
 * Booked calls with a dietitian, and live group sessions.
 *
 * A dietitian offers times; their own clients book one (at least two hours ahead, two at a time) and can
 * give it back with the same notice. Live sessions have a join link that only people with a place can see.
 */
const sessions = require('../models/session.model');
const coaching = require('../models/coaching.model');
const community = require('../models/community.model');
const consents = require('../models/consent.model');
const notifyMember = require('../services/notify-member');
const { record } = require('../middleware/audit');
const { HttpError } = require('../middleware/errors');
const { isUuid } = require('./validate');

const text = (value, max, name) => {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(400, 'INVALID_VALUE', `"${name}" must be text.`);
  const t = value.trim();
  if (t.length > max) throw new HttpError(400, 'TEXT_TOO_LONG', `Keep "${name}" under ${max} characters.`);
  return t || null;
};

/** A moment in the future (within `maxDays`), as an ISO time. */
function readFuture(value, name, maxDays) {
  const t = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(t)) throw new HttpError(400, 'INVALID_DATE', `"${name}" is not a date and time.`);
  if (t < Date.now() + 15 * 60_000) throw new HttpError(400, 'INVALID_DATE', 'Choose a time that has not passed yet.');
  if (t > Date.now() + maxDays * 86_400_000) throw new HttpError(400, 'INVALID_DATE', `Choose a time within the next ${maxDays} days.`);
  return new Date(t).toISOString();
}

// ── Calls: the member ─────────────────────────────────────────────────────────────────────────

/** GET /me/calls → their booked calls, and their dietitian's open times */
async function myCalls(req, res) {
  const care = await coaching.status(req.user.id);
  const dietitianId = care.status === 'accepted' ? care.dietitianId : null;
  const found = await sessions.forMember(req.user.id, dietitianId);
  const recording = await consents.current(req.user.id);
  res.json({ dietitianName: dietitianId ? care.dietitianName : null, ...found, recordingAllowed: recording.call_recording?.granted === true, noticeHours: sessions.BOOK_NOTICE_HOURS, maxBooked: sessions.MAX_BOOKED });
}

/** POST /me/calls/:id/book */
async function book(req, res) {
  const care = await coaching.status(req.user.id);
  if (care.status !== 'accepted' || !care.dietitianId) throw new HttpError(409, 'NO_DIETITIAN', 'You can book a call once a dietitian is looking after you.');
  if (!isUuid(req.params.id)) throw new HttpError(404, 'NOT_FOUND', 'That time was not found.');
  const slot = await sessions.book(req.params.id, req.user.id, care.dietitianId);
  if (slot.error === 'TOO_MANY') throw new HttpError(409, 'TOO_MANY', `You can have ${sessions.MAX_BOOKED} calls booked at once. Cancel one first.`);
  if (slot.error === 'UNAVAILABLE') throw new HttpError(409, 'UNAVAILABLE', 'That time is no longer available. Pick another.');
  notifyMember.callBooked(care.dietitianId, { id: req.user.id, name: req.user.name }, slot.startsAt);
  return myCalls(req, res);
}

/** POST /me/calls/:id/cancel */
async function cancelMine(req, res) {
  const gone = isUuid(req.params.id) ? await sessions.cancelByMember(req.params.id, req.user.id) : null;
  if (!gone) throw new HttpError(409, 'TOO_LATE', `A call can only be given back at least ${sessions.BOOK_NOTICE_HOURS} hours before it starts. Message your dietitian instead.`);
  notifyMember.callGivenBack(gone.dietitianId, { id: req.user.id, name: req.user.name }, gone.startsAt);
  return myCalls(req, res);
}

// ── Calls: staff ──────────────────────────────────────────────────────────────────────────────

/** GET /dietitian/calls → their times (the admin sees everyone's) */
async function staffCalls(req, res) {
  res.json({ slots: await sessions.forDietitian(req.staff.role === 'admin' ? null : req.user.id) });
}

/** POST /dietitian/calls { times: [ISO...], durationMin?, kind?, joinNote? } */
async function offerTimes(req, res) {
  if (req.staff.role !== 'dietitian') throw new HttpError(403, 'FORBIDDEN', 'Calls are offered by a dietitian for their own clients.');
  const b = req.body ?? {};
  if (!Array.isArray(b.times) || b.times.length < 1 || b.times.length > 30) throw new HttpError(400, 'INVALID_VALUE', 'Offer 1 to 30 times at once.');
  const times = [...new Set(b.times.map((t) => readFuture(t, 'time', 60)))];
  const durationMin = b.durationMin == null ? 20 : b.durationMin;
  if (!Number.isInteger(durationMin) || durationMin < 10 || durationMin > 120) throw new HttpError(400, 'INVALID_NUMBER', 'A call lasts 10 to 120 minutes.');
  const kind = b.kind ?? 'call';
  if (!['call', 'video'].includes(kind)) throw new HttpError(400, 'INVALID_VALUE', 'Choose a phone call or a video call.');
  const added = await sessions.offer(req.user.id, times, { durationMin, kind, joinNote: text(b.joinNote, 300, 'joinNote') });
  res.status(201).json({ added, slots: await sessions.forDietitian(req.user.id) });
}

async function ownSlot(req) {
  const slot = isUuid(req.params.id) ? await sessions.get(req.params.id) : null;
  if (!slot || (req.staff.role !== 'admin' && slot.dietitianId !== req.user.id)) throw new HttpError(404, 'NOT_FOUND', 'That time was not found.');
  return slot;
}

/** DELETE /dietitian/calls/:id → take the time away (a booked client is told) */
async function withdraw(req, res) {
  const slot = await ownSlot(req);
  await sessions.withdraw(slot.id);
  if (slot.status === 'booked' && slot.memberId) {
    notifyMember.callCancelled(slot.memberId, { id: req.user.id, name: req.user.name }, slot.startsAt);
    record(req, slot.memberId, 'DELETE call', { always: true });
  }
  res.json({ slots: await sessions.forDietitian(req.staff.role === 'admin' ? null : req.user.id) });
}

/** POST /dietitian/calls/:id/done → the call took place */
async function done(req, res) {
  const slot = await ownSlot(req);
  if (!(await sessions.markDone(slot.id))) throw new HttpError(409, 'NOT_BOOKED', 'Only a booked call can be marked as done.');
  if (slot.memberId) record(req, slot.memberId, 'POST call/done', { always: true });
  res.json({ slots: await sessions.forDietitian(req.staff.role === 'admin' ? null : req.user.id) });
}

// ── Live sessions ─────────────────────────────────────────────────────────────────────────────

/** GET /me/live */
async function myLive(req, res) {
  const mem = await community.membership(req.user.id);
  res.json({ sessions: await sessions.liveForMember(req.user.id, mem?.cohort.id ?? null) });
}

async function liveFor(req) {
  const found = isUuid(req.params.id) ? await sessions.getLive(req.params.id) : null;
  if (!found || found.status !== 'scheduled') throw new HttpError(404, 'NOT_FOUND', 'That session was not found.');
  const mem = await community.membership(req.user.id);
  if (found.cohortId && found.cohortId !== mem?.cohort.id) throw new HttpError(404, 'NOT_FOUND', 'That session was not found.');
  return found;
}

/** POST /me/live/:id/rsvp */
async function rsvp(req, res) {
  await liveFor(req);
  if ((await sessions.rsvp(req.params.id, req.user.id)) === 'FULL') throw new HttpError(409, 'FULL', 'That session is full.');
  return myLive(req, res);
}

/** DELETE /me/live/:id/rsvp */
async function unrsvp(req, res) {
  await liveFor(req);
  await sessions.unrsvp(req.params.id, req.user.id);
  return myLive(req, res);
}

function readLive(b) {
  const title = typeof b?.title === 'string' ? b.title.trim() : '';
  if (title.length < 1 || title.length > 80) throw new HttpError(400, 'INVALID_NAME', 'Give the session a title of up to 80 characters.');
  const durationMin = b.durationMin == null ? 45 : b.durationMin;
  if (!Number.isInteger(durationMin) || durationMin < 10 || durationMin > 240) throw new HttpError(400, 'INVALID_NUMBER', 'A session lasts 10 to 240 minutes.');
  let joinUrl = text(b.joinUrl, 300, 'joinUrl');
  if (joinUrl && !/^https:\/\/[^\s]+$/i.test(joinUrl)) throw new HttpError(400, 'INVALID_VALUE', 'The join link must start with https://');
  if (b.capacity != null && b.capacity !== '' && (!Number.isInteger(b.capacity) || b.capacity < 1 || b.capacity > 10_000)) throw new HttpError(400, 'INVALID_NUMBER', 'The number of places is a whole number above zero, or empty.');
  if (b.cohortId && !isUuid(b.cohortId)) throw new HttpError(400, 'INVALID_VALUE', 'Choose a group, or leave it open to everyone.');
  return { title, description: text(b.description, 400, 'description'), startsAt: readFuture(b.startsAt, 'startsAt', 180), durationMin, joinUrl, cohortId: b.cohortId || null, capacity: b.capacity === '' ? null : b.capacity ?? null };
}

/** GET /dietitian/live → sessions (the admin sees everyone's) */
async function staffLive(req, res) {
  res.json({ sessions: await sessions.liveForStaff(req.staff.role === 'admin' ? null : req.user.id) });
}

/** POST /dietitian/live */
async function createLive(req, res) {
  const made = await sessions.createLive(req.user.id, readLive(req.body));
  res.status(201).json({ session: made, sessions: await sessions.liveForStaff(req.staff.role === 'admin' ? null : req.user.id) });
}

/** DELETE /dietitian/live/:id → cancel it; everyone with a place is told */
async function cancelLive(req, res) {
  const found = isUuid(req.params.id) ? await sessions.getLive(req.params.id) : null;
  if (!found || (req.staff.role !== 'admin' && found.hostId !== req.user.id)) throw new HttpError(404, 'NOT_FOUND', 'That session was not found.');
  const ended = await sessions.cancelLive(found.id);
  if (!ended) throw new HttpError(409, 'ALREADY_CANCELLED', 'That session is already cancelled.');
  for (const memberId of ended.people) notifyMember.liveCancelled(memberId, ended.title, ended.startsAt);
  res.json({ sessions: await sessions.liveForStaff(req.staff.role === 'admin' ? null : req.user.id) });
}

module.exports = { myCalls, book, cancelMine, staffCalls, offerTimes, withdraw, done, myLive, rsvp, unrsvp, staffLive, createLive, cancelLive, readFuture };
