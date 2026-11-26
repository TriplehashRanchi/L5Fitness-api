/**
 * The words the server writes, in the member's language. The code goes on writing English; this module turns
 * a finished sentence (translate) or a sentence with blanks (fill) into Malayalam, Tamil, Kannada or Telugu.
 * Anything it does not know stays in English.
 *
 * Which language:
 *   a request       the app's `Accept-Language` header, exactly `ml`, `ta`, `kn` or `te`. Anything else,
 *                   including a browser's own list such as "ml-IN,ml;q=0.9", is English: the web console
 *                   stays English.
 *   a notification  the receiving person's saved language (see services/notify-member.js).
 */
const { SENTENCES, FIELDS } = require('./translations');

/** The position of each language inside a translation entry. */
const COLUMN = { ml: 0, ta: 1, kn: 2, te: 3 };
const NAMES = { en: 'English', ml: 'Malayalam', ta: 'Tamil', kn: 'Kannada', te: 'Telugu' };
const LANGUAGES = Object.keys(NAMES);

const isTranslated = (lang) => Object.hasOwn(COLUMN, lang);

/** The language of the person asking. */
function fromRequest(req) {
  const header = req?.get?.('accept-language') ?? req?.headers?.['accept-language'];
  const value = typeof header === 'string' ? header.trim().toLowerCase() : '';
  return isTranslated(value) ? value : 'en';
}

const entry = (table, key, lang) => (isTranslated(lang) && Object.hasOwn(table, key) ? table[key][COLUMN[lang]] : undefined);

/**
 * `english` (a key of the table, with `{blanks}`) written in `lang`. A blank's value may be a function of the
 * language, for dates and for words that are translated themselves. Names and other typed text go in as they are.
 */
function fill(lang, english, vars) {
  const sentence = entry(SENTENCES, english, lang) ?? english;
  if (!vars) return sentence;
  return sentence.replace(/\{(\w+)\}/g, (whole, key) => {
    if (!Object.hasOwn(vars, key)) return whole;
    const value = vars[key];
    return String(typeof value === 'function' ? value(lang) : value);
  });
}

// Sentences with blanks, as patterns that recognise a finished English sentence. The longest first, so the
// more exact one wins.
const PATTERNS = Object.keys(SENTENCES)
  .filter((key) => key.includes('{'))
  .sort((a, b) => b.length - a.length)
  .map((key) => {
    const seen = new Set();
    const source = key.split(/(\{\w+\})/).map((part) => {
      const blank = /^\{(\w+)\}$/.exec(part)?.[1];
      if (!blank) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (seen.has(blank)) return `\\k<${blank}>`;
      seen.add(blank);
      return `(?<${blank}>.+?)`;
    }).join('');
    return { key, regex: new RegExp(`^${source}$`, 's') };
  });

/** A finished English sentence (an error message, say) in `lang`, or the sentence itself. */
function translate(lang, message) {
  if (!isTranslated(lang) || typeof message !== 'string') return message;
  const exact = entry(SENTENCES, message, lang);
  // A sentence with blanks is only ever matched through its pattern, so its values are filled in.
  if (exact && !message.includes('{')) return exact;
  for (const { key, regex } of PATTERNS) {
    const found = regex.exec(message);
    if (!found) continue;
    const vars = { ...found.groups };
    // A "{name}" blank in an error holds a field's name: say it in words.
    if (vars.name !== undefined) vars.name = entry(FIELDS, vars.name, lang) ?? vars.name;
    return fill(lang, key, vars);
  }
  return message;
}

module.exports = { LANGUAGES, NAMES, fromRequest, fill, translate };
