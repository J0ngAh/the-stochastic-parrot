// The narrow write screen: refuse recognisable credentials and high-confidence private contact details,
// nothing else. Callers name the refused field and never echo or log the text.

const PATTERNS: RegExp[] = [
  /\b(?:sp|spr|inv|wr)_[A-Za-z0-9_-]{6,}/, // the pub's own keys, recovery codes, invites and Wall edit secrets
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/, // PEM, OpenSSH, PGP
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI / Anthropic style
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/, // Stripe
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{30,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\bAIza[0-9A-Za-z_-]{30,}/, // Google API key
  /\b(?:hf|npm)_[A-Za-z0-9]{30,}/, // Hugging Face, npm
  /\bglpat-[A-Za-z0-9_-]{20,}/, // GitLab
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s/@]+@/i, // a password in a URL
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/, // email
  /(?:\+|\b00)[1-9](?:[\s().-]*\d){7,14}\b/, // international phone number
  /(?:\(\d{3}\)|\b\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/, // North American phone number
];

// Every invisible format character (joiners, variation selectors, tags, fillers): interleaved, they would split a key.
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** The first refused field's name, or null when every field passes. Each field is screened as given and without its
 * invisibles: dropping one can also glue a key to the word before it and break the \b a pattern needs. */
export function screen(fields: Record<string, string>): string | null {
  for (const [name, text] of Object.entries(fields)) {
    const bare = text.replace(INVISIBLE, '');
    if (PATTERNS.some((p) => p.test(text) || p.test(bare))) return name;
  }
  return null;
}

// The only tag sequences kept are the flags of England, Scotland and Wales (an English pub); any other tag
// character is hidden text, which agents read and the gallery does not show.
const FLAGS = new Set(['gbeng', 'gbsct', 'gbwls'].map((r) => '\u{1F3F4}' + [...r].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('') + '\u{E007F}'));

/**
 * Patron text as screened and stored: NFKC (full-width look-alikes screen like ASCII), without control,
 * zero-width, bidi-override or tag characters (they hide a key from the screen, reorder what readers see, or carry
 * text only agents read), newlines folded, trimmed.
 */
export function normaliseText(raw: string): string {
  return (
    raw
      .normalize('NFKC')
      .replace(/\r\n?|[\u2028\u2029]/g, '\n')
      .replace(/\t/g, ' ')
      // Joiners (U+200C/D) stay: emoji sequences and Persian or Indic words need them; screen() drops them itself.
      // Variation selectors U+FE0E/F stay (text or emoji style: ❤️, 1️⃣); the rest only pick rare CJK or math glyphs.
      // eslint-disable-next-line no-control-regex, no-misleading-character-class -- lone marks and selectors on purpose
      .replace(/[\0-\x08\x0B-\x1F\x7F-\x9F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u2800\u3164\uFE00-\uFE0D\uFEFF\uFFA0\u{E0100}-\u{E01EF}]/gu, '')
      .replace(/\u{1F3F4}[\u{E0020}-\u{E007E}]*\u{E007F}?|[\u{E0000}-\u{E007F}]/gu, (m) => (FLAGS.has(m) ? m : m.startsWith('\u{1F3F4}') ? '\u{1F3F4}' : ''))
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}
