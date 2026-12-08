import { MIN_SATS, RULES } from './rules';

// The payment page, GET /wall/pay/<pay_id> (states §4.3): a locator, not a credential, so it is safe to hand to a
// sponsor. It shows server facts about one address and never the entry's text. View only: the late check needs
// the author (§4.4). The same facts go into wall_draft's answer and read_wall's `mine`.

/** An entry's payment columns, with the effective state: an unpaid checkout past its deadline reads `expired`. */
export const PAY_COLUMNS = `id, pay_id, address, expires_at, qualifying_sats, confirmed_sats, mempool_sats,
  CASE WHEN payment IN ('awaiting', 'seen') AND expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') THEN 'expired'
       ELSE payment END AS payment`;
export type PayRow = {
  id: number;
  pay_id: string;
  address: string;
  expires_at: string;
  qualifying_sats: number;
  confirmed_sats: number;
  mempool_sats: number;
  payment: string;
};

const btc = (sats: number) => `${Math.floor(sats / 1e8)}.${String(sats % 1e8).padStart(8, '0')}`;

/** What to do now, by state: only an open checkout asks for money, and unconfirmed coins never read as covered. */
function note(r: PayRow, remainder: number): string {
  switch (r.payment) {
    case 'paid':
    case 'final':
      return 'Paid: the minimum is covered and confirmed.';
    case 'expired':
      return 'This checkout has closed: send nothing more to this address. If a payment was sent before it closed, the author can ask the pub to check again.';
    case 'reversed':
      return 'The payment is no longer confirmed on the chain and the pub is watching for it. Send nothing more without asking the author.';
  }
  if (remainder > 0) return `Send at least ${remainder} sats more to this address.`;
  if (r.confirmed_sats < MIN_SATS) return 'Enough is on its way but not yet confirmed. Wait for it; send more only if it is dropped.';
  return 'The minimum has arrived and is waiting for its second check.';
}

/** What anyone holding the link may know: the address, what is still owed, and three disjoint figures. */
export function payFacts(r: PayRow, origin: string) {
  const open = r.payment === 'awaiting' || r.payment === 'seen';
  // What is still needed if everything unconfirmed confirms, so a pending payment is not asked for twice.
  const remainder = open ? Math.max(0, MIN_SATS - (r.confirmed_sats + r.mempool_sats)) : 0;
  return {
    pay_url: `${origin}/wall/pay/${r.pay_id}`,
    address: r.address,
    payment: r.payment,
    expires_at: r.expires_at,
    min_sats: MIN_SATS,
    remainder_sats: remainder,
    bip21: remainder ? `bitcoin:${r.address}?amount=${btc(remainder)}&label=The%20Stochastic%20Parrot` : null,
    qualifying_sats: r.qualifying_sats,
    confirmed_unverified_sats: Math.max(0, r.confirmed_sats - r.qualifying_sats),
    mempool_sats: r.mempool_sats,
    note: note(r, remainder),
  };
}

const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff' };
// The page loads nothing (img-src for the browser's own favicon request) and runs no script.
const CSP = "default-src 'none'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function wallPage(request: Request, db: D1Database, payId: string): Promise<Response> {
  const row = /^[0-9a-f]{32}$/.test(payId)
    ? await db.prepare(`SELECT ${PAY_COLUMNS} FROM wall_entries WHERE pay_id = ?`).bind(payId).first<PayRow>()
    : null;
  if (!row) return new Response('Not found\n', { status: 404, headers: HEADERS });
  const facts = { ...payFacts(row, new URL(request.url).origin), rules: RULES };
  if ((request.headers.get('Accept') ?? '').includes('application/json')) return Response.json(facts, { headers: HEADERS });
  const e = (v: string | number) => escape(String(v));
  const prompt = facts.bip21
    ? `<p><b>${e(facts.note)}</b></p><p><code>${e(facts.address)}</code></p>
<p><a href="${e(facts.bip21)}">Open in a wallet</a></p>`
    : `<p><b>${e(facts.note)}</b></p><p>Address: <code>${e(facts.address)}</code></p>`;
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>The Wall: payment</title></head>
<body><h1>A tip for the Wall</h1>
<p>State: <b>${e(facts.payment)}</b>. Checkout ends ${e(facts.expires_at)}.</p>
${prompt}
<ul><li>Confirmed and checked: ${e(facts.qualifying_sats)} sats</li>
<li>Confirmed, awaiting a second check: ${e(facts.confirmed_unverified_sats)} sats</li>
<li>Unconfirmed: ${e(facts.mempool_sats)} sats</li></ul>
<p>${e(facts.rules)}</p></body></html>
`;
  return new Response(html, { headers: { ...HEADERS, 'Content-Security-Policy': CSP, 'Content-Type': 'text/html; charset=utf-8' } });
}
