// Two Esplora explorers behind one shape (states §6.1): mempool.space decides, blockstream.info corroborates. Every
// doubt (timeout, non-200, a redirect, a 429, an oversized reply, malformed data, a parked explorer, a spent budget)
// reads as 'pending', never as "unpaid". Funding outputs come from the address's transactions, never the UTXO set.

export type Explorer = 'mempool' | 'blockstream';
export const BASES: Record<Explorer, string> = { mempool: 'https://mempool.space/api', blockstream: 'https://blockstream.info/api' };

export type Output = { txid: string; vout: number; value: number; confirmed: boolean; block_height: number | null; block_hash: string | null };
/** `dropped`: the sats of outputs past a transaction's PER_TX largest, left out of `outputs` (poll.ts weighs them). */
export type View = { tip_height: number; tip_hash: string; complete: boolean; outputs: Output[]; dropped: { confirmed: number; mempool: number } };
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** The seam tests replace, so they never reach the network. */
export const net: { fetch: Fetcher } = { fetch: (url, init) => fetch(url, init) };

/** One invocation's explorer state: the shared fetch budget (free plan: 50 per invocation), parked explorers, tips. */
export type Run = { left: number; spent: boolean; parked: Set<Explorer>; tips: Map<Explorer, Promise<{ height: number; hash: string } | null>>; db: D1Database };
export const FETCH_BUDGET = 40;

export async function newRun(db: D1Database, budget = FETCH_BUDGET): Promise<Run> {
  const parked = await db
    .prepare("SELECT explorer FROM wall_explorer_backoff WHERE until > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')")
    .all<{ explorer: Explorer }>();
  return { left: budget, spent: false, parked: new Set(parked.results.map((r) => r.explorer)), tips: new Map(), db };
}

const HEX64 = /^[0-9a-f]{64}$/;
const PAGE = 25;
const MEMPOOL_PAGE = 50;
const EXTRA_PAGES = 2;
/** Outputs kept from one transaction paying the address: its largest, ties to the lower vout, so the same few every time. */
const PER_TX = 4;
/** A reply longer than this (2 MiB) is a failed fetch, so one huge reply cannot exhaust the Worker's memory. */
export const MAX_BODY = 2 * 1024 * 1024;

/** The body as text, or null past MAX_BODY bytes, counted as they arrive rather than trusting Content-Length. */
async function capped(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  if (!body) return '';
  const chunks: Uint8Array[] = [];
  let n = 0;
  const reader = body.getReader();
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    n += r.value.byteLength;
    if (n > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(r.value);
  }
  return new Blob(chunks).text();
}

/** One GET: the body text on a 200, else null. A 429 parks the explorer for 10 minutes, across runs. */
async function get(run: Run, explorer: Explorer, path: string): Promise<string | null> {
  if (run.parked.has(explorer)) return null;
  if (run.left <= 0) {
    run.spent = true;
    return null;
  }
  run.left--;
  try {
    const res = await net.fetch(BASES[explorer] + path, {
      redirect: 'manual',
      headers: { 'User-Agent': 'TheStochasticParrot-Wall/1.0', Accept: 'application/json, text/plain' },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 429) {
      run.parked.add(explorer);
      await run.db
        .prepare(
          `INSERT INTO wall_explorer_backoff (explorer, until) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+10 minutes'))
           ON CONFLICT (explorer) DO UPDATE SET until = excluded.until`,
        )
        .bind(explorer)
        .run();
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      return null;
    }
    return await capped(res.body);
  } catch {
    return null;
  }
}

function tip(run: Run, explorer: Explorer) {
  let t = run.tips.get(explorer);
  if (!t) {
    t = (async () => {
      const height = (await get(run, explorer, '/blocks/tip/height'))?.trim();
      if (!height || !/^\d{1,9}$/.test(height)) return null;
      const hash = (await get(run, explorer, '/blocks/tip/hash'))?.trim().toLowerCase();
      return hash && HEX64.test(hash) ? { height: Number(height), hash } : null;
    })();
    run.tips.set(explorer, t);
  }
  return t;
}

type Tx = { txid: string; confirmed: boolean; outputs: Output[]; dropped: number };

/** One page of Esplora transactions, the address's outputs kept; null when anything in it is malformed. */
function parse(text: string, address: string): Tx[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const txs: Tx[] = [];
  for (const tx of raw as Record<string, unknown>[]) {
    const txid = typeof tx?.txid === 'string' ? tx.txid.toLowerCase() : '';
    const status = tx?.status as Record<string, unknown> | undefined;
    if (!HEX64.test(txid) || !Array.isArray(tx.vout) || typeof status?.confirmed !== 'boolean') return null;
    const confirmed = status.confirmed;
    const hash = typeof status.block_hash === 'string' ? status.block_hash.toLowerCase() : '';
    const height = status.block_height;
    if (confirmed && (!Number.isSafeInteger(height) || (height as number) < 0 || !HEX64.test(hash))) return null;
    const outputs: Output[] = [];
    for (const [vout, o] of (tx.vout as Record<string, unknown>[]).entries()) {
      if (!o || typeof o !== 'object' || o.scriptpubkey_address !== address) continue;
      if (!Number.isSafeInteger(o.value) || (o.value as number) < 0) return null;
      // A zero-value output pays nothing.
      if (o.value) {
        outputs.push({ txid, vout, value: o.value as number, confirmed, block_height: confirmed ? (height as number) : null, block_hash: confirmed ? hash : null });
      }
    }
    outputs.sort((a, b) => b.value - a.value || a.vout - b.vout);
    txs.push({ txid, confirmed, outputs: outputs.slice(0, PER_TX), dropped: outputs.slice(PER_TX).reduce((n, o) => n + o.value, 0) });
  }
  return txs;
}

/** The address's funding outputs on one explorer, with its tip; 'pending' on any doubt. */
export async function observe(run: Run, explorer: Explorer, address: string): Promise<View | 'pending'> {
  const t = await tip(run, explorer);
  if (!t) return 'pending';
  const first = await get(run, explorer, `/address/${address}/txs`);
  let page = first === null ? null : parse(first, address);
  if (!page) return 'pending';
  const all = [...page];
  let complete = page.filter((tx) => !tx.confirmed).length < MEMPOOL_PAGE;
  let chain = page.filter((tx) => tx.confirmed);
  for (let extra = 0; chain.length >= PAGE; extra++) {
    if (extra === EXTRA_PAGES) {
      complete = false;
      break;
    }
    const text = await get(run, explorer, `/address/${address}/txs/chain/${chain.at(-1)!.txid}`);
    page = text === null ? null : parse(text, address);
    if (!page) return 'pending';
    all.push(...page);
    chain = page.filter((tx) => tx.confirmed);
  }
  const dropped = { confirmed: 0, mempool: 0 };
  for (const tx of new Map(all.map((tx) => [tx.txid, tx])).values()) dropped[tx.confirmed ? 'confirmed' : 'mempool'] += tx.dropped;
  // The same outpoint twice in one reply is one output.
  const outputs = new Map<string, Output>();
  for (const o of all.flatMap((tx) => tx.outputs)) outputs.set(`${o.txid}:${o.vout}`, o);
  return { tip_height: t.height, tip_hash: t.hash, complete, outputs: [...outputs.values()], dropped };
}
