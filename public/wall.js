// The /wall page: the published Wall from /api/wall, the draft form, and this browser's own entries (states §10,
// "Browser rules"). Every name and message is a stranger's text and is set with textContent only. The edit secret is
// made here, saved before the first POST that uses it, sent only in POST bodies, and shown once.

import { wallBricks } from './boards.js';

const $ = (id) => document.getElementById(id);
const KEY = 'wall-secret:'; // one localStorage record per secret, so two tabs never overwrite each other
const OPEN = new Set(['awaiting', 'seen']);
const REWRITABLE = new Set(['paid', 'final', 'reversed']);
const STATE = {
  awaiting: 'awaiting payment',
  seen: 'payment seen, not yet confirmed',
  paid: 'paid',
  final: 'paid and final',
  expired: 'checkout closed',
  reversed: 'payment no longer confirmed',
};
const MODERATION = { visible: 'visible', hidden: 'hidden by the landlord', review: 'rewritten, waiting for the landlord' };

function el(tag, text, className) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = String(text);
  if (className) e.className = className;
  return e;
}
const chars = (s) => Array.from(s.trim()).length; // the server counts code points after trimming

// ---- requests ----

async function post(path, body) {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, body: json && typeof json === 'object' ? json : null };
  } catch {
    return { status: 0, body: null };
  }
}
const codeOf = (r) => (typeof r.body?.error?.code === 'string' ? r.body.error.code : null);
const messageOf = (r) => (typeof r.body?.error?.message === 'string' ? r.body.error.message : 'The pub did not answer.');
// The draft may or may not have committed: the status read decides before anything else is sent.
const unclear = (r) => !r.body || r.status >= 500 || codeOf(r) === 'try_again' || codeOf(r) === 'turnstile_failed';
/** The entry's text from an answer, only when the server sent it (visible entries only). */
function textOf(body, entry) {
  const texts = body?.untrusted_patron_data?.entries;
  const id = String(entry?.entry_id);
  const t = texts && Object.hasOwn(texts, id) ? texts[id] : null;
  return t && typeof t.name === 'string' && typeof t.message === 'string' ? { name: t.name, message: t.message } : null;
}

// ---- records: { secret, created, shown } per secret; never the entry's text ----

