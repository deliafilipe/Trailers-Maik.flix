(function () {
  "use strict";
  var $ = function (i) { return document.getElementById(i); }, v = $("v"), cur = null, k = 0, list = [], grupos = [], cards = {}, testing = false, depth = 0;
  var TOM = { "Buster Keaton": "#7a4a12", "Carlitos": "#5a2a6e", "Aventura e suspense": "#7d0009", "Animações clássicas": "#0d5a63", "Animações Blender": "#1c4f8a" };
  function el(t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; }
  function im(u, bad) { var i = document.createElement("img"); i.alt = ""; i.decoding = "async"; i.onerror = bad || function () { i.remove(); }; i.src = u; return i; }
  function info(i) { return i.ano + " · " + i.min + " min · " + i.grupo; }
  // capa: cartaz original; sem cartaz (ou se ele falhar), quadro do filme com o título
  function card(i) {
    var b = el("button", "c"); b.setAttribute("aria-label", i.titulo + ", " + i.ano); b.style.setProperty("--k", TOM[i.grupo]);
    function design() { b.innerHTML = ""; b.classList.add("d"); var g = im(i.img); g.loading = "lazy"; b.appendChild(g); var n = el("span", "n", i.titulo); n.appendChild(el("small", "", String(i.ano))); b.appendChild(n); b.appendChild(el("i")); }
    if (i.cartaz) { var p = im(i.cartaz, design); p.loading = "lazy"; b.appendChild(p); b.appendChild(el("i")); } else design();
    b.onclick = function () { open(i); }; (cards[i.id] = cards[i.id] || []).push(b); return b;
  }
  function row(t, l, grid) { var s = el("section"); s.appendChild(el("h2", "", t)); var r = el("div", grid ? "grid" : "r"); l.forEach(function (i) { r.appendChild(card(i)); }); s.appendChild(r); return s; }
  function by(g) { return list.filter(function (i) { return i.grupo === g; }); }
  function home(g) {
    var m = $("m"); m.innerHTML = ""; $("bg").innerHTML = ""; cards = {};
    [].forEach.call($("ch").children, function (b) { b.className = b.dataset.g === g ? "on" : ""; b.setAttribute("aria-pressed", b.dataset.g === g); });
    if (g) { m.appendChild(row(g, by(g), true)); return; }
    var dq = list.filter(function (i) { return i.destaque; }), h = dq[Math.floor(Date.now() / 864e5) % dq.length], x = el("div", "x"), box = el("div"), t = el("div", "two"), a = el("button", "w", "▶\u00a0 Assistir"), b = el("button", "", "Detalhes");
    box.id = "hero"; box.appendChild(im(h.cartaz)); box.appendChild(el("div", "g")); x.appendChild(el("h1", "", h.titulo)); x.appendChild(el("div", "m", h.ano + " · " + h.min + " min")); a.onclick = function () { open(h, true); }; b.onclick = function () { open(h); }; t.appendChild(a); t.appendChild(b); x.appendChild(t); box.appendChild(x); m.appendChild(box); $("bg").appendChild(im(h.cartaz));
    ["Aventura e suspense", "Animações Blender", "Carlitos", "Buster Keaton", "Animações clássicas"].forEach(function (n) { m.appendChild(row(n, by(n))); });
    m.appendChild(row("Rapidinhos: até 15 minutos", list.filter(function (i) { return i.min <= 15; })));
  }
  function play() { v.src = cur.src[k]; v.muted = cur.i.mudo; $("sc").className = "p"; var p = v.play(); if (p) p.catch(function () {}); }
  function stop() { v.pause(); v.removeAttribute("src"); v.load(); $("sc").className = ""; }
  function open(i, now) {
    stop(); cur = { i: i, src: i.fontes }; k = 0;
    [].forEach.call($("sc").querySelectorAll("img"), function (e) { e.remove(); }); $("sc").insertBefore(im(i.img), $("pl"));
    $("dt").textContent = i.titulo; $("da").textContent = info(i) + (i.original !== i.titulo ? " · " + i.original : ""); $("ds").textContent = i.sinopse; $("e").textContent = "";
    $("dl").textContent = i.licenca + " · "; var a = el("a", "", "ver a fonte"); a.href = i.pagina; a.target = "_blank"; a.rel = "noopener noreferrer"; $("dl").appendChild(a);
    $("hd").style.display = i.hd ? "" : "none"; $("ml").innerHTML = ""; $("ml").appendChild(row("Títulos semelhantes", by(i.grupo).filter(function (o) { return o !== i; }).slice(0, 6), true));
    $("d").className = "on"; $("d").scrollTop = 0; document.body.style.overflow = "hidden";
    if (!depth) { depth = 1; history.pushState({ f: 1 }, ""); } if (now) play();
  }
  function close() { stop(); cur = null; depth = 0; $("d").className = ""; document.body.style.overflow = ""; }
  v.addEventListener("error", function () { if (!cur || !v.getAttribute("src")) return; if (++k < cur.src.length) play(); else { stop(); $("e").textContent = "Este vídeo não abriu. Verifique a internet e tente de novo."; } });
  v.addEventListener("volumechange", function () { if (cur && cur.i.mudo && !v.muted) v.muted = true; });
  $("as").onclick = $("pl").onclick = function () { cur.src = cur.i.fontes; k = 0; $("e").textContent = ""; $("d").scrollTop = 0; play(); };
  $("hd").onclick = function () { var t = v.currentTime || 0; cur.src = [cur.i.hd].concat(cur.i.fontes); k = 0; $("d").scrollTop = 0; play(); if (t) v.addEventListener("loadedmetadata", function f() { v.removeEventListener("loadedmetadata", f); v.currentTime = t; }); };
  $("f").onclick = function () { history.back(); }; window.addEventListener("popstate", function () { if (cur) close(); });
  window.addEventListener("scroll", function () { $("top").classList.toggle("s", scrollY > 20); }, { passive: true });
  function check(i, done) {
    var x = document.createElement("video"), n = 0, t; x.muted = true; x.preload = "metadata";
    function end(ok) { clearTimeout(t); x.onerror = x.onloadedmetadata = null; x.removeAttribute("src"); x.load(); done(ok); }
    function go() { clearTimeout(t); t = setTimeout(nx, 20000); x.src = i.fontes[n]; } function nx() { if (++n < i.fontes.length) go(); else end(false); }
    x.onloadedmetadata = function () { end(x.duration > 30); }; x.onerror = nx; go();
  }
  $("tt").onclick = function () {
    if (testing) return; testing = true; $("tt").textContent = "Testando…"; var q = list.slice(), good = 0, bad = [], n = 0;
    function upd() { $("sr").innerHTML = ""; $("sr").appendChild(el("b", "", n + " de " + list.length)); $("sr").appendChild(document.createTextNode(" · " + good + " funcionando" + (bad.length ? " · com problema: " + bad.join(", ") : ""))); }
    function next() { var i = q.shift(); if (!i) { if (n === list.length) { testing = false; $("tt").textContent = "Testar de novo"; } return; } check(i, function (ok) { n++; if (ok) good++; else bad.push(i.titulo); (cards[i.id] || []).forEach(function (b) { b.classList.remove("ok", "no"); b.classList.add(ok ? "ok" : "no"); }); upd(); next(); }); }
    upd(); next(); next(); next();
  };
  fetch("catalogo.json?v=9b237c2d", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (c) {
    list = c.itens; grupos = c.grupos;
    [""].concat(grupos).forEach(function (g) { var b = el("button", "", g || "Início"); b.dataset.g = g; b.onclick = function () { home(g); }; $("ch").appendChild(b); });
    home("");
  }).catch(function () { $("m").appendChild(el("p", "a", "Não consegui carregar o catálogo. Recarregue a página.")); });
})();
