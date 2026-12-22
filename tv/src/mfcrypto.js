/* Maik Player — criptografia leve (ES5, funciona em TVs antigas sem WebCrypto)
 * SHA-256 + HMAC-SHA256 (RFC 2104) e uma "caixa selada":
 *   chaves derivadas: kEnc = HMAC(k,"mf-enc"), kMac = HMAC(k,"mf-mac")
 *   cifra: fluxo HMAC(kEnc, iv||contador) XOR texto (PRF em modo contador)
 *   integridade: tag = HMAC(kMac, iv||cifrado) (encrypt-then-MAC, 128 bits)
 * Usada para o celular entregar à TV o acesso e a lista IPTV pelo QR code
 * sem que o servidor (nem quem administra o banco) consiga ler.
 */
(function (root) {
  "use strict";
  var K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];

  function sha256(msg) {
    var l = msg.length, n = ((l + 9 + 63) >> 6) << 6, m = new Uint8Array(n), i, j;
    for (i = 0; i < l; i++) m[i] = msg[i];
    m[l] = 0x80;
    var bits = l * 8;
    m[n - 4] = (bits >>> 24) & 255; m[n - 3] = (bits >>> 16) & 255; m[n - 2] = (bits >>> 8) & 255; m[n - 1] = bits & 255;
    m[n - 5] = Math.floor(l / 0x20000000) & 255;
    var h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    var w = new Array(64);
    for (j = 0; j < n; j += 64) {
      for (i = 0; i < 16; i++) w[i] = (m[j + i * 4] << 24) | (m[j + i * 4 + 1] << 16) | (m[j + i * 4 + 2] << 8) | m[j + i * 4 + 3];
      for (i = 16; i < 64; i++) {
        var a0 = w[i - 15], a1 = w[i - 2];
        var s0 = ((a0 >>> 7) | (a0 << 25)) ^ ((a0 >>> 18) | (a0 << 14)) ^ (a0 >>> 3);
        var s1 = ((a1 >>> 17) | (a1 << 15)) ^ ((a1 >>> 19) | (a1 << 13)) ^ (a1 >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      var a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (i = 0; i < 64; i++) {
        var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + K[i] + w[i]) | 0;
        var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        var mj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + mj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }
    var out = new Uint8Array(32), hs = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (i = 0; i < 8; i++) { out[i * 4] = (hs[i] >>> 24) & 255; out[i * 4 + 1] = (hs[i] >>> 16) & 255; out[i * 4 + 2] = (hs[i] >>> 8) & 255; out[i * 4 + 3] = hs[i] & 255; }
    return out;
  }
  function concat() {
    var n = 0, i, j, o = 0;
    for (i = 0; i < arguments.length; i++) n += arguments[i].length;
    var r = new Uint8Array(n);
    for (i = 0; i < arguments.length; i++) for (j = 0; j < arguments[i].length; j++) r[o++] = arguments[i][j];
    return r;
  }
  function hmac(key, msg) {
    if (key.length > 64) key = sha256(key);
    var ik = new Uint8Array(64), ok = new Uint8Array(64), i;
    for (i = 0; i < 64; i++) { var b = i < key.length ? key[i] : 0; ik[i] = b ^ 0x36; ok[i] = b ^ 0x5c; }
    return sha256(concat(ok, sha256(concat(ik, msg))));
  }
  function utf8(s) {
    var t = unescape(encodeURIComponent(String(s))), r = new Uint8Array(t.length);
    for (var i = 0; i < t.length; i++) r[i] = t.charCodeAt(i);
    return r;
  }
  function fromUtf8(b) {
    var s = "";
    for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return decodeURIComponent(escape(s));
  }
  function b64u(b) {
    var s = "";
    for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function unb64u(t) {
    t = String(t).replace(/-/g, "+").replace(/_/g, "/");
    while (t.length % 4) t += "=";
    var s = atob(t), r = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) r[i] = s.charCodeAt(i);
    return r;
  }
  function hex(b) { var s = ""; for (var i = 0; i < b.length; i++) s += (b[i] < 16 ? "0" : "") + b[i].toString(16); return s; }
  function rand(n) {
    var r = new Uint8Array(n);
    var c = root.crypto || root.msCrypto;
    if (c && c.getRandomValues) c.getRandomValues(r);
    else throw new Error("sem gerador aleatório seguro");
    return r;
  }
  function stream(kEnc, iv, n) {
    var out = new Uint8Array(n), ctr = 0, o = 0;
    while (o < n) {
      var blk = hmac(kEnc, concat(iv, new Uint8Array([(ctr >>> 24) & 255, (ctr >>> 16) & 255, (ctr >>> 8) & 255, ctr & 255])));
      for (var i = 0; i < 32 && o < n; i++) out[o++] = blk[i];
      ctr++;
    }
    return out;
  }
  function keys(k) { return { e: hmac(k, utf8("mf-enc")), m: hmac(k, utf8("mf-mac")) }; }
  // texto -> "e1.<base64url(iv|cifrado|tag)>"
  function seal(k, text) {
    var ks = keys(k), iv = rand(16), pt = utf8(text), s = stream(ks.e, iv, pt.length), ct = new Uint8Array(pt.length);
    for (var i = 0; i < pt.length; i++) ct[i] = pt[i] ^ s[i];
    var tag = hmac(ks.m, concat(iv, ct)).subarray(0, 16);
    return "e1." + b64u(concat(iv, ct, tag));
  }
  // devolve o texto, ou null se a chave estiver errada / dado adulterado
  function open(k, box) {
    if (typeof box !== "string" || box.indexOf("e1.") !== 0) return null;
    var raw; try { raw = unb64u(box.slice(3)); } catch (e) { return null; }
    if (raw.length < 32) return null;
    var ks = keys(k), iv = raw.subarray(0, 16), ct = raw.subarray(16, raw.length - 16), tag = raw.subarray(raw.length - 16);
    var exp = hmac(ks.m, concat(iv, ct)), diff = 0;
    for (var i = 0; i < 16; i++) diff |= exp[i] ^ tag[i];      // comparação em tempo constante
    if (diff) return null;
    var s = stream(ks.e, iv, ct.length), pt = new Uint8Array(ct.length);
    for (var j = 0; j < ct.length; j++) pt[j] = ct[j] ^ s[j];
    try { return fromUtf8(pt); } catch (e) { return null; }
  }
  // número de 2 dígitos que o aparelho e o celular calculam da mesma chave, para a pessoa conferir
  function num2(k, id) { var h = hmac(k, utf8("mf-num|" + id)); return String(10 + ((h[0] << 8 | h[1]) % 90)); }
  root.MFCrypto = { sha256: sha256, hmac: hmac, seal: seal, open: open, num2: num2, rand: rand, b64u: b64u, unb64u: unb64u, utf8: utf8, fromUtf8: fromUtf8, hex: hex };
})(typeof window !== "undefined" ? window : this);
