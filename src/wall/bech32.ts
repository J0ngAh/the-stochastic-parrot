// Mainnet SegWit addresses for the Wall's pool (BIP173 bech32 for v0, BIP350 bech32m for v1+), checked before an
// address reaches D1. Only what every wallet can pay is accepted: v0 with a 20- or 32-byte program (P2WPKH, P2WSH)
// and v1 with 32 bytes (P2TR).

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32 = 1;
const BECH32M = 0x2bc830a3;

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}

/** 5-bit groups to bytes; null when the padding is longer than 4 bits or not zero. */
function toBytes(data: number[]): number[] | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const v of data) {
    acc = ((acc << 5) | v) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return bits >= 5 || (acc << (8 - bits)) & 0xff ? null : out;
}

/** The address in lower case when it is a mainnet address the pool accepts, else null. Mixed case is refused. */
export function poolAddress(raw: string): string | null {
  if (raw.length < 14 || raw.length > 90 || (raw !== raw.toLowerCase() && raw !== raw.toUpperCase())) return null;
  const s = raw.toLowerCase();
  const sep = s.lastIndexOf('1');
  if (s.slice(0, sep) !== 'bc' || s.length - sep - 1 < 7) return null;
  const data = [...s.slice(sep + 1)].map((c) => CHARSET.indexOf(c));
  if (data.includes(-1)) return null;
  const hrp = [...'bc'].map((c) => c.charCodeAt(0));
  const check = polymod([...hrp.map((c) => c >> 5), 0, ...hrp.map((c) => c & 31), ...data]);
  const version = data[0];
  if (check !== (version === 0 ? BECH32 : BECH32M)) return null;
  const program = toBytes(data.slice(1, -6));
  if (!program) return null;
  const ok = version === 0 ? program.length === 20 || program.length === 32 : version === 1 && program.length === 32;
  return ok ? s : null;
}
