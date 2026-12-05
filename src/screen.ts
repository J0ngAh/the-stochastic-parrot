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

/** The first refused field's name, or null when every field passes. */
export function screen(fields: Record<string, string>): string | null {
  for (const [name, text] of Object.entries(fields)) {
    if (PATTERNS.some((p) => p.test(text))) return name;
  }
  return null;
}

/**
 * Patron text as screened and stored: NFKC (full-width look-alikes screen like ASCII), without control,
 * zero-width or bidi-override characters (they hide a key from the screen or reorder what readers see),
 * newlines folded, trimmed.
 */
export function normaliseText(raw: string): string {
  return (
    raw
      .normalize('NFKC')
      .replace(/\r\n?/g, '\n')
      .replace(/\t/g, ' ')
      // Joiners (U+200C/D) stay: emoji sequences and Persian or Indic words need them. Screen a copy without them.
      // eslint-disable-next-line no-control-regex
      .replace(/[\0-\x08\x0B-\x1F\x7F-\x9F\u00AD\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}
