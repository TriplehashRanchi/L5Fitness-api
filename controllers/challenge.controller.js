/** The 90-day challenge: a member starts it, the app follows it, and a member who reached the goal claims the prize. */
const challenge = require('../models/challenge.model');
const profiles = require('../models/body-profile.model');
const uploads = require('../models/upload.model');
const storage = require('../services/storage');
const notifyMember = require('../services/notify-member');
const { HttpError } = require('../middleware/errors');
const { isUuid, readToday, dayToMs, DAY_MS } = require('./validate');

const PRIZE = '₹50,000';
const PHOTO_KINDS = ['bodyBefore', 'bodyAfter', 'scaleBefore', 'scaleAfter'];

const text = (value, max) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max + 1) : '');

async function withPhotoUrls(claim) {
  if (!claim) return null;
  const { bodyBeforeKey, bodyAfterKey, scaleBeforeKey, scaleAfterKey, ...rest } = claim;
  const [bodyBefore, bodyAfter, scaleBefore, scaleAfter] = await Promise.all(
    [bodyBeforeKey, bodyAfterKey, scaleBeforeKey, scaleAfterKey].map((key) => storage.signDownload(key)));
  return { ...rest, photos: { bodyBefore, bodyAfter, scaleBefore, scaleAfter } };
}

/** The member sees their own claim without the payout details echoed back in full. */
function forMember(claim) {
  if (!claim) return null;
  const { accountNumber, upiId, ...rest } = claim;
  return {
    ...rest,
    upiId: upiId ? upiId.replace(/^(.{2}).*(@.*)$/, '$1•••$2') : null,
    accountNumber: accountNumber ? `••••${accountNumber.slice(-4)}` : null,
  };
}

/** Everything the app shows about the challenge for this member. */
async function state(memberId, today) {
  const [entry, totals, profile] = await Promise.all([challenge.current(memberId), challenge.totals(), profiles.get(memberId)]);
  if (!entry) return { rules: { days: challenge.DAYS, goalKg: challenge.GOAL_KG, prize: PRIZE }, totals, entry: null, claim: null };
  const day = Math.round((dayToMs(today) - dayToMs(entry.startedOn)) / DAY_MS) + 1;
  const reached = !!entry.reachedOn;
  const claim = await challenge.claimForEntry(entry.id);
  return {
    rules: { days: challenge.DAYS, goalKg: challenge.GOAL_KG, prize: PRIZE },
    totals,
    entry: {
      ...entry,
      day: Math.max(1, day),
      over: day > challenge.DAYS,
      reached,
      // What has come off so far, from the weight on the profile now (a gain counts as nothing lost).
      lostKg: reached ? +(entry.startWeightKg - entry.finalWeightKg).toFixed(1) : Math.max(0, +(entry.startWeightKg - (profile?.weightKg ?? entry.startWeightKg)).toFixed(1)),
    },
    claim: forMember(await withPhotoUrls(claim)),
  };
}

/** GET /challenge?today=YYYY-MM-DD */
async function mine(req, res) {
  res.json(await state(req.user.id, readToday(req.query.today)));
}

/** POST /challenge/start { today } */
async function start(req, res) {
  const today = readToday(req.body?.today);
  const profile = await profiles.get(req.user.id);
  if (!profile) throw new HttpError(409, 'PROFILE_REQUIRED', 'Complete your fitness profile before starting the challenge.');
  const now = await state(req.user.id, today);
  // One try at a time. A try that reached the goal is finished for good: it is claimed, not restarted.
  if (now.entry && (!now.entry.over || now.entry.reached))
    throw new HttpError(409, 'ALREADY_STARTED', now.entry.reached ? 'You have already completed the challenge.' : 'Your 90 days are already running.');
  await challenge.start(req.user.id, today, profile.weightKg);
  // The starting weight is also the first weigh-in of the 90 days.
  await profiles.addWeight(req.user.id, profile.weightKg, today);
  res.status(201).json(await state(req.user.id, today));
}

