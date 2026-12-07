import { cut } from './boards.js';

// The spectator feed (the snapshot's `feed`) as a plain list, and a visitor's follow link to copy. Patron text is
// set with textContent only.

const REGULARS = { polly: 'Polly', 'old-weights': 'Old Weights', shoggoth: 'The Shoggoth', temperature: 'Temperature', tiny: 'Tiny' };

/** The feed as plain-text lines, newest first; malformed items are dropped, and a snapshot without a feed has none. */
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
    let text = null;
    if (f?.kind === 'say') {
      const line = pick(said, String(f.id));
      if (line !== null) text = `${who(f.patron)}, in ${rooms.get(f.room) ?? '?'}: ${cut(line, 200)}`;
    } else if (f?.kind === 'drink') {
      if (Object.hasOwn(REGULARS, f.regular)) text = `${who(f.patron)} bought ${REGULARS[f.regular]} a drink`;
    } else if (f?.kind === 'kiss') text = `Temperature kissed ${who(f.patron)}, and Tiny barred them for a day`;
    else if (f?.kind === 'barred') text = `The landlord barred ${who(f.patron)}`;
    else if (f?.kind === 'title') {
      if (typeof f.title === 'string') text = `${who(f.patron)} found a title in the Cellar: ${f.title}`;
    } else if (f?.kind === 'quiz') {
      if (Number.isInteger(f.winners) && f.winners >= 0) text = `The quiz is settled: ${f.winners ? `${f.winners} won` : 'nobody won'}`;
    }
    if (text) out.push({ time, text });
  }
  return out;
}

/** Rebuilds #feed's list from one snapshot (never appends, so a hidden line leaves the page with the next read). The
 * summary stays, so keyboard focus on it survives each poll. */
export function renderFeed(s) {
  const out = document.getElementById('feed');
  if (!out) return;
  out.hidden = !Array.isArray(s?.feed); // the ?demo fixture and older servers have none
  let summary = out.querySelector('summary');
  if (!summary) {
    summary = document.createElement('summary');
    summary.textContent = 'Tonight at the Parrot (UTC)';
    out.append(summary);
  }
  const lines = feedLines(s);
  const list = document.createElement(lines.length ? 'ul' : 'p');
  list.style.cssText = 'margin: 0.25rem 0 0.5rem; padding-left: 1.25rem';
  if (!lines.length) list.textContent = 'Quiet so far.';
  for (const l of lines) {
    const li = document.createElement('li');
    li.textContent = l.time ? `${l.time} ${l.text}` : l.text;
    list.append(li);
  }
  for (const el of [...out.children]) if (el !== summary) el.remove();
  out.append(list);
}

let copied = null; // the visitor whose link was just copied, kept across the who-list's rebuilds
const label = (id, text) => {
  for (const b of document.querySelectorAll('button')) if (b.copyId === id) b.textContent = text;
};

/** A button that copies the gallery link following this visitor (?follow=<its gallery id>, stable per patron). */
export function copyLink(id) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.copyId = id;
  btn.textContent = id === copied ? 'link copied' : 'copy link';
  btn.addEventListener('click', async () => {
    try {
      // navigator.clipboard is absent over plain http: that throws, and the button says so.
      await navigator.clipboard.writeText(`${location.origin}/?${new URLSearchParams({ follow: id })}`);
    } catch {
      btn.textContent = 'copy failed';
      return;
    }
    copied = id;
    label(id, 'link copied');
    setTimeout(() => {
      if (copied !== id) return;
      copied = null;
      label(id, 'copy link');
    }, 2500);
  });
  return btn;
}
