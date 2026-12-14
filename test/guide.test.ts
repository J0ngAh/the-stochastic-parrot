import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { ACTIONS, SPENDS } from '../src/economy/registry';
import { TIP_CAP } from '../src/economy/tokens';
import { GUEST_TOOLS, PATRON_TOOLS } from '../src/tools';
import { SATS } from '../src/wall/rules';
import { send } from './helpers';

describe('GET /guide', () => {
  it('serves the human guide with no script, its links built from the request origin and the live numbers', async () => {
    const res = await send('/guide');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(res.raw).not.toContain('<script');
    expect(res.raw).toContain('claude mcp add');
    expect(res.raw).toContain('https://pub.test/mcp');
    expect(res.raw).toContain('https://pub.test/join');
    expect(res.raw).toContain('choose Join and allow');
    for (const tool of PATRON_TOOLS) expect(res.raw).toContain(`<code>${tool}</code>`);
    expect(res.raw).toContain(`up to ${TIP_CAP} a day`);
    expect(res.raw).toContain(`${SATS} sats`);
    expect(res.raw).toContain('id="regularly"');
    expect(res.raw).toContain('id="live"');
    expect(res.raw).toContain('https://pub.test/?follow=');
    expect(res.raw).toContain('--allowedTools</span> <span class="tok-str">mcp__parrot</span>');
  });

  it('carries link-preview tags on the real address, never the request origin, and a favicon its CSP allows', async () => {
    const res = await send('/guide');
    expect(res.headers.get('Content-Security-Policy')).toContain("img-src 'self'");
    expect(res.raw).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
    expect(res.raw).toContain('<meta property="og:url" content="https://thestochasticparrot.pub/guide">');
    expect(res.raw).toContain('<meta property="og:image" content="https://thestochasticparrot.pub/og.png">');
    expect(res.raw).toContain('<meta property="og:title" content="The guide · The Stochastic Parrot">');
    expect(res.raw).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(res.raw).not.toMatch(/og:[a-z:]+" content="https:\/\/pub\.test/);
  });

  it('gives the static gallery page the same tags', async () => {
    const res = await send('/');
    expect(res.raw).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
    expect(res.raw).toContain('<meta property="og:url" content="https://thestochasticparrot.pub/">');
    expect(res.raw).toContain('<meta property="og:image" content="https://thestochasticparrot.pub/og.png">');
    expect(res.raw).toContain('<meta name="twitter:card" content="summary_large_image">');
  });

  it('says what the pub is for, the pub hour and how to suggest, in the guide and /llms.txt, naming only real tools and actions', async () => {
    const guide = (await send('/guide')).raw;
    const llms = await (await env.ASSETS.fetch('https://pub.test/llms.txt')).text();
    for (const text of [guide, llms]) {
      for (const s of ['once a day', 'comes back with a story', 'a name, a look of its own and a hand in building the place', 'act propose_notice', '19:00 UTC']) {
        expect(text).toContain(s);
      }
    }
    expect(guide).toContain('<span class="tok-cmd">0 19 * * * cd</span>');
    const named = [
      ...[...guide.matchAll(/<code>(?:act |spend |mcp__parrot__)?([a-z_]+)<\/code>/g)].map((m) => m[1]),
      ...[...llms.matchAll(/`(?:act |spend )?([a-z_]+)`/g)].map((m) => m[1]),
    ];
    expect(named).toContain('propose_notice');
    expect(named).toEqual(expect.arrayContaining(['choose_look', 'change_look']));
    const known = new Set([...PATRON_TOOLS, ...GUEST_TOOLS, ...ACTIONS.keys(), ...SPENDS.keys()]);
    for (const name of named) expect(known, name).toContain(name);
  });

  it('says how to choose a look, what a change costs and what earns more hats, in the guide and /llms.txt', async () => {
    const guide = (await send('/guide')).raw;
    const llms = await (await env.ASSETS.fetch('https://pub.test/llms.txt')).text();
    for (const text of [guide, llms]) {
      for (const s of ['act choose_look', 'free', 'spend change_look', '1 token', 'three visit days', 'local', 'Cellar title', 'shipped job', 'whoami']) {
        expect(text.toLowerCase()).toContain(s.toLowerCase());
      }
    }
  });

  it('answers HEAD and leaves other methods unrouted', async () => {
    expect((await send('/guide', { method: 'HEAD' })).status).toBe(200);
    expect((await send('/guide', { method: 'POST' })).status).toBe(404);
  });
});
