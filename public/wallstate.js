// The /wall page's decisions about the edit secret and the answers it gets (states §10, "Browser rules"), without
// touching the page or storage, so tests can run them. wall.js does the fetching, storing and drawing.

export const codeOf = (r) => (typeof r?.body?.error?.code === 'string' ? r.body.error.code : null);

// The draft (or check, or rewrite) may or may not have happened: no answer, an unreadable one, try_again, a 5xx
// that is not the definite `unavailable`, or turnstile_failed (whose spent token may be a racing twin's). The
// status read decides before anything else is sent.
export function unclear(r) {
  const code = codeOf(r);
  if (!r?.body || code === 'try_again' || code === 'turnstile_failed') return true;
  return r.status >= 500 && code !== 'unavailable';
}

/** The entry's text from an answer, only when the server sent it (visible entries only). */
export function textOf(body) {
  const texts = body?.untrusted_patron_data?.entries;
  const id = String(body?.entry?.entry_id);
  const t = texts != null && typeof texts === 'object' && Object.hasOwn(texts, id) ? texts[id] : null;
  return t && typeof t.name === 'string' && typeof t.message === 'string' ? { name: t.name, message: t.message } : null;
}

// The text to show with an answer: its own, else the last known one while the entry is still visible (a check
// answer carries none). `ask` says to read the status once: visible, yet no text is known.
export function textFor(body, old) {
  const own = textOf(body);
  if (own) return { text: own, ask: false };
  const visible = body?.entry?.moderation === 'visible';
  return { text: visible ? (old ?? null) : null, ask: visible && !old };
}

// On load, with each record's status read ('found', 'missing' or 'unknown'), newest first: the newest unshown
// record the server did not confirm may be a draft that never landed, so the next draft reuses its secret, and
// reads its status first when that read failed.
export function pickPending(recs, found) {
  const i = recs.findIndex((r, k) => !r?.shown && found[k] !== 'found');
  return { pending: i < 0 ? null : recs[i], mustCheck: i >= 0 && found[i] === 'unknown' };
}

/** Whether to show a confirmed entry's secret now: never once this tab or another (the stored record) has shown it. */
export const firstShowing = (rec, stored) => !rec?.shown && !stored?.shown;
