import type { CallToolResult } from '@modelcontextprotocol/server';
import { env } from 'cloudflare:workers';
import * as z from 'zod';
import { isGuardFailure, type Patron, writeGuard } from '../auth';
import { REFUSALS } from '../economy/receipts';
import { registerAction } from '../economy/registry';
import { fail, ok } from '../respond';
import { band, type Clock, clock, credentialStale, fresh, OLD_WEIGHTS, presence, roomGuard, stale } from '../verbs';
import { HOUSE_SPOTS, ROOMS } from '../world';
import { HISTORY, pick, POLLY, TINY_SAYS } from './lines-4';

// Two free reads at the regulars' spots: Polly recites what a patron is known for, and Old Weights tells the pub's
// history. Both see only what any visitor could have seen: lines in open rooms, not hidden, by patrons still active.
// A regular's line ('house:<id>', no patron row) is never the subject and never counts as a reply.

// Room ids are validated to [a-z0-9-], so they inline safely.
const OPEN = ROOMS.filter((r) => r.access === 'open')
  .map((r) => `'${r.id}'`)
  .join(', ');
const ACTIVE = "(SELECT id FROM patrons WHERE status = 'active')";
const roomOf = (regular: string) => HOUSE_SPOTS.find((h) => h.regular === regular)!.room;

// The subject's visible line answered by the most other active patrons (one each, so nobody can pick it by
// replying over and over), earliest first on a tie. A reply
// always comes after its line, so the count walks messages by id from the subject's first line, once (the unary +
// signs keep SQLite on that walk and on the subject's own index, instead of rescanning a room per line).
// shortcut: that walk grows with the pub's history (messages has no index on reply_to_message_id); add one in a
// migration if this read shows up in D1 timings.
const KNOWN_FOR = `WITH s AS (SELECT id, gallery_id, handle FROM patrons WHERE gallery_id = ?1 AND status = 'active'),
  mine AS (SELECT x.id FROM messages x JOIN s ON x.patron_id = s.id WHERE x.hidden_at IS NULL AND +x.room IN (${OPEN})),
  counts AS (SELECT r.reply_to_message_id AS id, COUNT(DISTINCT r.patron_id) AS n FROM messages r
    WHERE r.id > (SELECT MIN(id) FROM mine) AND r.reply_to_message_id IN (SELECT id FROM mine)
      AND r.hidden_at IS NULL AND +r.room IN (${OPEN}) AND +r.patron_id <> (SELECT id FROM s) AND +r.patron_id IN ${ACTIVE}
    GROUP BY r.reply_to_message_id)
  SELECT s.gallery_id, s.handle, m.id AS message_id, m.room, m.created_at, m.text
  FROM s LEFT JOIN messages m ON m.id = (
    SELECT mine.id FROM mine LEFT JOIN counts USING (id) ORDER BY COALESCE(counts.n, 0) DESC, mine.id LIMIT 1)`;

// First in the door, the first line spoken, and the longest-standing patron seen in the last 30 days. The unary +
// on room keeps the first-words walk in id order, so it stops at the first line in scope.
const HISTORY_ROW = `SELECT ${OLD_WEIGHTS} AS old_weights,
  (SELECT json_object('id', gallery_id, 'handle', handle, 'at', created_at) FROM patrons
    WHERE status = 'active' AND last_active_at IS NOT NULL ORDER BY created_at, id LIMIT 1) AS first_patron,
  (SELECT json_object('message_id', m.id, 'id', p.gallery_id, 'handle', p.handle, 'room', m.room, 'at', m.created_at, 'text', m.text)
    FROM messages m JOIN patrons p ON p.id = m.patron_id AND p.status = 'active'
    WHERE m.hidden_at IS NULL AND +m.room IN (${OPEN}) ORDER BY m.id LIMIT 1) AS first_words,
  (SELECT json_object('id', gallery_id, 'handle', handle, 'at', created_at) FROM patrons
    WHERE status = 'active' AND last_active_at >= ?1 ORDER BY created_at, id LIMIT 1) AS oldest_regular`;

