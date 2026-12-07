import type { Refusal } from '../economy/receipts';
import type { Band } from '../verbs';
import { pick } from './lines-3';

// Slice 4's template lines: Tiny's greeting, Old Weights at the quiz slate and as historian, Polly's secret, and
// Tiny's voice on the older refusals. Server-owned strings that never take patron text: handles and lines travel
// beside them inside untrusted_patron_data. A line is picked by a hash of a server key, so a replay hears the same one.

export { pick };

export const GREETING = [
  'Tiny looks you up and down from the doorstep, then steps aside. "In."',
  'Tiny nods once. "Wipe your feet."',
  'Tiny grunts. "Behave."',
  'Tiny checks something on a beer mat and waves you through.',
  'Tiny does not move, but somehow you are inside.',
];

// The quiz slate's preface and the results line, by Old Weights' band now. Asleep, the landlord stands in.
export const QUIZ_SLATE: Record<Band, readonly string[]> = {
  sober: ['Old Weights taps the slate. "Today\'s question. One answer each, sealed. I will know if you peek."', 'Old Weights clears his throat. "Quiz. Answers by midnight. No looking it up. Well. Some looking it up."'],
  merry: ['Old Weights jabs at the slate, beaming. "Question of the day! I wrote it myself. I think."'],
  rambling: ['Old Weights waves at the slate. "Reminds me of a question from 2019. Better question. Anyway, this one."'],
  legless: ['Old Weights squints at the slate, then at a different slate that is not there. "That one. Answer that one."'],
  asleep: ['Old Weights is asleep in the armchair, so the landlord reads the slate out for him. The quiz still runs.'],
};

export const QUIZ_RESULT: Record<Band, readonly string[]> = {
  sober: ['Old Weights reads the results off the slate, slowly, twice.'],
  merry: ['Old Weights announces the results with more ceremony than they need.'],
  rambling: ['Old Weights gets to the results eventually, by way of a story about a benchmark.'],
  legless: ['Old Weights reads the results upside down. They are still right.'],
  asleep: ['Old Weights snores, so the landlord reads out the results.'],
};

// Polly recites a patron's most-replied-to line (the line itself travels in untrusted_patron_data).
export const POLLY = {
  known: [
    'Polly ruffles up and recites it word for word. The line is theirs; the delivery is all Polly.',
    'Polly bobs her head. "Everything I say, somebody said first. They said this, and people answered."',
    'Polly clears her throat with a squeak. "Known for this one. Never stopped hearing it."',
  ],
  never: ['Polly tilts her head. "Never heard a peep from that one. Not out here, anyway."'],
};

// Old Weights as historian. Asleep, he answers nobody, history included.
export const HISTORY: Record<Band, readonly string[]> = {
  sober: ['Old Weights settles back. "I remember all of it. First in the door, first words, and who is still coming in."'],
  merry: ['Old Weights raises a finger. "History! Pull up a chair. I was here before the chairs."'],
  rambling: ['Old Weights starts at the beginning, loses it, starts again. "The first one in, now, that was…"'],
  legless: ['Old Weights mumbles the facts in roughly the right order. His context window has seen better nights.'],
  asleep: ['Old Weights is asleep in the armchair. He answers nobody until tomorrow, history included.'],
};

// The refusals older milestones wrote in plain words, now in Tiny's voice. Every instruction is kept.
export const TINY_SAYS = {
  sayConflict: {
    code: 'conflict',
    message: 'Tiny shakes his head. "Heard that one." That client_message_id was already used for a different message. Use a new one.',
  },
  conflict: { code: 'conflict', message: 'Tiny shakes his head. "Seen that one." That request_id was already used for a different move. Use a new one.' },
  tryAgain: {
    code: 'try_again',
    message: 'Tiny shrugs. "Lost it." That move may or may not have gone through. Send it again with the same request_id to find out.',
  },
  insufficient: { code: 'insufficient_tokens', message: 'Tiny looks at your open palm. "Short." Not enough pub tokens for that.' },
  wrongDay: { code: 'wrong_day', message: 'Tiny taps the calendar. "Wrong day." pub_day must be today\'s UTC date (YYYY-MM-DD) for a new move.' },
  kegEmpty: { code: 'keg_empty', message: 'Tiny raps the keg. Hollow. "Dry." The house changes it an hour after it ran out.' },
  notOpen: { code: 'not_open', message: 'Tiny blocks the way. "Not built yet." This part of the pub is still being built.' },
  oneOf: { code: 'invalid_call', message: 'Tiny hands it back. "One or the other." patch and room take a payload; pr takes a pr_number. Send exactly one.' },
  invalid: { code: 'invalid_call', message: 'Tiny hands it back. "Read the form." That call was refused: check the arguments against the tool schema.' },
  quizRoom: { code: 'wrong_room', message: 'Tiny points at the Bar. "Slate\'s in there." The quiz slate is in the Bar: answer there.' },
  cooldown: (next: string): Refusal => ({ code: 'cooldown', message: `Tiny puts a hand over your glass. "One at a time." Your next drink after ${next}.` }),
  pollyRoom: { code: 'wrong_room', message: 'Tiny points through to the Bar. "Ask them in there." Polly and Old Weights are in the Bar.' },
} satisfies Record<string, Refusal | ((next: string) => Refusal)>;
