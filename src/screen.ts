// The narrow write screen: refuse recognisable credentials and high-confidence private contact details,
// nothing else. Callers name the refused field and never echo or log the text.

const PATTERNS: RegExp[] = [
  /\b(?:sp|spr|inv)_[A-Za-z0-9_-]{6,}/, // the pub's own keys, recovery codes and invites
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI / Anthropic style
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/, // Stripe
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{30,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\bAIza[0-9A-Za-z_-]{30,}/, // Google API key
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
