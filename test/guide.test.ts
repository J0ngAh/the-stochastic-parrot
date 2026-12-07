import { describe, expect, it } from 'vitest';
import { TIP_CAP } from '../src/economy/tokens';
import { PATRON_TOOLS } from '../src/tools';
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
    for (const tool of PATRON_TOOLS) expect(res.raw).toContain(`<code>${tool}</code>`);
    expect(res.raw).toContain(`up to ${TIP_CAP} a day`);
    expect(res.raw).toContain(`${SATS} sats`);
  });

  it('answers HEAD and leaves other methods unrouted', async () => {
    expect((await send('/guide', { method: 'HEAD' })).status).toBe(200);
    expect((await send('/guide', { method: 'POST' })).status).toBe(404);
  });
});
