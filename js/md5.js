/* MD5 of a Uint8Array, as lowercase hex. Only used to notice that an erased file changed after it was reviewed
   (same 12-character md5 prefix the desktop tool writes, so the two read each other's feedback.json). */
'use strict';
const MD5 = (() => {
  const K = new Int32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
  const S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
             5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
             4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
             6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];

  function hex(bytes) {
    const n = bytes.length;
    const total = (((n + 8) >>> 6) << 6) + 64;
    const buf = new Uint8Array(total);
    buf.set(bytes);
    buf[n] = 0x80;
    const lo = (n * 8) >>> 0, hi = Math.floor(n / 0x20000000) >>> 0;
    for (let i = 0; i < 4; i++) {
      buf[total - 8 + i] = (lo >>> (8 * i)) & 255;
      buf[total - 4 + i] = (hi >>> (8 * i)) & 255;
    }
    let a0 = 0x67452301 | 0, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476 | 0;
    const M = new Int32Array(16);
    for (let off = 0; off < total; off += 64) {
      for (let j = 0; j < 16; j++) {
        const p = off + 4 * j;
        M[j] = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24);
      }
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
        else { F = C ^ (B | ~D); g = (7 * i) & 15; }
        F = (F + A + K[i] + M[g]) | 0;
        A = D; D = C; C = B;
        B = (B + ((F << S[i]) | (F >>> (32 - S[i])))) | 0;
      }
      a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
    }
    let out = '';
    for (const v of [a0, b0, c0, d0]) {
      for (let i = 0; i < 4; i++) out += ((v >>> (8 * i)) & 255).toString(16).padStart(2, '0');
    }
    return out;
  }
  return { hex };
})();
if (typeof module !== 'undefined') module.exports = MD5;
