import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { ipPrefix, placeKey, sha256Hex, underDailyCaps } from '../src/auth';

describe('ipPrefix', () => {
  it('keeps an IPv4 address whole, and folds IPv4-mapped IPv6 back to it', () => {
    expect(ipPrefix('1.2.3.4')).toBe('1.2.3.4');
    expect(ipPrefix('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(ipPrefix('::FFFF:102:304')).toBe('1.2.3.4');
    expect(ipPrefix('0:0:0:0:0:ffff:0102:0304')).toBe('1.2.3.4');
  });

  it('counts an IPv6 address by its /56, whatever its spelling', () => {
    const net = ipPrefix('2001:db8:1:2a00::1');
    expect(net).toBe('2001:db8:1:2a00::/56');
    expect(ipPrefix('2001:0DB8:0001:2AFF:ffff:ffff:ffff:ffff')).toBe(net);
    expect(ipPrefix('2001:db8:1:2aff::')).toBe(net);
    expect(ipPrefix('2001:db8:1:2b00::1')).not.toBe(net);
    expect(ipPrefix('::1')).toBe('0:0:0:0::/56');
  });

  it('gives anything it cannot parse back as it came, never a shared or NaN bucket', () => {
    for (const raw of ['unknown', '1:2:3', 'zz::1', '1::2::3', '1:2:3:4:5:6:7:8:9', '::ffff:1.2.3.999', '300.1.1.1', '']) {
      expect(ipPrefix(raw)).toBe(raw);
    }
  });
});

describe('placeKey', () => {
  it('is 16 hex of a keyed MAC: the same for one network, different per network and per secret, not a bare hash', async () => {
    const key = await placeKey('s1', '2001:db8:1:2a00::1');
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(await placeKey('s1', '2001:db8:1:2aff::9')).toBe(key);
    expect(await placeKey('s1', '2001:db8:1:2b00::1')).not.toBe(key);
    expect(await placeKey('s2', '2001:db8:1:2a00::1')).not.toBe(key);
    expect(await placeKey('s1', '::ffff:1.2.3.4')).toBe(await placeKey('s1', '1.2.3.4'));
    expect(await placeKey('s1', '1.2.3.4')).not.toBe((await sha256Hex('1.2.3.4')).slice(0, 16));
  });

  it('refuses to run without a secret', async () => {
    await expect(placeKey('', '1.2.3.4')).rejects.toThrow();
  });
});

describe('underDailyCaps', () => {
  const n = async (kind: string) => (await env.DB.prepare("SELECT n FROM daily_caps WHERE day = date('now') AND kind = ?").bind(kind).first<number>('n')) ?? 0;

  it('counts every cap or none: a full one spends nothing of the others', async () => {
    expect(await underDailyCaps(env.DB, [['udc:a', 2], ['udc:b', 1]])).toBe(true);
    expect(await underDailyCaps(env.DB, [['udc:a', 2], ['udc:b', 1]])).toBe(false);
    expect([await n('udc:a'), await n('udc:b')]).toEqual([1, 1]);
    expect(await underDailyCaps(env.DB, [['udc:c', 5], ['udc:b', 1]])).toBe(false);
    expect(await n('udc:c')).toBe(0); // rolled back, no row left behind
  });
});
