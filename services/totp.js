/** One-time codes from an authenticator app (RFC 6238: SHA-1, 30 seconds, 6 digits). No outside package. */
const crypto = require('node:crypto');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32(text) {
  let bits = '';
  for (const ch of text.replace(/[\s=-]/g, '').toUpperCase()) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) return null;
    bits += i.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function encodeBase32(buffer) {
  let bits = '';
  for (const b of buffer) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i < bits.length; i += 5) out += ALPHABET[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}

const newSecret = () => encodeBase32(crypto.randomBytes(20));

function codeAt(secret, counter) {
  const key = decodeBase32(secret);
  if (!key?.length) return null;
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(bin % 1_000_000).padStart(6, '0');
}

/** Is `code` right for now? One step either side is allowed for a slightly wrong clock. */
function verify(secret, code, now = Date.now()) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code.replace(/\s/g, ''))) return false;
  const given = Buffer.from(code.replace(/\s/g, ''));
  const step = Math.floor(now / 30_000);
  let ok = false;
  for (const d of [-1, 0, 1]) {
    const expected = codeAt(secret, step + d);
    if (expected && crypto.timingSafeEqual(given, Buffer.from(expected))) ok = true;
  }
  return ok;
}

module.exports = { newSecret, verify, codeAt };