function records() {
  const out = [];
  let n;
  try {
    n = localStorage.length;
  } catch {
    n = 0; // storage unreadable: no records
  }
  for (let i = 0; i < n; i++) {
    try {
      const k = localStorage.key(i);
      if (!k?.startsWith(KEY)) continue;
      const r = JSON.parse(localStorage.getItem(k));
      if (r && r.secret === k.slice(KEY.length)) out.push(r);
    } catch {
      // one unreadable record hides only itself
    }
  }
  return out.sort((a, b) => String(b.created).localeCompare(String(a.created)));
}
/** Throws when storage refuses: a draft is never sent with a secret the browser could not keep. */
const save = (r) => localStorage.setItem(KEY + r.secret, JSON.stringify({ secret: r.secret, created: r.created, shown: !!r.shown }));
function markShown(r) {
  r.shown = true;
  try {
    save(r);
  } catch {
    // shown again on the next visit, which is the safer failure
  }
}
function newSecret() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return `wr_${btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

// ---- the published Wall, newest first, paged by next_before ----

const cursors = [null]; // cursors[i]: the `before` for page i
let page = 0;
async function loadWall() {
  const newer = $('wall-newer');
  const older = $('wall-more');
  newer.disabled = older.disabled = true;
  const before = cursors[page];
  let body = null;
  try {
    const res = await fetch(`/api/wall${before ? `?before=${encodeURIComponent(before)}` : ''}`, { signal: AbortSignal.timeout(15_000) });
    if (res.ok) body = await res.json();
  } catch {
    body = null;
  }
  newer.disabled = older.disabled = false;
  if (!body) {
    $('wall-list-say').textContent = 'The Wall could not be read just now. Try again shortly.';
    return;
  }
  const bricks = wallBricks(body);
  $('wall-list').replaceChildren(
    ...bricks.map((b) => {
      const li = el('li', null, 'brick');
      li.append(el('p', b.message), el('p', b.name, 'who'));
      return li;
    }),
  );
  $('wall-list-say').textContent = bricks.length ? '' : page ? 'No older entries.' : 'Nothing on the Wall yet. Be the first.';
  cursors[page + 1] = typeof body.next_before === 'string' ? body.next_before : null;
  newer.hidden = page === 0;
  older.hidden = !cursors[page + 1];
  $('wall-page').textContent = page || cursors[1] ? `Page ${page + 1}` : '';
}
$('wall-newer').addEventListener('click', () => {
  if (page > 0) page--;
  loadWall();
});
$('wall-more').addEventListener('click', () => {
  if (cursors[page + 1]) page++;
  loadWall();
});

// ---- one entry, as draft, status, check and rewrite answers all describe it ----

const known = new Map(); // secret -> { entry, text, say }
const drawn = new Map(); // secret -> its card on the page
const reveal = new Set(); // secrets shown on this visit (once: their records are marked shown)
let paying = null; // the secret whose entry fills the payment view

function copyButton(label, value) {
  const b = el('button', label);
  b.type = 'button';
  b.addEventListener('click', () => {
    navigator.clipboard?.writeText(value).then(
      () => (b.textContent = 'Copied'),
      () => (b.textContent = 'Copy failed: select it by hand'),
    );
  });
  return b;
}

function secretBlock(secret) {
  const box = el('div', null, 'secret');
  const p = el('p');
  p.append(el('strong', 'Your edit secret, shown once. '), 'Keep it somewhere safe: it checks a late payment and rewrites a hidden entry. This browser keeps a copy, but will not show it again.');
  const code = el('p');
  code.append(el('code', secret));
  box.append(p, code, copyButton('Copy the secret', secret));
  return box;
}

function card(secret) {
  const k = known.get(secret);
  const e = k.entry;
  const art = el('article', null, 'entry');
  art.append(el('h3', `Entry ${e.entry_id}`));
  if (reveal.has(secret)) art.append(secretBlock(secret));
  if (k.text) {
    art.append(el('p', k.text.message, 'text'), el('p', k.text.name, 'who'));
  } else if (e.moderation !== 'visible') {
    art.append(el('p', 'The text is not shown while the entry is hidden or waiting for the landlord.'));
  }
  const dl = el('dl');
  const row = (dt, dd) => dl.append(el('dt', dt), el('dd', dd));
  row('Payment', STATE[e.payment] ?? String(e.payment));
  row('Moderation', MODERATION[e.moderation] ?? String(e.moderation));
  if (OPEN.has(e.payment)) row('Checkout ends', new Date(e.expires_at).toLocaleString());
  row('Confirmed and checked', `${e.qualifying_sats} sats`);
  row('Confirmed, awaiting a second check', `${e.confirmed_unverified_sats} sats`);
  row('Unconfirmed', `${e.mempool_sats} sats`);
  if (e.checked_at) row('Last looked at', new Date(e.checked_at).toLocaleString());
  if (e.in_progress) row('Now', 'a check is running');
  if (e.next_check_after) row('Next check after', new Date(e.next_check_after).toLocaleString());
  art.append(el('p', e.note));
  if (OPEN.has(e.payment)) {
    const addr = el('p');
    addr.append('Address: ', el('code', e.address));
    art.append(addr);
  }
  art.append(dl);
  const actions = el('div', null, 'actions');
  if (OPEN.has(e.payment)) actions.append(copyButton('Copy the address', e.address));
  if (e.bip21) {
    const a = el('a', `Open in a wallet (${e.remainder_sats} sats)`);
    a.href = e.bip21;
    actions.append(a);
  }
  const pay = el('a', 'Payment page (safe to share)');
  pay.href = e.pay_url;
  actions.append(pay);
  if (e.payment !== 'final') {
    const b = el('button', 'Check payment now');
    b.type = 'button';
    b.addEventListener('click', () => checkNow(secret, b));
    actions.append(b);
  }
  art.append(actions);
  if (e.moderation === 'hidden' && REWRITABLE.has(e.payment)) art.append(rewriteForm(secret));
  const say = el('p', k.say ?? '', 'say');
  say.setAttribute('role', 'status');
  say.tabIndex = -1;
  art.append(say);
  return art;
}

/** Store what an answer says about an entry and redraw its card. A check answer carries no text: the last one stays. */
function learn(secret, body, say, keepText = true) {
  const text = textOf(body, body.entry) ?? (keepText ? known.get(secret)?.text ?? null : null);
  known.set(secret, { entry: body.entry, text, say });
  const old = drawn.get(secret);
  if (!old?.isConnected) return render();
  const next = card(secret);
  old.replaceWith(next);
  drawn.set(secret, next);
  if (say) next.querySelector('.say').focus();
}
/** A message on a card, leaving the rest (and any half-typed rewrite) as it is. */
function note(secret, text) {
  known.get(secret).say = text;
  const s = drawn.get(secret)?.querySelector('.say');
  if (!s) return;
  s.textContent = text;
  s.focus();
}
const draw = (secret) => {
  const a = card(secret);
  drawn.set(secret, a);
  return a;
};

function render() {
  drawn.clear();
  const mine = records().filter((r) => known.has(r.secret) && r.secret !== paying);
  $('wall-mine').replaceChildren(
    ...(unread ? [el('p', 'Some entries could not be read just now. Reload the page to try again.', 'say')] : []),
    ...(mine.length ? mine.map((r) => draw(r.secret)) : unread ? [] : [el('p', 'None yet.')]),
  );
  if (paying && known.has(paying)) {
    const h = el('h2', 'Tip the pub to publish');
    h.tabIndex = -1;
    const again = el('button', 'Draft another', 'ghost');
    again.type = 'button';
    again.addEventListener('click', () => {
      paying = null;
      $('wall-form').hidden = false;
      say('');
      render();
      $('wall-name').focus();
    });
    $('wall-result').replaceChildren(h, draw(paying), again);
  } else {
    $('wall-result').replaceChildren();
  }
}

/** A confirmed acceptance (new, replayed or recovered): the secret is shown the first time only. */
function accepted(rec, body, message) {
  if (!rec.shown) {
    reveal.add(rec.secret);
    markShown(rec);
  }
  if (pending?.secret === rec.secret) {
    pending = null; // the next draft gets a new secret
    mustCheck = false;
  }
  paying = rec.secret;
  known.set(rec.secret, { entry: body.entry, text: textOf(body, body.entry), say: null });
  $('wall-form').reset();
  counters();
  $('wall-form').hidden = true;
  say(message);
  render();
  $('wall-result').querySelector('h2')?.focus();
}

// ---- the draft form ----

let pending = null; // { secret, created, shown }: the secret the next draft is sent with, saved before it is sent
let mustCheck = false; // an unclear answer: read the status before sending again
let busy = false;
let widget = null;
const say = (text) => ($('wall-say').textContent = text);

function counters() {
  for (const id of ['wall-name', 'wall-message']) {
    const out = $(`${id}-count`);
    const n = chars($(id).value);
    const max = Number(out.dataset.max);
    out.textContent = `${n}/${max}`;
    out.toggleAttribute('data-over', n > max);
  }
}
$('wall-name').addEventListener('input', counters);
$('wall-message').addEventListener('input', counters);

/** After an unclear answer: true when the same secret may be sent again (status 404); false when it was drafted or the status is unknown. */
async function settle(rec) {
  const s = await post('/wall/status', { edit_secret: rec.secret });
  if (s.status === 200 && s.body?.entry) {
    accepted(rec, s.body, 'Your entry was drafted after all.');
    return false;
  }
  if (codeOf(s) === 'not_found') {
    mustCheck = false;
    return true;
  }
  say('The pub could not say whether your last draft went through. Try again shortly: it will be checked first.');
  return false;
}

function resetWidget() {
  if (widget !== null) window.turnstile.reset(widget);
}

$('wall-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (busy) return;
  const name = $('wall-name').value;
  const message = $('wall-message').value;
  if (chars(name) > 32 || chars(message) > 280) {
    say('The name takes up to 32 characters and the message up to 280.');
    return;
  }
  if (widget !== null && !window.turnstile.getResponse(widget)) {
    say('Wait for the human check to pass, then send.');
    return;
  }
  if (!pending) {
    const rec = { secret: newSecret(), created: new Date().toISOString(), shown: false };
    try {
      save(rec);
    } catch {
      say('This browser will not keep the edit secret (storage is off or full), so nothing was sent.');
      return;
    }
    pending = rec;
  }
  const rec = pending; // bound once: nothing below may switch secrets mid-send
  busy = true;
  const submit = $('wall-form').querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    if (mustCheck && !(await settle(rec))) return;
    say('Sending…');
    const token = widget !== null ? (window.turnstile.getResponse(widget) ?? '') : '';
    const r = await post('/wall/draft', { name, message, accept_rules: true, edit_secret: rec.secret, turnstile: token });
    if (r.status === 200 && r.body?.entry) {
      accepted(rec, r.body, r.body.replayed ? 'Your entry was already drafted: here it is.' : 'Drafted. Pay within 24 hours to publish it.');
    } else if (codeOf(r) === 'conflict') {
      // That secret already has an entry (another tab's): show it, and draft this text with a new secret.
      pending = null;
      const s = await post('/wall/status', { edit_secret: rec.secret });
      if (s.status === 200 && s.body?.entry) {
        if (!rec.shown) {
          reveal.add(rec.secret);
          markShown(rec);
        }
        learn(rec.secret, s.body, null);
      }
      say('This browser had already drafted an entry with that secret (see Your entries). Send again to draft this text as a new entry.');
    } else if (unclear(r)) {
      mustCheck = true;
      if (await settle(rec)) say(codeOf(r) === 'turnstile_failed' ? messageOf(r) : 'Nothing was drafted. Send again when ready.');
    } else {
      say(messageOf(r));
    }
  } finally {
    busy = false;
    submit.disabled = false;
    resetWidget();
  }
});

// ---- late check and rewrite ----

async function checkNow(secret, button) {
  button.disabled = true;
  const r = await post('/wall/check', { edit_secret: secret });
  if (r.status === 200 && r.body?.entry) {
    learn(secret, r.body, r.body.note ?? 'Checked.');
  } else if (r.body?.entry) {
    learn(secret, r.body, messageOf(r)); // too_soon, already_final, daily_cap: the facts and the next time, no retry
  } else if (unclear(r)) {
    // Perhaps accepted before the answer was lost: read the status, never retry.
    await refresh(secret, 'The pub could not confirm the check. This is the latest status.');
  } else {
    button.disabled = false;
    note(secret, messageOf(r));
  }
}

function rewriteForm(secret) {
  const f = el('form');
  const id = `rw-${known.get(secret).entry.entry_id}`;
  f.append(el('p', 'The landlord hid this entry. You may rewrite it for free; the new text waits for the landlord.'));
  for (const [field, label] of [['name', 'New name'], ['message', 'New message']]) {
    const wrap = el('div', null, 'field');
    const l = el('label', label);
    l.htmlFor = `${id}-${field}`;
    const input = el(field === 'name' ? 'input' : 'textarea');
    input.id = `${id}-${field}`;
    input.name = field;
    input.required = true;
    wrap.append(l, input);
    f.append(wrap);
  }
  const b = el('button', 'Send the rewrite');
  b.type = 'submit';
  f.append(b);
  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (b.disabled) return;
    const name = f.elements.name.value;
    const message = f.elements.message.value;
    if (chars(name) > 32 || chars(message) > 280) return note(secret, 'The name takes up to 32 characters and the message up to 280.');
    b.disabled = true;
    const v = known.get(secret).entry.mod_version;
    const r = await post('/wall/rewrite', { edit_secret: secret, expected_version: v, name, message });
    if (r.status === 200 && r.body?.entry) learn(secret, r.body, 'Rewritten. It waits for the landlord.', false);
    else if (r.body?.entry) await refresh(secret, messageOf(r)); // stale_version and the rest: the state (and text, if visible) as it is now
    else if (unclear(r)) await refresh(secret, 'The pub could not confirm the rewrite. This is the latest status.');
    else {
      b.disabled = false;
      note(secret, messageOf(r));
    }
  });
  return f;
}

// ---- status reads ----

/** Reads one record's status: 'found', 'missing' (404) or 'unknown'. */
async function refresh(secret, say = null) {
  const r = await post('/wall/status', { edit_secret: secret });
  if (r.status === 200 && r.body?.entry) {
    learn(secret, r.body, say, false);
    return 'found';
  }
  if (codeOf(r) === 'not_found') return 'missing';
  if (known.has(secret)) note(secret, 'The status could not be read just now.');
  return 'unknown';
}

let unread = false; // some record's status could not be read on load

async function start() {
  loadWall();
  // Held until every record is read, so a send cannot race the choice of secret below.
  busy = true;
  const submit = $('wall-form').querySelector('button[type="submit"]');
  submit.disabled = true;
  const el0 = document.querySelector('.cf-turnstile');
  if (el0 && window.turnstile) {
    widget = window.turnstile.render(el0, { sitekey: el0.dataset.sitekey, action: el0.dataset.action, theme: 'dark' });
  } else if (el0) {
    $('wall-form').querySelector('fieldset').disabled = true;
    say('The human check could not load, so drafting is unavailable here. The Wall can still be read.');
  }
  const recs = records();
  const found = await Promise.all(recs.map((r) => refresh(r.secret)));
  recs.forEach((r, i) => {
    if (found[i] === 'found' && !r.shown) {
      reveal.add(r.secret); // a draft whose answer was lost: recovered, and its secret shown this once
      markShown(r);
    }
  });
  // The newest unshown record the server did not confirm is a draft that may not have landed: the next one reuses
  // its secret, reading its status first when that read failed.
  const i = recs.findIndex((r, k) => !r.shown && found[k] !== 'found');
  pending = i < 0 ? null : recs[i];
  mustCheck = i >= 0 && found[i] === 'unknown';
  unread = found.includes('unknown');
  busy = false;
  submit.disabled = false;
  render();
}

start();
