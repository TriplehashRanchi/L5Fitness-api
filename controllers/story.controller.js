/**
 * Testimonials ("member stories"): a few words from a person about their journey, shown on the app's Home to
 * encourage others. Only the admin adds and deletes them; members read and cheer them.
 *
 * Rules it keeps:
 *   - members cannot add or change a story;
 *   - the app is given only the name shown, the words, the day number and the cheers;
 *   - no links or phone numbers.
 *
 * A story may carry a video. The file goes straight to storage (never through this API):
 *   1. POST /admin/stories/video  → a signed upload URL and the file's key
 *   2. the console PUTs the file to that URL
 *   3. POST /admin/stories        → with the key; we check the file arrived before showing it
 */
const crypto = require('node:crypto');

const stories = require('../models/story.model');
const progress = require('../services/progress');
const storage = require('../services/storage');
const { HttpError } = require('../middleware/errors');
const { isUuid } = require('./validate');

const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]{1,23}$/u;
const LINK_RE = /(https?:|www\.|\b[a-z0-9-]+\.(com|in|net|org|me|io)\b|@\w+\.)/i;
const PHONE_RE = /(\d[\s().-]?){8,}/;
// What phones play: MP4 everywhere, and the MOV an iPhone records.
const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
const MAX_VIDEO = 50 * 1024 * 1024;
const VIDEO_KEY_RE = /^stories\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp4|mov)$/;
const TOO_LARGE = 'The video is larger than 50 MB.';

function readStory(body) {
  const name = typeof body?.displayName === 'string' ? body.displayName.trim().replace(/\s+/g, ' ') : '';
  if (!NAME_RE.test(name)) throw new HttpError(400, 'INVALID_NAME', 'Choose a name of 2 to 24 letters or numbers. A first name or a nickname is fine.');
  const text = typeof body?.text === 'string' ? body.text.trim().replace(/\s+/g, ' ') : '';
  // Counted as characters, the way the database counts them.
  const length = [...text].length;
  if (length < 20 || length > 280) throw new HttpError(400, 'INVALID_VALUE', 'Write your story in 20 to 280 characters.');
  if (LINK_RE.test(text) || PHONE_RE.test(text)) throw new HttpError(400, 'INVALID_VALUE', 'Leave out links and phone numbers.');
  const programmeDay = body?.programmeDay ?? null;
  if (programmeDay !== null && !(Number.isInteger(programmeDay) && programmeDay >= 1 && programmeDay <= 3650))
    throw new HttpError(400, 'INVALID_VALUE', 'Enter a day number from 1 to 3650, or leave it empty.');
  return { name, text, programmeDay };
}

/** GET /stories: the stories for Home's row, today's pick first. */
async function home(req, res) {
  const today = await progress.gymToday();
  await stories.pick(today);
  res.json({ stories: await stories.forHome(today, req.user.id) });
}

/** Cheering a story, or taking the cheer back. */
async function setCheer(req, res, on) {
  const story = isUuid(req.params.id) ? await stories.approved(req.params.id) : null;
  if (!story) throw new HttpError(404, 'NOT_FOUND', 'That story is no longer shown.');
  await (on ? stories.cheer : stories.uncheer)(story.id, req.user.id);
  res.json({ cheered: on, cheers: await stories.cheerCount(story.id) });
}
const cheer = (req, res) => setCheer(req, res, true);
const uncheer = (req, res) => setCheer(req, res, false);

/** GET /admin/stories */
async function list(req, res) {
  res.json({ stories: await stories.all() });
}

/** GET /stories/:id/video: a short-lived address to play it from, asked for when it is about to be watched. */
async function video(req, res) {
  const story = isUuid(req.params.id) ? await stories.approved(req.params.id) : null;
  if (!story?.videoKey) throw new HttpError(404, 'NOT_FOUND', 'That story is no longer shown.');
  res.set('Cache-Control', 'no-store');
  res.json({ url: await storage.signDownload(story.videoKey) });
}

/** POST /admin/stories/video { contentType, size }: where to upload a story's video. */
async function startUpload(req, res) {
  const contentType = typeof req.body?.contentType === 'string' ? req.body.contentType.toLowerCase() : '';
  const extension = VIDEO_TYPES[contentType];
  if (!extension) throw new HttpError(400, 'UNSUPPORTED_TYPE', 'Only MP4 or MOV videos can be uploaded.');
  const size = req.body?.size;
  if (!Number.isInteger(size) || size <= 0) throw new HttpError(400, 'INVALID_SIZE', 'File size is missing.');
  if (size > MAX_VIDEO) throw new HttpError(413, 'FILE_TOO_LARGE', TOO_LARGE);
  const key = `stories/${crypto.randomUUID()}.${extension}`;
  res.status(201).json({ key, uploadUrl: await storage.signUpload(key, { contentType, size }), headers: { 'Content-Type': contentType } });
}

/** The uploaded file's key, once it is known to be there and fit to show. Null when the story has no video. */
async function readVideo(key) {
  if (key === undefined || key === null) return null;
  if (typeof key !== 'string' || !VIDEO_KEY_RE.test(key) || (await stories.usesVideo(key)))
    throw new HttpError(400, 'INVALID_VALUE', 'Choose the video again.');
  const stored = await storage.stat(key);
  if (!stored) throw new HttpError(409, 'NOT_UPLOADED', 'The file has not been uploaded yet.');
  if (stored.size > MAX_VIDEO) throw new HttpError(413, 'FILE_TOO_LARGE', TOO_LARGE);
  return key;
}

/** POST /admin/stories { displayName, text, programmeDay?, videoKey? }: it comes first on Home. */
async function add(req, res) {
  const story = readStory(req.body);
  const videoKey = await readVideo(req.body?.videoKey);
  await stories.add(req.user.id, { ...story, videoKey }, await progress.gymToday());
  res.status(201).json({ stories: await stories.all() });
}

/** DELETE /admin/stories/:id */
async function remove(req, res) {
  const story = isUuid(req.params.id) ? await stories.file(req.params.id) : null;
  if (!story) throw new HttpError(404, 'NOT_FOUND', 'That story was not found.');
  // Delete the file first: if that fails the story stays and the delete can be retried.
  if (story.videoKey) await storage.remove(story.videoKey);
  await stories.remove(req.params.id);
  res.json({ stories: await stories.all() });
}

module.exports = { home, video, cheer, uncheer, list, startUpload, add, remove };