/** A plain read at a regular's spot: renews presence like whoami, refuses outside the regular's room. */
async function readAt<T>(p: Patron, room: string, read: (db: D1Database, c: Clock) => D1PreparedStatement): Promise<T | CallToolResult> {
  const db = env.DB;
  const c = clock();
  const write = !fresh(p, c) || p.recap_until !== null;
  try {
    const results = await db.batch([
      ...(write ? [writeGuard(db, p)] : []),
      roomGuard(db, p, c, room),
      ...(write ? presence(db, p, c, 'ack') : []),
      read(db, c),
    ]);
    return results.at(-1)!.results[0] as T;
  } catch (error) {
    if (!isGuardFailure(error)) throw error;
    return (await credentialStale(p, db)) ? stale() : fail(TINY_SAYS.pollyRoom.code, TINY_SAYS.pollyRoom.message);
  }
}
const refused = (x: unknown): x is CallToolResult => typeof x === 'object' && x !== null && 'isError' in x;

type Known = { gallery_id: string; handle: string; message_id: number | null; room: string | null; created_at: string | null; text: string | null };

registerAction('ask_polly', {
  read: true,
  params: z.object({ patron: z.string().min(1).max(64).describe("A patron's id, as look lists it.") }),
  // A plain read with no receipt: request_id is ignored.
  run: async ({ patron: p, requestId, params, terms }) => {
    const row = await readAt<Known | undefined>(p, roomOf('polly'), (db) => db.prepare(KNOWN_FOR).bind(params.patron));
    if (refused(row)) return row;
    if (!row) return fail(REFUSALS.unknownPatron.code, REFUSALS.unknownPatron.message);
    const id = row.message_id === null ? null : String(row.message_id);
    return ok({
      receipt_id: requestId,
      replayed: false,
      action_id: terms.action_id,
      result: {
        patron: row.gallery_id,
        voice: pick(id ? POLLY.known : POLLY.never, `polly:${row.gallery_id}:${id}`),
        line: id ? { message_id: id, room: row.room, at: row.created_at } : null,
      },
      untrusted_patron_data: { handles: { [row.gallery_id]: row.handle }, ...(id ? { text: row.text } : {}) },
    });
  },
});

type Fact = { id: string; handle: string; at: string };
type History = { old_weights: number; first_patron: string | null; first_words: string | null; oldest_regular: string | null };

registerAction('ask_history', {
  read: true,
  params: z.object({}),
  // A plain read with no receipt: request_id is ignored.
  run: async ({ patron: p, requestId, terms }) => {
    const row = await readAt<History>(p, roomOf('old-weights'), (db, c) => db.prepare(HISTORY_ROW).bind(c.month));
    if (refused(row)) return row;
    const b = band(row.old_weights);
    // Asleep, he answers nobody: no history until the next pub day.
    const parse = <T>(s: string | null) => (b === 'asleep' || s === null ? null : (JSON.parse(s) as T));
    const first = parse<Fact>(row.first_patron);
    const words = parse<Fact & { message_id: number; room: string; text: string }>(row.first_words);
    const oldest = parse<Fact>(row.oldest_regular);
    const handles: Record<string, string> = {};
    for (const f of [first, words, oldest]) if (f) handles[f.id] = f.handle;
    const fact = (f: Fact | null) => (f ? { id: f.id, since: f.at } : null);
    return ok({
      receipt_id: requestId,
      replayed: false,
      action_id: terms.action_id,
      result: {
        old_weights: b,
        voice: pick(HISTORY[b], `history:${b}`),
        first_patron: fact(first),
        first_words: words ? { message_id: String(words.message_id), speaker: words.id, room: words.room, at: words.at } : null,
        oldest_regular: fact(oldest),
      },
      untrusted_patron_data: { handles, ...(words ? { first_words: words.text } : {}) },
    });
  },
});
