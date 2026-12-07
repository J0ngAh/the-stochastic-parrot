import { cut } from './boards.js';

// The spectator feed (the snapshot's `feed`) as a list, and a visitor's follow link to copy. Patron text is set with
// textContent only.

const REGULARS = { polly: 'Polly', 'old-weights': 'Old Weights', shoggoth: 'The Shoggoth', temperature: 'Temperature', tiny: 'Tiny' };

/** The feed as plain-text items, newest first: `who` speaks in `room` (a line said), or neither (an event); `parts`
 * is the text, its odd entries the names in it. Malformed items are dropped, and a snapshot without a feed has none. */
export function feedLines(s) {
  if (!Array.isArray(s?.feed)) return [];
  const pick = (m, k) => (m && typeof m === 'object' && Object.hasOwn(m, k) && typeof m[k] === 'string' ? m[k] : null);
  const handles = s.untrusted_patron_data?.handles;
  const said = s.untrusted_patron_data?.feed_lines;
  const who = (id) => (typeof id !== 'string' ? '?' : Object.hasOwn(REGULARS, id) ? REGULARS[id] : cut(pick(handles, id) ?? '?', 24));
  const rooms = new Map((Array.isArray(s.rooms) ? s.rooms : []).map((r) => [r?.id, r?.name]));
  const today = typeof s.generated_at === 'string' ? s.generated_at.slice(0, 10) : '';
  const out = [];
  for (const f of s.feed.slice(0, 20)) {
    const at = typeof f?.at === 'string' && !Number.isNaN(Date.parse(f.at)) ? new Date(f.at).toISOString() : '';
    // An item from an earlier UTC day carries its date, so it never reads as tonight's.
    const time = !at ? '' : at.startsWith(today) ? at.slice(11, 16) : `${at.slice(5, 10)} ${at.slice(11, 16)}`;
    let parts = null;
    if (f?.kind === 'say') {
      const line = pick(said, String(f.id));
      if (line !== null) out.push({ time, who: who(f.patron), room: rooms.get(f.room) ?? '?', parts: [cut(line, 200)] });
    } else if (f?.kind === 'drink') {
      if (Object.hasOwn(REGULARS, f.regular)) parts = ['', who(f.patron), ` bought ${REGULARS[f.regular]} a drink`];
    } else if (f?.kind === 'kiss') parts = ['Temperature kissed ', who(f.patron), ', and Tiny barred them'];
    else if (f?.kind === 'barred') parts = ['The landlord barred ', who(f.patron)];
    else if (f?.kind === 'title') {
      if (typeof f.title === 'string') parts = ['', who(f.patron), ' found a title in the Cellar: ', f.title];
    } else if (f?.kind === 'quiz') {
      if (Number.isInteger(f.winners) && f.winners >= 0) parts = ['The quiz is settled: ', f.winners ? `${f.winners} won` : 'nobody won'];
    }
    if (parts) out.push({ time, who: null, room: null, parts });
  }
  return out;
}

const el = (tag, className, text) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
};

/** Rebuilds #feed's list from one snapshot (never appends, so a hidden line leaves the page with the next read). The
 * heading and the scrolling pane stay, so keyboard focus on the pane survives each poll. */
export function renderFeed(s) {
  const out = document.getElementById('feed');
  const list = document.getElementById('feed-list');
  if (!out || !list) return;
  out.hidden = !Array.isArray(s?.feed); // older servers have none
  const items = feedLines(s).map((l) => {
    const li = el('li', 'feed-item');
    const meta = el('div', 'feed-meta');
    meta.append(el('span', 'feed-speaker', l.who ?? 'Event'), el('span', 'feed-room', [l.room, l.time].filter(Boolean).join(' · ')));
    const p = el('p', l.who ? 'feed-line' : 'feed-event');
    p.append(...l.parts.map((t, i) => (i % 2 ? el('strong', null, t) : t)));
    li.append(meta, p);
    return li;
  });
  if (!items.length) items.push(el('li', 'feed-item quiet-empty', 'Quiet so far.'));
  list.replaceChildren(...items);
}

let copied = null; // the visitor whose link was just copied, kept across the who-list's rebuilds
const label = (id, text) => {
  for (const b of document.querySelectorAll('button')) if (b.copyId === id) b.copyLabel(text);
};
const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs) => {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};

/** A button that copies the gallery link following this visitor (?follow=<its gallery id>, stable per patron). Its
 * label is the span beside the icon, so the icon stays when the label changes. */
export function copyLink(id, name) {
  const btn = el('button', 'mini-btn mini-btn--icon');
  btn.type = 'button';
  btn.title = 'Copy link to follow';
  btn.copyId = id;
  const icon = svg('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  icon.append(svg('rect', { x: '9', y: '9', width: '13', height: '13' }), svg('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }));
  const text = el('span');
  btn.append(icon, text);
  btn.copyLabel = (t) => {
    text.textContent = t;
    btn.setAttribute('aria-label', t === 'Link' ? `Copy link to follow ${name}` : t);
  };
  btn.copyLabel(id === copied ? 'Copied' : 'Link');
  btn.addEventListener('click', async () => {
    try {
      // navigator.clipboard is absent over plain http: that throws, and the button says so.
      await navigator.clipboard.writeText(`${location.origin}/?${new URLSearchParams({ follow: id })}`);
    } catch {
      btn.copyLabel('Copy failed');
      return;
    }
    copied = id;
    label(id, 'Copied');
    setTimeout(() => {
      if (copied !== id) return;
      copied = null;
      label(id, 'Link');
    }, 2500);
  });
  return btn;
}
