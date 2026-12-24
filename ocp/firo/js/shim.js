/* The engine expects two browser features that the bare JavaScript runtime does not have.
   Random numbers come from ChaCha20, keyed from Python's secrets module before every call. */
(function () {
  'use strict';
  globalThis.structuredClone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  let key = null, count = 0, left = [];
  const rot = (x, n) => (x << n) | (x >>> (32 - n));
  const quarter = (s, a, b, c, d) => { s[a] += s[b]; s[d] = rot(s[d] ^ s[a], 16); s[c] += s[d]; s[b] = rot(s[b] ^ s[c], 12); s[a] += s[b]; s[d] = rot(s[d] ^ s[a], 8); s[c] += s[d]; s[b] = rot(s[b] ^ s[c], 7); };
  const block = () => { const s = new Uint32Array(16); s.set([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]); s.set(key, 4); s[12] = count++; const w = s.slice(); for (let i = 0; i < 10; i++) { quarter(w, 0, 4, 8, 12); quarter(w, 1, 5, 9, 13); quarter(w, 2, 6, 10, 14); quarter(w, 3, 7, 11, 15); quarter(w, 0, 5, 10, 15); quarter(w, 1, 6, 11, 12); quarter(w, 2, 7, 8, 13); quarter(w, 3, 4, 9, 14); } return w.map((x, i) => x + s[i]); };
  globalThis.firoSeed = hex => { key = Uint32Array.from({ length: 8 }, (_, i) => parseInt(hex.slice(i * 8, i * 8 + 8), 16)); count = 0; left = []; };
  globalThis.firoBlock = () => { count = 0; return [...block()]; }; /* for the published test vector */
  globalThis.crypto = { getRandomValues(a) { if (!key) throw new Error('No random seed'); for (let i = 0; i < a.length; i++) { if (!left.length) left = [...block()]; a[i] = left.pop(); } return a; } };
})();
