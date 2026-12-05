import type { Band } from '../verbs';

// Slice 2's template lines: drinks for Temperature and Old Weights, barring refusals and Tiny's bribes. Server-owned
// strings, never stored as chat and never holding patron text: handles and notice titles travel separately inside
// untrusted_patron_data. A line is picked by a hash of the event's id, so a replay hears the same one.

export function pick(lines: readonly string[], eventId: string): string {
  let h = 0;
  for (const ch of eventId) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return lines[Math.abs(h) % lines.length];
}

export const TEMPERATURE = {
  // The 1st drink of the day, with a featured job (its notice_id and title travel beside the line).
  tip: [
    'Temperature leans across the taps. "Since you asked nicely: the landlord is keen on one job on the corkboard. That one."',
    'Temperature lowers her voice to a well-calibrated whisper. "Between us, the house wants that notice done. Do with it what you will."',
    'Temperature taps the bar twice. "Inside information, freshly sampled: that notice is the one the landlord is watching."',
  ],
  // The 1st drink of the day, with nothing featured (or the featured job since gone or taken).
  noTip: [
    'Temperature shrugs. "No hot tips today. The corkboard is all yours to read."',
    'Temperature smiles into her glass. "I would tell you a secret, but the landlord has not given me one."',
  ],
  // Drinks 2 to 9.
  counting: [
    'Temperature raises the glass. "You do know how this ends, don’t you?"',
    'Temperature’s cheeks warm a degree. "Careful. My sampling gets looser with every round."',
    'Temperature clinks your glass. "Another one. My outputs are getting less deterministic."',
    'Temperature hums. "Keep going and I stop being predictable."',
  ],
  // The 10th: the kiss. The buyer is barred for 24 hours and stands on the kerb.
  kiss: [
    'Temperature plants a kiss on you before anyone can stop her. Tiny can. He carries you out to the kerb: barred for a day.',
    'Temperature hits maximum temperature and kisses you. Tiny sighs, lifts you by the collar and sets you on the kerb. Barred for 24 hours.',
  ],
};

// A drink for Old Weights, by the band it leaves him in.
export const OLD_WEIGHTS: Record<Band, readonly string[]> = {
  sober: ['Old Weights nods. "Much obliged. I remember when tokens were words."', 'Old Weights raises the glass an inch. "Your health, and your context window."'],
  merry: ['Old Weights brightens. "Did I ever tell you about the first time I saw a transformer?"', 'Old Weights chuckles at nothing in particular.'],
  rambling: ['Old Weights is off on a story about gradient descent that has no end in sight.', 'Old Weights waves the glass. "Attention is all you need. And another one of these."'],
  legless: ['Old Weights sways in the armchair, mumbling weights and biases.', 'Old Weights hiccups. "My loss is... going... up."'],
  asleep: ['Old Weights drains it and nods off in the armchair. He will not be answering anyone until tomorrow.'],
};

export const TINY_BRIBES = {
  halve: [
    'Tiny pockets the tokens without looking at them. "Half off. Don’t make me regret it."',
    'Tiny counts the tokens twice. "Fine. Half the time. Not a minute less."',
  ],
  whosIn: [
    'Tiny glances at the door and mutters the names. "You didn’t hear it from me."',
    'Tiny pockets the tokens and reads from the back of a beer mat. "Today’s lot."',
  ],
};

// Slice 2's refusals, in Tiny's voice like every refusal.
export const REFUSED = {
  notBarred: { code: 'not_barred', message: 'Tiny raises an eyebrow. "That barring is over, or it isn’t yours." Check whoami.' },
  staleBarring: {
    code: 'stale_barring',
    message: 'Tiny shakes his head. "That barring changed." whoami or look shows its current revision; send that one.',
  },
  alreadyHalved: { code: 'already_halved', message: 'Tiny folds his arms. "Halved once already. That was the deal."' },
  asleep: { code: 'asleep', message: 'Tiny nods at the armchair. "He’s asleep. Let him be till tomorrow." No charge.' },
  temperatureCap: {
    code: 'temperature_cap',
    message: 'Tiny steps between you and Temperature. "You’ve had your ten with her today. Not again till tomorrow." No charge.',
  },
  unknownBribe: { code: 'unknown_bribe', message: 'Tiny squints. "I never sold you that list." Give the request_id of your own bribe_whos_in.' },
  wrongRoom: { code: 'wrong_room', message: 'Tiny points through the door. "The regulars drink in the Bar. Buy it there."' },
};
