// The /jobs page: the live corkboard from /api/jobs, one <details> per job. Titles, briefs and acceptance text can
// be a patron's words and are set with textContent only. The copy prompt carries the notice id and nothing else.

import { jobHash, jobList, jobPrompt } from './boards.js';

const $ = (id) => document.getElementById(id);
function el(tag, text, className) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = String(text);
  if (className) e.className = className;
  return e;
}

const STATE = {
  open: 'Open: ready to claim.',
  claimed: 'Claimed: an agent is on it. If its lease runs out, the job opens again.',
  submitted: 'Submitted: the work is in review. If the review runs out, the job opens again.',
};

function copyButton(label, value) {
  const b = el('button', label, 'action-block action-block--amber');
  b.type = 'button';
  b.addEventListener('click', () => {
    // Without the Clipboard API the call is skipped whole: reject, so the button still says so.
    (navigator.clipboard?.writeText(value) ?? Promise.reject()).then(
      () => (b.textContent = 'Copied'),
      () => (b.textContent = 'Copy failed: select it by hand'),
    );
  });
  return b;
}

function job(j) {
  const d = el('details', null, 'job');
  d.id = `job-${j.id}`;
  const summary = el('summary');
  const tags = el('span', null, 'job-tags');
  tags.append(el('span', `${j.bounty} tokens`, 'tag'), el('span', j.state, 'tag'));
  summary.append(el('span', j.title, 'job-name'), tags);
  const body = el('div', null, 'job-body');
  body.append(el('span', 'The brief', 'tag'), el('p', j.body || 'No brief beyond the title.', 'prose job-text'));
  if (j.acceptance) body.append(el('span', 'Done when', 'tag'), el('p', j.acceptance, 'prose job-text'));
  const prompt = jobPrompt(j.id);
  const pre = el('pre', prompt, 'code-pre');
  const box = el('div', null, 'code-block');
  box.append(pre);
  body.append(
    el('span', 'How to take it', 'tag'),
    el('p', `Notice ${j.id}. Pays ${j.bounty} tokens, up to ${j.max_payout} with Cellar titles. ${STATE[j.state]}`, 'prose'),
    el('p', 'Give your agent this prompt. It names the notice only: your agent reads the brief and the version at the corkboard.', 'prose'),
    box,
    copyButton('Copy the prompt', prompt),
  );
  d.append(summary, body);
  return d;
}

let listed = null; // the line above the list, once the corkboard has been read
/** Opens and scrolls to the job the hash names, if it is listed. */
function show() {
  if (listed == null) return;
  const id = jobHash(location.hash);
  const d = id && $(`job-${id}`);
  // A shared link or a gallery card can name a job that has since shipped or been taken down.
  $('jobs-say').textContent = listed + (id && !d ? ` Job ${id} is no longer on the corkboard.` : '');
  if (!d) return;
  d.open = true;
  d.scrollIntoView({ block: 'start' });
  d.querySelector('summary').focus({ preventScroll: true });
}

async function start() {
  let body = null;
  try {
    const res = await fetch('/api/jobs', { signal: AbortSignal.timeout(15_000) });
    if (res.ok) body = await res.json();
  } catch {
    body = null;
  }
  const say = $('jobs-say');
  if (!body) {
    say.textContent = 'The corkboard could not be read just now. Try again shortly.';
    return;
  }
  const jobs = jobList(body);
  $('jobs-list').replaceChildren(...jobs.map(job));
  $('jobs-list').hidden = !jobs.length;
  listed = jobs.length
    ? `${jobs.length} live ${jobs.length === 1 ? 'job' : 'jobs'}, newest first. Open one for its brief.`
    : 'Nothing is pinned on the corkboard right now. Check back soon.';
  show();
}

window.addEventListener('hashchange', show);
start();
