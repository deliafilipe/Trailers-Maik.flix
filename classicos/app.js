(function () {
  "use strict";
  var $ = function (i) { return document.getElementById(i); }, v = $("v"), cur = null, k = 0, list = [], cards = {}, testing = false;
  function el(t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; }
  function info(i) { return i.ano + " · " + i.min + " min" + (i.original !== i.titulo ? " · " + i.original : ""); }
  function tryPlay() { v.src = cur.src[k]; v.muted = cur.i.mudo; var p = v.play(); if (p) p.catch(function () {}); }
  function open(i, noPush) {
    cur = { i: i, src: i.fontes }; k = 0;
    $("dt").textContent = i.titulo; $("da").textContent = info(i); $("ds").textContent = i.sinopse; $("e").textContent = "";
    $("dl").textContent = i.licenca + " · "; var a = el("a", "", "ver a fonte"); a.href = i.pagina; a.target = "_blank"; a.rel = "noopener noreferrer"; $("dl").appendChild(a);
    $("hd").style.display = i.hd ? "" : "none"; $("d").className = "on"; $("d").scrollTop = 0; document.body.style.overflow = "hidden";
    if (!noPush) history.pushState({ f: 1 }, ""); tryPlay();
  }
  function close() { v.pause(); v.removeAttribute("src"); v.load(); cur = null; $("d").className = ""; document.body.style.overflow = ""; }
  v.addEventListener("error", function () { if (!cur || !v.getAttribute("src")) return; if (++k < cur.src.length) tryPlay(); else $("e").textContent = "Este vídeo não abriu. Verifique a internet ou me avise o título."; });
  v.addEventListener("volumechange", function () { if (cur && cur.i.mudo && !v.muted) v.muted = true; });
  $("hd").onclick = function () { var t = v.currentTime; cur.src = [cur.i.hd].concat(cur.i.fontes); k = 0; $("hd").style.display = "none"; tryPlay(); v.addEventListener("loadedmetadata", function f() { v.removeEventListener("loadedmetadata", f); v.currentTime = t; }); };
  $("f").onclick = function () { history.back(); }; window.addEventListener("popstate", function () { if (cur) close(); });
  function check(i, done) {
    var x = document.createElement("video"), n = 0, t; x.muted = true; x.preload = "metadata";
    function end(ok) { clearTimeout(t); x.onerror = x.onloadedmetadata = null; x.removeAttribute("src"); x.load(); done(ok); }
    function go() { clearTimeout(t); t = setTimeout(nx, 20000); x.src = i.fontes[n]; } function nx() { if (++n < i.fontes.length) go(); else end(false); }
    x.onloadedmetadata = function () { end(x.duration > 30); }; x.onerror = nx; go();
  }
  $("tt").onclick = function () {
    if (testing) return; testing = true; $("tt").textContent = "Testando…"; var q = list.slice(), good = 0, bad = [], n = 0;
    function upd() { $("sr").innerHTML = ""; $("sr").appendChild(el("b", "", n + " de " + list.length)); $("sr").appendChild(document.createTextNode(" · " + good + " funcionando" + (bad.length ? " · com problema: " + bad.join(", ") : ""))); }
    function next() { var i = q.shift(); if (!i) { if (n === list.length) { testing = false; $("tt").textContent = "Testar de novo"; } return; } check(i, function (ok) { n++; if (ok) good++; else bad.push(i.titulo); cards[i.id].className = "c " + (ok ? "ok" : "no"); upd(); next(); }); }
    upd(); next(); next(); next();
  };
  fetch("catalogo.json", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (c) {
    list = c.itens;
    c.grupos.forEach(function (g) {
      $("m").appendChild(el("h2", "", g)); var r = el("div", "r");
      list.forEach(function (i) {
        if (i.grupo !== g) return;
        var b = el("button", "c"), p = el("div", "p"), im = document.createElement("img"); im.loading = "lazy"; im.alt = ""; im.onerror = function () { im.remove(); }; im.src = i.img;
        p.appendChild(im); p.appendChild(el("i")); p.appendChild(el("span", "", i.min + " min")); b.appendChild(p); b.appendChild(el("div", "t", i.titulo)); b.appendChild(el("div", "a", String(i.ano))); b.onclick = function () { open(i); }; cards[i.id] = b; r.appendChild(b);
      }); $("m").appendChild(r);
    });
  }).catch(function () { $("m").appendChild(el("p", "lead", "Não consegui carregar o catálogo. Recarregue a página.")); });
})();
