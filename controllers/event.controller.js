/**
 * Events the admin starts ("Eat a salad every day" for 3 months). Members join from Home and add one photo
 * a day; when it is over, those who took part see who did it on the most days.
 *
 * Photos go through POST /uploads like meal photos. Everyone who joined sees each other's photos, day by day, and
 * can report a photo or block its member. The standings open only once the event is over.
 */
const crypto = require('node:crypto');

const events = require('../models/event.model');
const { REPORT_REASONS } = require('../models/community.model');
const uploads = require('../models/upload.model');
const service = require('../services/events');
const progress = require('../services/progress');
const storage = require('../services/storage');
const { HttpError } = require('../middleware/errors');
const { isUuid, readDay, addDays } = require('./validate');

/** How long the results stay on Home. */
const RESULT_DAYS = 14;
const FEED_PAGE = 20;
const MAX_DAYS = 366;
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_IMAGE = 5 * 1024 * 1024;
const IMAGE_KEY_RE = /^events\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;

async function load(id) {
  const event = isUuid(id) ? await events.find(id) : null;
  if (!event) throw new HttpError(404, 'NOT_FOUND', 'That event was not found.');
  return event;
}

const view = async ({ imageKey, closedAt, ...e }, today) => ({
  ...e, ...service.stateOf({ ...e, closedAt }, today), image: imageKey ? await storage.signDownload(imageKey) : null,
});
const photos = (rows) => Promise.all(rows.map(async (r) => ({ day: r.day, url: await storage.signDownload(r.key) })));

// ── Members ───────────────────────────────────────────────────────────────────────────────────

/** GET /me/events: what Home shows. */
async function mine(req, res) {
  const today = await progress.gymToday();
  const rows = await events.forMember(req.user.id, today, RESULT_DAYS);
  res.json({ events: await Promise.all(rows.map((e) => view(e, today))) });
}

async function detailFor(memberId, id) {
  const today = await progress.gymToday();
  const [event, joined, own, doneBy] = await Promise.all([load(id), events.isIn(id, memberId), events.entries(id, memberId), events.doneOn(id, today)]);
  const shown = await view(event, today);
  const board = shown.status === 'ended' ? await service.publicBoard(id) : null;
  return {
    event: { ...shown, joined, myDays: own.length, doneToday: own.some((e) => e.day === today), peopleToday: doneBy },
    entries: await photos(own),
    // No member ids leave the server.
    results: board && board.map((r) => ({ rank: r.rank, name: r.name, image: r.image ?? null, days: r.days, streak: r.streak, you: r.memberId === memberId })),
  };
}

/** GET /me/events/:id */
async function detail(req, res) {
  if (!isUuid(req.params.id)) throw new HttpError(404, 'NOT_FOUND', 'That event was not found.');
  res.json(await detailFor(req.user.id, req.params.id));
}

/** GET /me/events/:id/feed?before=: everyone's photos, for those who joined (after the end too). */
async function feed(req, res) {
  const { id } = await load(req.params.id);
  if (!(await events.isIn(id, req.user.id))) throw new HttpError(409, 'NOT_JOINED', 'Join this event first.');
  const { rows, hasMore } = await events.feed(id, req.user.id, { before: isUuid(req.query.before) ? req.query.before : null, limit: FEED_PAGE });
  res.set('Cache-Control', 'no-store');
  res.json({ today: await progress.gymToday(), photos: await Promise.all(rows.map(async ({ key, ...p }) => ({ ...p, url: await storage.signDownload(key) }))), hasMore });
}

/** The member behind someone else's photo in an event the one asking is in. */
async function othersPhoto(req) {
  const owner = isUuid(req.params.pid) ? await events.ownerOf(req.params.pid, req.user.id) : null;
  if (!owner) throw new HttpError(404, 'NOT_FOUND', 'That photo was not found.');
  return owner;
}
/** POST /me/events/photos/:pid/report { reason }: hides it from the one reporting; the admin looks at it. */
async function reportPhoto(req, res) {
  await othersPhoto(req);
  if (!REPORT_REASONS.includes(req.body?.reason)) throw new HttpError(400, 'INVALID_VALUE', 'Choose a reason for the report.');
  await events.report(req.params.pid, req.user.id, req.body.reason);
  res.status(201).json({ ok: true });
}
/** POST /me/events/photos/:pid/block: the same block as in community chats. */
async function blockOwner(req, res) {
  await events.block(req.user.id, await othersPhoto(req));
  res.status(201).json({ ok: true });
}

