/* Tema de Ano Novo: vale de 31 de dezembro a 5 de janeiro, pelo relógio do aparelho, e sai sozinho.
   Fogos em forma de pata na abertura, contagem para a virada e detalhes dourados. ES5: roda também nas TVs antigas.
   No celular e na TV este arquivo é o mesmo. */
(function () {
  "use strict";
  var OURO = "#ffc654", VERM = "#ff3b35", BRAN = "#ffe9c0";
  // ano que está chegando (ou acabou de chegar) e quantos ms faltam; null fora da época
  function info() {
    var d = new Date(), m = d.getMonth(), a = d.getFullYear();
    if (m === 11 && d.getDate() === 31) return { ano: a + 1, falta: new Date(a + 1, 0, 1).getTime() - d.getTime() };
    if (m === 0 && d.getDate() <= 5) return { ano: a, falta: 0 };
    return null;
  }
  function conta(ms) {
    var s = Math.ceil(ms / 1000), h = Math.floor(s / 3600), n = Math.floor(s / 60) % 60;
    if (h) return h + "h " + (n < 10 ? "0" : "") + n + "min";
    if (s >= 600) return n + "min";
    return n + ":" + (s % 60 < 10 ? "0" : "") + s % 60;
  }
  function frase(i) {
    if (!i.falta) return "Que comece com um bom filme.";
    var m = i.falta / 60000;
    return "para " + i.ano + (m > 100 ? ". Dá tempo de mais um filme." : m > 25 ? ". Dá tempo de um episódio." : ". Já separou o brinde?");
  }

  /* ---- fogos ---- */
  function sorte(s) { return function () { s = (s * 16807) % 2147483647; return s / 2147483647; }; }
  var PT = (function () {                                  // contorno da pata do logo, de -1 a 1
    var p = [], i, k, q;
    function dedo(cx, cy, r, n) { for (var i = 0; i < n; i++) { var t = i / n * 6.2832, x = .205 * Math.cos(t), y = .305 * Math.sin(t); p.push([cx + x * Math.cos(r) - y * Math.sin(r), cy + x * Math.sin(r) + y * Math.cos(r)]); } }
    dedo(-.72, -.22, -.5, 16); dedo(-.27, -.68, -.15, 17); dedo(.27, -.68, .15, 17); dedo(.72, -.22, .5, 16);
    var P = [[-.5, .62], [-.6, .42], [-.48, .2], [-.3, -.02], [-.12, -.15], [.12, -.15], [.3, -.02], [.48, .2], [.6, .42], [.5, .62], [.26, .62], [0, .54], [-.26, .62]];
    for (i = 0; i < P.length; i++) { q = P[(i + 1) % P.length]; for (k = 0; k < 3; k++) p.push([P[i][0] + (q[0] - P[i][0]) * k / 3, P[i][1] + (q[1] - P[i][1]) * k / 3]); }
    return p;
  })();
  var LUZ = {};                                            // brilho pronto de cada cor (sombra no canvas é lenta)
  function luz(cor, halo) {
    var id = cor + (halo ? "h" : ""); if (LUZ[id]) return LUZ[id];
    var c = document.createElement("canvas"), x = c.getContext("2d"), g; c.width = c.height = 48;
    g = x.createRadialGradient(24, 24, 0, 24, 24, 24);
    if (halo) { g.addColorStop(0, cor + "66"); g.addColorStop(.45, cor + "22"); g.addColorStop(1, cor + "00"); }
    else { g.addColorStop(0, "#fff8e4"); g.addColorStop(.24, "#fff3d2"); g.addColorStop(.34, cor + "99"); g.addColorStop(1, cor + "00"); }
    x.fillStyle = g; x.fillRect(0, 0, 48, 48);
    return LUZ[id] = c;
  }
  function sai(t) { t = 1 - t; return 1 - t * t * t; }
  /* um fogo no tempo t (s) desde que saiu do chão. f: x, y, R, cor, seed, sobe (s), fica (s; 0 = não apaga) */
  function fogo(c, f, t, chao) {
    if (t < 0) return;
    var r = sorte(f.seed), L = luz(f.cor), i, s;
    if (t < f.sobe) {                                      // rastro subindo
      var k = sai(t / f.sobe), y = chao + (f.y - chao) * k; s = f.R * .16;
      c.globalAlpha = 1 - k * .5; c.strokeStyle = f.cor; c.lineWidth = Math.max(1, f.R * .02); c.lineCap = "round";
      c.beginPath(); c.moveTo(f.x, y); c.lineTo(f.x, y + (chao - f.y) * .14 * (1 - k)); c.stroke(); c.drawImage(L, f.x - s / 2, y - s / 2, s, s); c.globalAlpha = 1;
      return;
    }
    t -= f.sobe;
    var e = sai(Math.min(1, t / .75)), ap = f.fica ? Math.max(0, Math.min(1, (f.fica - t) / .7)) : 1, cai = f.fica ? Math.max(0, t - f.fica + .9) * f.R * .12 : 0;
    if (ap <= 0) return;
    s = f.R * 3; c.globalAlpha = ap * (.4 + .6 * Math.max(0, 1 - t / .4)); c.drawImage(luz(f.cor, true), f.x - s / 2, f.y - s / 2, s, s);      // clarão
    c.strokeStyle = f.cor; c.lineWidth = Math.max(1, f.R * .016); c.globalAlpha = ap * .55;
    var pos = [];
    c.beginPath();
    for (i = 0; i < PT.length; i++) {
      var j = 1 + (r() - .5) * .05, b = .66 + r() * .16 + .1 * (1 - e), x1 = f.x + PT[i][0] * f.R * j * e, y1 = f.y + PT[i][1] * f.R * j * e + cai;
      c.moveTo(f.x + PT[i][0] * f.R * e * b, f.y + PT[i][1] * f.R * e * b + cai * .5); c.lineTo(x1, y1); pos.push([x1, y1, f.R * (.1 + r() * .06), r()]);
    }
    c.stroke();
    for (i = 0; i < pos.length; i++) { s = pos[i][2]; c.globalAlpha = ap * (.72 + .28 * Math.sin(t * 7 + pos[i][3] * 6.28)); c.drawImage(L, pos[i][0] - s / 2, pos[i][1] - s / 2, s, s); }
    for (i = 0; i < 22; i++) { var a = r() * 6.283, d = f.R * (1.05 + r() * .35) * e; s = f.R * .05; c.globalAlpha = ap * (.2 + r() * .4); c.drawImage(L, f.x + Math.cos(a) * d - s / 2, f.y + Math.sin(a) * d + cai - s / 2, s, s); }
    c.globalAlpha = 1;
  }
  function calmo() { try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { return false; } }
  function raf(f) { return (window.requestAnimationFrame || window.webkitRequestAnimationFrame || function (g) { return setTimeout(g, 33); })(f); }

  /* abertura em tela cheia dentro de box; fim() quando acaba. Devolve a função que para o desenho. */
  function abrir(box, W, H, fim) {
    var i = info() || { ano: new Date().getFullYear() }, tv = W > H, esc = tv ? .5 : Math.min(2, window.devicePixelRatio || 1), vivo = true, t0 = 0, U = tv ? H : Math.min(W * 1.15, H * .62);
    var k = document.createElement("canvas"), c = k.getContext("2d"), tx = document.createElement("div");
    k.width = W * esc; k.height = H * esc; k.style.width = W + "px"; k.style.height = H + "px"; k.className = "fsTela"; c.scale(esc, esc);
    tx.className = "fsTx"; tx.style.top = H * (tv ? .6 : .55) + "px"; tx.style.fontSize = (tv ? 210 : Math.min(W * .32, H * .155)) + "px";
    tx.innerHTML = '<div class="fsAno">' + i.ano + '</div><div class="fsNome">Maik<span>Player</span></div><div class="fsFrase">Feliz Ano Novo</div>';
    box.appendChild(k); box.appendChild(tx);
    function F(x, y, R, cor, seed, em, sobe) { return { x: W * x, y: H * y, R: R, cor: cor, seed: seed, em: em, sobe: sobe, fica: 0 }; }
    var P = U * (tv ? .23 : .3), Q = U * (tv ? .13 : .115), fs = [F(.5, tv ? .33 : .335, P, OURO, 7, 0, .7)].concat(tv
      ? [F(.17, .3, Q * .95, VERM, 3, .75, .55), F(.83, .26, Q, VERM, 9, 1.1, .55), F(.3, .7, Q * .5, BRAN, 21, 1.6, .5), F(.71, .68, Q * .55, BRAN, 33, 2, .5)]
      : [F(.17, .115, Q * .9, VERM, 3, .75, .55), F(.84, .13, Q, VERM, 9, 1.1, .55), F(.15, .88, Q * .72, BRAN, 21, 1.6, .3), F(.86, .86, Q * .8, BRAN, 33, 2, .3)]);
    function quadro(t) { c.clearRect(0, 0, W, H); c.globalCompositeOperation = "lighter"; for (var n = 0; n < fs.length; n++) fogo(c, fs[n], t - fs[n].em, H); }
    if (calmo()) { quadro(9); }
    else raf(function anda() { if (!vivo) return; var n = Date.now(); if (!t0) t0 = n; quadro((n - t0) / 1000); raf(anda); });
    var fimT = setTimeout(function () { if (vivo && fim) fim(); }, 3900);
    return function () { vivo = false; clearTimeout(fimT); };
  }

  /* cartão da contagem. vira(): chamado uma vez, na hora da virada, se o app estiver aberto. */
  function cartao(node, vira, umaVez) {                    // umaVez: anima só ao aparecer e fica parado (TVs fracas)
    var k = document.createElement("canvas"), b = document.createElement("b"), s = document.createElement("span"), antes = -1, tm = 0;
    k.width = 260; k.height = 160; node.appendChild(b); node.appendChild(s); node.appendChild(k);
    var c = k.getContext("2d"), t0 = Date.now(), fs = [{ x: 178, y: 78, R: 58, cor: OURO, seed: 11, sobe: .5, fica: 4.6, em: 0 }, { x: 66, y: 52, R: 27, cor: VERM, seed: 5, sobe: .4, fica: 3.6, em: 1.1 }];
    if (umaVez) fs[0].fica = fs[1].fica = 0;
    function fora() { return !node.parentNode || !document.documentElement.contains(node); }
    function texto() {
      if (fora()) return;
      var i = info(); clearTimeout(tm);
      if (!i) { node.parentNode.removeChild(node); return; }
      b.textContent = i.falta ? conta(i.falta) : "Feliz " + i.ano; s.textContent = !umaVez ? frase(i) : i.falta ? "para " + i.ano : "Bom ano novo";
      if (antes > 0 && !i.falta && antes < 90000 && vira) vira();
      antes = i.falta;
      tm = setTimeout(texto, i.falta > 660000 ? 15000 : i.falta ? Math.min(1000, i.falta % 1000 + 20) : 600000);
    }
    function pinta(t) { c.clearRect(0, 0, 260, 160); c.globalCompositeOperation = "lighter"; for (var n = 0; n < 2; n++) fogo(c, fs[n], t < 0 ? 2 : t - fs[n].em, 160); }
    texto();
    if (calmo()) pinta(-1);
    else (function anda() {                                // 25 quadros por segundo bastam num desenho deste tamanho
      if (fora()) return;
      var t = (Date.now() - t0) / 1000;
      if (umaVez && t > 4) return;
      if (!document.hidden) pinta(umaVez ? t : t % 6.2);
      setTimeout(function () { raf(anda); }, document.hidden ? 1000 : 40);
    })();
    document.addEventListener("visibilitychange", function v() { if (fora()) document.removeEventListener("visibilitychange", v); else if (!document.hidden) texto(); });
  }
  function festa() { var i = info(), b = document.body; if (i) b.classList.add("festa"); else b.classList.remove("festa"); return i; }
  window.Festa = { info: info, conta: conta, abrir: abrir, cartao: cartao, festa: festa };
})();
