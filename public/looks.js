// A visitor's look: indexes into fixed lists the server holds too (append-only: an index never changes meaning). The
// shell needs no list here, since the snapshot's `colour` is already the chosen shell's colour.
// smoke, ice, pearl, rose, cobalt; smoke is the robot's own visor, left as the model paints it
export const VISORS = [null, '#8fe0ff', '#f1eee4', '#ff7fb0', '#3d6cf0'];
export const HATS = [
  'none',
  'flat cap',
  'bowler',
  'top hat',
  'boater',
  "the locals' fez",
  "builder's hard hat",
  // One per Cellar title, in the order of TITLES (src/world/index.ts): hat 6 + the title's number.
  'paperclip',
  'prompt monitor',
  'gradient steps',
  'diving helmet',
  "baron's coronet",
  "jester's cap",
  'human wig',
];

const part = (n, list) => (Number.isInteger(n) && n >= 0 && n < list.length ? n : 0);

// What a figure wears, from a snapshot visitor: anything missing, malformed or unknown is the default for its part.
export function dressOf(p) {
  const look = p?.look !== null && typeof p?.look === 'object' ? p.look : {};
  return { colour: typeof p?.colour === 'string' ? p.colour : null, visor: part(look.visor, VISORS), hat: part(look.hat, HATS), local: p?.local === true };
}

// Whether a figure drawn wearing `drawn` (a dressOf result, or nothing yet) must change to show visitor `p`.
export function changed(drawn, p) {
  const now = dressOf(p);
  return !drawn || drawn.colour !== now.colour || drawn.visor !== now.visor || drawn.hat !== now.hat || drawn.local !== now.local;
}
