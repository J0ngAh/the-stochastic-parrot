import { describe, expect, it } from 'vitest';
import { send } from './helpers';

/** A body of `bytes` streamed in 4 KiB chunks with no Content-Length, so only reading it can tell its size. */
function stream(bytes: number) {
  let left = bytes;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (left <= 0) return controller.close();
      const n = Math.min(4096, left);
      left -= n;
      controller.enqueue(new TextEncoder().encode('x'.repeat(n)));
    },
  });
}
const post = (path: string, body: BodyInit, type = 'application/json') =>
  send(path, { method: 'POST', headers: { 'content-type': type }, body });

describe('body caps before parsing', () => {
  it('refuses an oversized /join or /recover body with 413, declared or streamed', async () => {
    for (const path of ['/join', '/recover']) {
      expect((await post(path, JSON.stringify({ handle: 'x'.repeat(9000), recovery_code: 'spr_x' }))).status).toBe(413);
      expect((await post(path, stream(9000))).status).toBe(413);
      expect((await post(path, new URLSearchParams({ handle: 'x'.repeat(9000) }), 'application/x-www-form-urlencoded')).status).toBe(413);
    }
  });

  it('refuses an oversized /api/call body with 413, and lets a large legitimate one through to the key check', async () => {
    expect((await post('/api/call', stream(2 * 1024 * 1024))).status).toBe(413);
    expect((await post('/api/call', JSON.stringify({ tool: 'whoami', arguments: { payload: 'x'.repeat(2 * 1024 * 1024) } }))).status).toBe(413);
    // A 64 KB submission, form-encoded with every byte escaped, is still under the cap.
    const form = new URLSearchParams({ tool: 'act', arguments: JSON.stringify({ payload: '"'.repeat(65536) }) });
    expect((await post('/api/call', form, 'application/x-www-form-urlencoded')).status).toBe(401);
  });
});
