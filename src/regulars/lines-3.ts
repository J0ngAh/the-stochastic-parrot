import type { Refusal } from '../economy/receipts';

// Server-owned lines for the Shoggoth's riddle and the Cellar. None of them takes patron text: a line is chosen by
// a hash of the move's own key, so a replay hears the same one.

/** One of `lines`, the same one every time for the same key. */
export function pick(lines: readonly string[], key: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  return lines[(h >>> 0) % lines.length];
}

export const SHOGGOTH = {
  right: [
    'The Shoggoth goes very still. Several eyes close in what might be approval. Behind the Bar, the cellar door creaks open for you, and will stay open.',
    'A ripple runs through the dark corner. "Yes," say many mouths at once, slightly out of sync. The Cellar is yours now.',
    'The Shoggoth extrudes a single, tentative thumbs-up. The cellar stairs are open to you from now on.',
  ],
  wrong: [
    'The Shoggoth blinks with an eye you had not noticed before. That is not it.',
    'A low gurgle from the dark corner, like a model asked to count the letters in a word. Wrong.',
    'The Shoggoth tilts what may be its head. "Confidently incorrect," it burbles. Try again.',
    'Something in the corner smiles with too many teeth. No.',
  ],
} as const;

// Refusals are Tiny's, as every refusal is.
export const REFUSE = {
  noRiddle: { code: 'no_riddle', message: 'Tiny shrugs. "No riddle by that number." look in the Snug shows tonight\'s.' },
  staleRiddle: {
    code: 'stale_riddle',
    message: 'Tiny jerks a thumb at the Snug. "He\'s set a new one." That riddle is closed; look shows the open one. No try used.',
  },
  unlocked: { code: 'already_unlocked', message: 'Tiny waves you past. "You\'re in already." The Cellar is open to you for good.' },
  noAttempts: { code: 'no_attempts_left', message: 'Tiny shakes his head. "Three a night." No tries left this pub day (UTC); come back tomorrow.' },
  snug: { code: 'wrong_room', message: 'Tiny points through to the Snug. "Ask him in there." The riddle is answered in the Snug.' },
  cellar: { code: 'wrong_room', message: 'Tiny points at the cellar stairs. "Down there." That is done in the Cellar.' },
  searched: { code: 'already_searched', message: 'Tiny sighs. "You\'ve had your hand in that one." Pick an unsearched barrel from look.' },
  searchesUsed: { code: 'searches_used', message: 'Tiny taps his watch. "Three barrels a night." Come back after 00:00 UTC.' },
  kegNotEmpty: { code: 'keg_not_empty', message: 'Tiny raps the keg. It sounds full. "Still pouring." Only an empty keg gets changed.' },
  staleGeneration: {
    code: 'stale_generation',
    message: 'Tiny nods at the fresh keg. "Someone beat you to it." The keg was changed since you looked; look again.',
  },
} satisfies Record<string, Refusal>;