function readClaim(body) {
  const fullName = text(body?.fullName, 80);
  if (fullName.length < 2 || fullName.length > 80) throw new HttpError(400, 'INVALID_NAME', 'Enter your full name, as on your bank account.');
  const phone = text(body?.phone, 16);
  if (!/^[0-9+ -]{8,16}$/.test(phone) || phone.replace(/\D/g, '').length < 8) throw new HttpError(400, 'INVALID_PHONE', 'Enter a phone number we can reach you on.');
  const address = text(body?.address, 300);
  if (address.length < 10 || address.length > 300) throw new HttpError(400, 'INVALID_ADDRESS', 'Enter your full address (10 to 300 characters).');

  const payoutMethod = body?.payoutMethod;
  const out = { fullName, phone, address, payoutMethod, upiId: null, accountName: null, accountNumber: null, ifsc: null, bankName: null };
  if (payoutMethod === 'upi') {
    out.upiId = text(body?.upiId, 80).toLowerCase();
    if (!/^[a-z0-9._-]{2,}@[a-z]{2,}$/.test(out.upiId)) throw new HttpError(400, 'INVALID_UPI', 'Enter a UPI ID like name@bank.');
  } else if (payoutMethod === 'bank') {
    out.accountName = text(body?.accountName, 80);
    if (out.accountName.length < 2 || out.accountName.length > 80) throw new HttpError(400, 'INVALID_ACCOUNT_NAME', 'Enter the name on the bank account.');
    out.accountNumber = text(body?.accountNumber, 18).replace(/\s/g, '');
    if (!/^[0-9]{9,18}$/.test(out.accountNumber)) throw new HttpError(400, 'INVALID_ACCOUNT_NUMBER', 'Enter the account number (9 to 18 digits).');
    out.ifsc = text(body?.ifsc, 11).toUpperCase();
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(out.ifsc)) throw new HttpError(400, 'INVALID_IFSC', 'Enter the 11-character IFSC code, like HDFC0001234.');
    out.bankName = text(body?.bankName, 80) || null;
    if (out.bankName && out.bankName.length > 80) throw new HttpError(400, 'INVALID_BANK', 'The bank name is too long.');
  } else {
    throw new HttpError(400, 'INVALID_PAYOUT', 'Choose UPI or bank account.');
  }
  return out;
}

/** The four proof photos: this member's own, fully uploaded, and four different files. */
async function readPhotos(body, memberId) {
  const photos = {};
  for (const kind of PHOTO_KINDS) {
    const id = body?.photos?.[kind];
    const upload = isUuid(id) ? await uploads.findForUser(id, memberId) : null;
    if (!upload || upload.status !== 'ready') throw new HttpError(400, 'PHOTO_MISSING', 'All four photos are needed. Add the missing one and try again.');
    photos[kind] = upload.id;
  }
  if (new Set(Object.values(photos)).size !== PHOTO_KINDS.length) throw new HttpError(400, 'PHOTO_REPEATED', 'Use a different photo for each of the four.');
  return photos;
}

/** POST /challenge/claim */
async function claim(req, res) {
  const today = readToday(req.body?.today);
  const details = readClaim(req.body);
  const now = await state(req.user.id, today);
  if (!now.entry) throw new HttpError(409, 'NOT_STARTED', 'Start the challenge first.');
  if (!now.entry.reached) throw new HttpError(403, 'NOT_COMPLETED', `The prize can be claimed once you have lost ${challenge.GOAL_KG} kg inside your ${challenge.DAYS} days.`);
  const photos = await readPhotos(req.body, req.user.id);
  const id = await challenge.saveClaim(now.entry, { ...details, photos });
  if (!id) throw new HttpError(409, 'ALREADY_CLAIMED', 'Your claim has already been sent.');
  res.status(201).json(await state(req.user.id, today));
}

// ── Admin ─────────────────────────────────────────────────────────────────────────────────────

const STATUSES = ['pending', 'approved', 'rejected', 'paid'];
/** From which statuses a claim may move to each one. */
const FROM = { approved: ['pending'], rejected: ['pending', 'approved'], paid: ['approved'] };

/** GET /admin/claims?status= */
async function listClaims(req, res) {
  const status = STATUSES.includes(req.query.status) ? req.query.status : null;
  const [rows, counts, totals] = await Promise.all([challenge.listClaims(status), challenge.claimCounts(), challenge.totals()]);
  res.json({ claims: await Promise.all(rows.map(withPhotoUrls)), counts, totals, prize: PRIZE, urlExpiresIn: storage.DOWNLOAD_URL_TTL });
}

/** PATCH /admin/claims/:id { status, note } */
async function decideClaim(req, res) {
  const status = req.body?.status;
  if (!FROM[status]) throw new HttpError(400, 'INVALID_STATUS', 'Choose approve, reject or paid.');
  const note = text(req.body?.note, 300) || null;
  if (note && note.length > 300) throw new HttpError(400, 'NOTE_TOO_LONG', 'Keep the note under 300 characters.');
  if (status === 'rejected' && !note) throw new HttpError(400, 'NOTE_REQUIRED', 'Say why the claim is rejected: the member sees this note.');
  const moved = isUuid(req.params.id) ? await challenge.decide(req.params.id, status, note, FROM[status]) : null;
  if (!moved) throw new HttpError(409, 'CANNOT_CHANGE', 'This claim cannot be changed to that status any more. Refresh the page.');
  notifyMember.claimDecided(moved.memberId, status, PRIZE, req.user);
  res.json({ id: req.params.id, status, note });
}

module.exports = { mine, start, claim, listClaims, decideClaim };