async function notEnded(id) {
  const event = await load(id);
  const today = await progress.gymToday();
  const { status } = service.stateOf(event, today);
  if (status === 'ended') throw new HttpError(409, 'EVENT_ENDED', 'This event has ended.');
  return { today, status };
}

/** POST /me/events/:id/join */
async function join(req, res) {
  await notEnded(req.params.id);
  await events.join(req.params.id, req.user.id);
  res.json(await detailFor(req.user.id, req.params.id));
}

/** DELETE /me/events/:id/join: out of it, with the days they did. */
async function leave(req, res) {
  await notEnded(req.params.id);
  await events.leave(req.params.id, req.user.id);
  res.json(await detailFor(req.user.id, req.params.id));
}

/** POST /me/events/:id/entry { uploadId }: today's photo: one a day, and it stays. */
async function addEntry(req, res) {
  const { today, status } = await notEnded(req.params.id);
  if (status === 'upcoming') throw new HttpError(409, 'EVENT_NOT_STARTED', 'This event has not started yet.');
  if (!(await events.isIn(req.params.id, req.user.id))) throw new HttpError(409, 'NOT_JOINED', 'Join this event first.');
  const upload = isUuid(req.body?.uploadId) ? await uploads.findForUser(req.body.uploadId, req.user.id) : null;
  if (upload?.status !== 'ready') throw new HttpError(400, 'INVALID_VALUE', 'Add the event photo again.');
  let added;
  try {
    added = await events.addEntry(req.params.id, req.user.id, today, upload.id);
  } catch (err) {
    // The same upload was already used for another day or event.
    if (err.code === '23505') throw new HttpError(400, 'INVALID_VALUE', 'Add the event photo again.');
    throw err;
  }
  if (!added) throw new HttpError(409, 'ALREADY_ADDED', "You have already added today's photo.");
  res.json(await detailFor(req.user.id, req.params.id));
}

// ── Admin ─────────────────────────────────────────────────────────────────────────────────────

/** GET /admin/events */
async function list(req, res) {
  const today = await progress.gymToday();
  res.json({ today, events: await Promise.all((await events.all(today)).map((e) => view(e, today))) });
}

/** GET /admin/events/:id: the event and everyone in it, best first (hidden members too: only the admin sees this). */
async function adminDetail(req, res) {
  const event = await load(req.params.id);
  const [people, reported] = await Promise.all([events.people(event.id), events.openReports(event.id)]);
  res.json({
    event: await view(event, await progress.gymToday()), people: service.rank(people),
    reports: await Promise.all(reported.map(async ({ key, ...r }) => ({ ...r, url: await storage.signDownload(key) }))),
  });
}

/** POST /admin/events/:id/photos/:pid/keep: a reported photo that is fine. (removeEntry takes one away.) */
async function keepPhoto(req, res) {
  const event = await load(req.params.id);
  if (!isUuid(req.params.pid)) throw new HttpError(404, 'NOT_FOUND', 'That photo was not found.');
  await events.keepPhoto(event.id, req.params.pid);
  res.status(204).end();
}

/** POST /admin/events/image { contentType, size }: where to upload an event's picture. */
async function startImageUpload(req, res) {
  const contentType = typeof req.body?.contentType === 'string' ? req.body.contentType.toLowerCase() : '';
  const extension = IMAGE_TYPES[contentType];
  if (!extension) throw new HttpError(400, 'UNSUPPORTED_TYPE', 'Only JPG, PNG or WebP pictures can be uploaded.');
  const size = req.body?.size;
  if (!Number.isInteger(size) || size <= 0) throw new HttpError(400, 'INVALID_SIZE', 'File size is missing.');
  if (size > MAX_IMAGE) throw new HttpError(413, 'FILE_TOO_LARGE', 'The picture is larger than 5 MB.');
  const key = `events/${crypto.randomUUID()}.${extension}`;
  res.status(201).json({ key, uploadUrl: await storage.signUpload(key, { contentType, size }), headers: { 'Content-Type': contentType } });
}

