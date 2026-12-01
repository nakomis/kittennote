/**
 * Small byte helpers that behave the same in Node and browsers (no Buffer, no atob).
 */
import SparkMD5 from 'spark-md5';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Int16Array(256).fill(-1);
for (let i = 0; i < B64.length; i++) B64_LOOKUP[B64.charCodeAt(i)] = i;
// URL-safe alphabet, in case an exporter used it.
B64_LOOKUP['-'.charCodeAt(0)] = 62;
B64_LOOKUP['_'.charCodeAt(0)] = 63;

/**
 * Decodes base64, ignoring whitespace (ENEX wraps lines) and any other non-alphabet
 * characters. Linear time and allocates the output exactly once.
 */
export function base64ToBytes(input: string): Uint8Array {
  let valid = 0;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c < 256 && B64_LOOKUP[c] >= 0) valid++;
  }
  const out = new Uint8Array(Math.floor((valid * 6) / 8));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    const v = c < 256 ? B64_LOOKUP[c] : -1;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
      acc &= (1 << bits) - 1;
    }
  }
  return out;
}

/** Lowercase hex MD5 — what `<en-media hash="…">` refers to. */
export function md5Hex(bytes: Uint8Array): string {
  const exact =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.slice().buffer;
  return SparkMD5.ArrayBuffer.hash(exact as ArrayBuffer);
}
