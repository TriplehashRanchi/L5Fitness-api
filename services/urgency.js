/**
 * Does a message describe an emergency? The same patterns as the app's lib/emergency.ts (keep them in step).
 * The coach answers such a message at once, with no tools and no web search, so nothing delays the
 * "call the emergency number now" line.
 */
const SELF_HARM = /\b(suicid\w*|kill (my ?self|me)|end (my|this) life|want to die|self[- ]?harm|hurt myself|marna chahta|marna chahti|jaan de)\b/i;
const MEDICAL = [
  /chest\s*(pain|pressure|tight\w*|heav\w*)/i,
  /(pain|pressure|tightness)\s+in\s+(my\s+)?(chest|heart)/i,
  /heart\s*attack/i,
  /(can'?t|cannot|unable to|difficulty|trouble)\s+(to\s+)?breath\w*/i,
  /short(ness)?\s+of\s+breath/i,
  /(fainted|fainting|passed\s*out|blacked\s*out|unconscious|collapsed)/i,
  /\b(stroke|face\s+(is\s+)?droop\w*|slurred\s+speech|one\s+side\s+(is\s+)?(weak|numb))\b/i,
  /\b(seizure|convulsion)s?\b/i,
  /(vomit\w*|cough\w*|spit\w*)\s+(up\s+)?blood/i,
  /(heavy|severe|uncontrolled)\s+bleeding/i,
  /(allergic reaction|throat\s+(is\s+)?(closing|swelling)|swollen\s+(tongue|throat))/i,
  /seene\s+mein\s+(dard|jakdan)/i,
  /saans\s+(nahi|nhi|phool|lene\s+mein)/i,
  /(behosh|bhosh\s+kho)/i,
];

const isUrgent = (text) => typeof text === 'string' && (SELF_HARM.test(text) || MEDICAL.some((re) => re.test(text)));

module.exports = { isUrgent };
