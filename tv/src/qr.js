/* Maik Player — gerador de QR code (ES5, modo byte, correção M ou L, versões 1–10) */
(function () {
  "use strict";
  // [blocos grupo1, dados grupo1, blocos grupo2, dados grupo2, ec por bloco]
  var M = [null, [1, 16, 0, 0, 10], [1, 28, 0, 0, 16], [1, 44, 0, 0, 26], [2, 32, 0, 0, 18], [2, 43, 0, 0, 24], [4, 27, 0, 0, 16],
    [4, 31, 0, 0, 18], [2, 38, 2, 39, 22], [3, 36, 2, 37, 22], [4, 43, 1, 44, 26]];
  // correção L: menos quadradinhos no mesmo tamanho (cards pequenos sobre o vídeo)
  var L = [null, [1, 19, 0, 0, 7], [1, 34, 0, 0, 10], [1, 55, 0, 0, 15], [1, 80, 0, 0, 20], [1, 108, 0, 0, 26], [2, 68, 0, 0, 18],
    [2, 78, 0, 0, 20], [2, 97, 0, 0, 24], [2, 116, 0, 0, 30], [2, 68, 2, 69, 18]];
  var ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  var EXP = [], LOG = [], i, x = 1;
  for (i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
  for (i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  function gmul(a, b) { return a && b ? EXP[LOG[a] + LOG[b]] : 0; }
  function rsGen(n) {
    var g = [1], j, k;
    for (j = 0; j < n; j++) {
      var ng = [];
      for (k = 0; k <= g.length; k++) ng[k] = (k < g.length ? g[k] : 0) ^ (k > 0 ? gmul(g[k - 1], EXP[j]) : 0);
      g = ng;
    }
    return g; // g[0] = coeficiente de maior grau... (ordem: g[0]=1)
  }
  function rsEc(data, n) {
    var g = rsGen(n), r = data.slice(), j, k;
    for (j = 0; j < n; j++) r.push(0);
    for (j = 0; j < data.length; j++) {
      var c = r[j];
      if (c) for (k = 0; k < g.length; k++) r[j + k] ^= gmul(g[k], c);
    }
    return r.slice(data.length);
  }
  function utf8(s) {
    var o = [], j, c;
    s = unescape(encodeURIComponent(s));
    for (j = 0; j < s.length; j++) { c = s.charCodeAt(j); o.push(c & 255); }
    return o;
  }
  function bch(v, poly, bits) {
    var d = v << (bits), p = poly, top = 0, t = poly;
    while (t) { top++; t >>= 1; }
    while (true) {
      var dl = 0, tt = d; while (tt) { dl++; tt >>= 1; }
      if (dl < top) break;
      d ^= p << (dl - top);
    }
    return (v << bits) | d;
  }
  function make(text, low) {
    var bytes = utf8(text), ver, info;
    for (ver = 1; ver <= 10; ver++) {
      info = (low ? L : M)[ver];
      var cap = info[0] * info[1] + info[2] * info[3];
      var need = 4 + (ver < 10 ? 8 : 16) + bytes.length * 8;
      if (need <= cap * 8) break;
    }
    if (ver > 10) throw new Error("texto longo demais para o QR");
    var dataCw = info[0] * info[1] + info[2] * info[3];
    // fluxo de bits
    var bits = [];
    function put(v, n) { for (var b = n - 1; b >= 0; b--) bits.push((v >>> b) & 1); }
    put(4, 4); put(bytes.length, ver < 10 ? 8 : 16);
    bytes.forEach(function (b) { put(b, 8); });
    var tot = dataCw * 8;
    for (var t = 0; t < 4 && bits.length < tot; t++) bits.push(0);
    while (bits.length % 8) bits.push(0);
    var cw = [];
    for (var q = 0; q < bits.length; q += 8) { var v = 0; for (var w = 0; w < 8; w++) v = (v << 1) | bits[q + w]; cw.push(v); }
    for (var pad = 0; cw.length < dataCw; pad++) cw.push(pad % 2 ? 0x11 : 0xec);
    // blocos + correção
    var blocks = [], ecs = [], pos = 0, b2;
    for (b2 = 0; b2 < info[0] + info[2]; b2++) {
      var len = b2 < info[0] ? info[1] : info[3];
      var blk = cw.slice(pos, pos + len); pos += len;
      blocks.push(blk); ecs.push(rsEc(blk, info[4]));
    }
    var out = [], maxLen = Math.max(info[1], info[3]);
    for (q = 0; q < maxLen; q++) blocks.forEach(function (bk) { if (q < bk.length) out.push(bk[q]); });
    for (q = 0; q < info[4]; q++) ecs.forEach(function (e) { out.push(e[q]); });
    // matriz
    var size = ver * 4 + 17, m = [], fn = [], r, c;
    for (r = 0; r < size; r++) { m.push([]); fn.push([]); for (c = 0; c < size; c++) { m[r].push(0); fn[r].push(false); } }
    function setF(rr, cc, val) { m[rr][cc] = val ? 1 : 0; fn[rr][cc] = true; }
    function finder(rr, cc) {
      for (var a = -1; a <= 7; a++) for (var bb = -1; bb <= 7; bb++) {
        var y = rr + a, xx = cc + bb;
        if (y < 0 || y >= size || xx < 0 || xx >= size) continue;
        var on = (a >= 0 && a <= 6 && (bb === 0 || bb === 6)) || (bb >= 0 && bb <= 6 && (a === 0 || a === 6)) || (a >= 2 && a <= 4 && bb >= 2 && bb <= 4);
        setF(y, xx, on);
      }
    }
    finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
    for (q = 8; q < size - 8; q++) { setF(6, q, q % 2 === 0); setF(q, 6, q % 2 === 0); }
    var al = ALIGN[ver];
    al.forEach(function (ay) { al.forEach(function (ax) {
      if ((ay === 6 && ax === 6) || (ay === 6 && ax === size - 7) || (ay === size - 7 && ax === 6)) return;
      for (var a = -2; a <= 2; a++) for (var bb = -2; bb <= 2; bb++) setF(ay + a, ax + bb, Math.max(Math.abs(a), Math.abs(bb)) !== 1);
    }); });
    setF(size - 8, 8, true); // módulo escuro
    // reserva formato
    for (q = 0; q < 9; q++) { if (!fn[8][q]) setF(8, q, false); if (!fn[q][8]) setF(q, 8, false); }
    for (q = 0; q < 8; q++) { setF(8, size - 1 - q, false); setF(size - 1 - q, 8, false); }
    // versão
    if (ver >= 7) {
      var vb = bch(ver, 0x1f25, 12);
      for (q = 0; q < 18; q++) {
        var bit = (vb >> q) & 1, a1 = Math.floor(q / 3), b1 = q % 3 + size - 11;
        setF(a1, b1, bit); setF(b1, a1, bit);
      }
    }
    // dados em zigue-zague
    var allBits = [];
    out.forEach(function (byte) { for (var k = 7; k >= 0; k--) allBits.push((byte >> k) & 1); });
    var bi = 0, up = true;
    for (c = size - 1; c > 0; c -= 2) {
      if (c === 6) c--;
      for (var s = 0; s < size; s++) {
        r = up ? size - 1 - s : s;
        for (var d = 0; d < 2; d++) {
          var cc2 = c - d;
          if (fn[r][cc2]) continue;
          m[r][cc2] = bi < allBits.length ? allBits[bi] : 0; bi++;
        }
      }
      up = !up;
    }
    // máscaras
    var MASKS = [
      function (y, xx) { return (y + xx) % 2 === 0; }, function (y) { return y % 2 === 0; }, function (y, xx) { return xx % 3 === 0; },
      function (y, xx) { return (y + xx) % 3 === 0; }, function (y, xx) { return (Math.floor(y / 2) + Math.floor(xx / 3)) % 2 === 0; },
      function (y, xx) { return (y * xx) % 2 + (y * xx) % 3 === 0; }, function (y, xx) { return ((y * xx) % 2 + (y * xx) % 3) % 2 === 0; },
      function (y, xx) { return ((y + xx) % 2 + (y * xx) % 3) % 2 === 0; }];
    function apply(mk) {
      var mm = [];
      for (var y = 0; y < size; y++) { mm.push(m[y].slice()); for (var xx = 0; xx < size; xx++) if (!fn[y][xx] && MASKS[mk](y, xx)) mm[y][xx] ^= 1; }
      var fb = bch(((low ? 1 : 0) << 3) | mk, 0x537, 10) ^ 0x5412; // nível M = 00, L = 01
      for (var k = 0; k < 15; k++) {
        var bt = (fb >> k) & 1;
        // cópia 1 (em volta do localizador superior esquerdo)
        if (k < 6) mm[k][8] = bt; else if (k === 6) mm[7][8] = bt; else if (k === 7) mm[8][8] = bt; else if (k === 8) mm[8][7] = bt; else mm[8][14 - k] = bt;
        // cópia 2
        if (k < 8) mm[8][size - 1 - k] = bt; else mm[size - 15 + k][8] = bt;
      }
      mm[size - 8][8] = 1;
      return mm;
    }
    function penalty(mm) {
      var p = 0, y, xx, k, run, dark = 0;
      for (y = 0; y < size; y++) {
        for (var dir = 0; dir < 2; dir++) {
          run = 1;
          for (xx = 1; xx < size; xx++) {
            var a = dir ? mm[xx][y] : mm[y][xx], b = dir ? mm[xx - 1][y] : mm[y][xx - 1];
            if (a === b) { run++; if (run === 5) p += 3; else if (run > 5) p++; } else run = 1;
          }
        }
      }
      for (y = 0; y < size - 1; y++) for (xx = 0; xx < size - 1; xx++) {
        var v2 = mm[y][xx]; if (v2 === mm[y][xx + 1] && v2 === mm[y + 1][xx] && v2 === mm[y + 1][xx + 1]) p += 3;
      }
      var pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0], pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
      for (y = 0; y < size; y++) for (xx = 0; xx <= size - 11; xx++) {
        var h1 = true, h2 = true, v1 = true, vv2 = true;
        for (k = 0; k < 11; k++) {
          if (mm[y][xx + k] !== pat1[k]) h1 = false; if (mm[y][xx + k] !== pat2[k]) h2 = false;
          if (mm[xx + k][y] !== pat1[k]) v1 = false; if (mm[xx + k][y] !== pat2[k]) vv2 = false;
        }
        p += 40 * ((h1 ? 1 : 0) + (h2 ? 1 : 0) + (v1 ? 1 : 0) + (vv2 ? 1 : 0));
      }
      for (y = 0; y < size; y++) for (xx = 0; xx < size; xx++) dark += mm[y][xx];
      p += Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
      return p;
    }
    var best = null, bp = 1e9;
    for (var mk = 0; mk < 8; mk++) { var cand = apply(mk), pp = penalty(cand); if (pp < bp) { bp = pp; best = cand; } }
    return best;
  }
  // devolve um SVG (string) com margem de 4 módulos
  var last = { k: null, v: "" };                         // a tela de conta redesenha a cada tecla: guarda o último QR
  function svg(text, px, dark, light) {
    var key = text + "|" + px + "|" + dark + "|" + light;
    if (last.k === key) return last.v;
    last.v = svg0(text, px, dark, light); last.k = key;
    return last.v;
  }
  function svg0(text, px, dark, light) {
    var mm = make(text), n = mm.length, q = 4, tot = n + q * 2, d = "";
    for (var y = 0; y < n; y++) for (var xx = 0; xx < n; xx++) if (mm[y][xx]) d += "M" + (xx + q) + " " + (y + q) + "h1v1h-1z";
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + px + '" height="' + px + '" viewBox="0 0 ' + tot + " " + tot + '" shape-rendering="crispEdges">' +
      '<rect width="' + tot + '" height="' + tot + '" fill="' + (light || "#fff") + '"/><path d="' + d + '" fill="' + (dark || "#000") + '"/></svg>';
  }
  window.FlixQR = { matrix: make, svg: svg };
})();
