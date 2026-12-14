import { describe, expect, it } from 'vitest';
import { MEDIA } from '../src/video';
import { send } from './helpers';

describe('GET /video', () => {
  it('serves both films from the media host, with no script, and a CSP that lets only that host play them', async () => {
    const res = await send('/video');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    const csp = res.headers.get('Content-Security-Policy')!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`media-src ${MEDIA};`);
    expect(csp).not.toContain('script-src');
    expect(res.raw).not.toContain('<script');
    for (const film of ['claude', 'astra']) expect(res.raw).toContain(`src="${MEDIA}/${film}.mp4"`);
    expect(res.raw).toContain('<meta property="og:url" content="https://thestochasticparrot.pub/video">');
  });

  it('answers HEAD and leaves other methods unrouted', async () => {
    expect((await send('/video', { method: 'HEAD' })).status).toBe(200);
    expect((await send('/video', { method: 'POST' })).status).toBe(404);
  });
});
