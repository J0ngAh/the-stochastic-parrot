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

/** What anyone holding the link may know: the address, what is still owed, and three disjoint figures. */
export function payFacts(r: PayRow, origin: string) {
  const covered = r.payment === 'paid' || r.payment === 'final';
  const remainder = covered ? 0 : Math.max(0, MIN_SATS - (r.confirmed_sats + r.mempool_sats));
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
  };
}

const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' };
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function wallPage(request: Request, db: D1Database, payId: string): Promise<Response> {
  const row = /^[0-9a-f]{32}$/.test(payId)
    ? await db.prepare(`SELECT ${PAY_COLUMNS} FROM wall_entries WHERE pay_id = ?`).bind(payId).first<PayRow>()
    : null;
  if (!row) return new Response('Not found\n', { status: 404, headers: HEADERS });
  const facts = { ...payFacts(row, new URL(request.url).origin), rules: RULES };
  if ((request.headers.get('Accept') ?? '').includes('application/json')) return Response.json(facts, { headers: HEADERS });
  const e = (v: string | number) => escape(String(v));
  const prompt = facts.bip21
    ? `<p>Send at least <b>${e(facts.remainder_sats)} sats</b> more to:</p><p><code>${e(facts.address)}</code></p>
<p><a href="${e(facts.bip21)}">Open in a wallet</a></p>`
    : `<p>The minimum is covered. Address: <code>${e(facts.address)}</code></p>`;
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
  return new Response(html, { headers: { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
}