/** The picture's key: undefined keeps the one it has, null takes it away, a new key must have arrived in storage. */
async function readImage(key, old) {
  if (key === undefined) return old ?? null;
  if (key === null) return null;
  if (typeof key !== 'string' || !IMAGE_KEY_RE.test(key)) throw new HttpError(400, 'INVALID_VALUE', 'Choose the picture again.');
  const stored = await storage.stat(key);
  if (!stored) throw new HttpError(409, 'NOT_UPLOADED', 'The picture has not been uploaded yet.');
  if (stored.size > MAX_IMAGE) throw new HttpError(413, 'FILE_TOO_LARGE', 'The picture is larger than 5 MB.');
  return key;
}
/** Best effort: a stray file is harmless. */
async function dropImage(key) {
  if (key && !(await events.usesImage(key))) await storage.remove(key).catch((e) => console.error('[events] picture not removed:', e.message));
}

async function read(body, today, old) {
  const title = typeof body?.title === 'string' ? body.title.trim().replace(/\s+/g, ' ') : '';
  if ([...title].length < 3 || [...title].length > 40) throw new HttpError(400, 'INVALID_VALUE', 'Give the event a name of 3 to 40 characters.');
  const description = typeof body?.description === 'string' ? body.description.trim() : '';
  if ([...description].length > 500) throw new HttpError(400, 'INVALID_VALUE', 'Keep the description under 500 characters.');
  const startsOn = readDay(body?.startsOn, 'startsOn');
  const endsOn = readDay(body?.endsOn, 'endsOn');
  const begun = old && old.startsOn <= today;
  if (begun && startsOn !== old.startsOn) throw new HttpError(400, 'INVALID_DATE', 'The event has started, so its first day cannot change.');
  if (!begun && startsOn < today) throw new HttpError(400, 'INVALID_DATE', 'The first day cannot be in the past.');
  if (endsOn < startsOn || endsOn < today) throw new HttpError(400, 'INVALID_DATE', 'The last day must be today or later, and not before the first day.');
  if (endsOn > addDays(startsOn, MAX_DAYS - 1)) throw new HttpError(400, 'INVALID_DATE', 'An event can run for a year at most.');
  return { title, description, startsOn, endsOn, imageKey: await readImage(body?.imageKey, old?.imageKey) };
}

/** POST /admin/events { title, description, startsOn, endsOn, imageKey? } */
async function create(req, res) {
  const id = await events.create(req.user.id, await read(req.body, await progress.gymToday()));
  service.runSoon();
  res.status(201).json({ id });
}

/** PUT /admin/events/:id: while it has not ended. */
async function update(req, res) {
  const old = await load(req.params.id);
  const { today } = await notEnded(old.id);
  const next = await read(req.body, today, old);
  await events.update(old.id, next);
  if (old.imageKey !== next.imageKey) await dropImage(old.imageKey);
  service.runSoon();
  res.json({ id: old.id });
}

/** POST /admin/events/:id/end: ends it now and shows the results. */
async function end(req, res) {
  const event = await load(req.params.id);
  const { today, status } = await notEnded(event.id);
  if (status === 'upcoming') throw new HttpError(409, 'EVENT_NOT_STARTED', 'This event has not started yet. Delete it instead.');
  await events.close(event.id, today);
  service.runSoon();
  res.json({ id: event.id });
}

/** DELETE /admin/events/:id: with everyone's days in it (the photos go with the next cleanup). */
async function remove(req, res) {
  const event = await load(req.params.id);
  await events.remove(event.id);
  await dropImage(event.imageKey);
  res.status(204).end();
}

/** GET /admin/members/:id/events/:eid: one member's photos in an event (under /members, so the look is logged). */
async function memberEntries(req, res) {
  await load(req.params.eid);
  res.set('Cache-Control', 'no-store');
  res.json({ entries: await photos(await events.entries(req.params.eid, req.params.id)) });
}

/** DELETE /admin/members/:id/events/:eid/entries/:day: a photo that does not count. That day is no longer done. */
async function removeEntry(req, res) {
  await load(req.params.eid);
  const day = readDay(req.params.day, 'day');
  const entry = (await events.entries(req.params.eid, req.params.id)).find((e) => e.day === day);
  if (!entry) throw new HttpError(404, 'NOT_FOUND', 'That photo was not found.');
  await storage.remove(entry.key);
  await uploads.remove(entry.uploadId, req.params.id);
  res.status(204).end();
}

module.exports = { feed, reportPhoto, blockOwner, keepPhoto, mine, detail, join, leave, addEntry, list, adminDetail, startImageUpload, create, update, end, remove, memberEntries, removeEntry };
