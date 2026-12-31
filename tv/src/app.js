/* =========================================================
   Maik Player — player IPTV para LG webOS / Samsung Tizen
   ES5 puro (Chromium 38+). Sem dependências.

   Arquitetura (pensada para catálogos enormes sem travar a TV):
   - Catálogo salvo no IndexedDB, uma entrada por categoria.
     O app abre na hora usando o cache.
   - Sincronização em segundo plano (Web Worker, sync.js),
     categoria por categoria, no máximo a cada CFG.cacheHours.
     Pausa enquanto um vídeo está tocando.
   - Fileiras carregam sob demanda e só os cards visíveis
     existem no DOM. Memória limitada (LRU de categorias).
   - TMDB só para o item em foco / destaque / detalhes.
   ========================================================= */
(function () {
  "use strict";

  var CFG = window.CONFIG || {};
  // versão da loja (LG Content Store): chaves de serviço vêm codificadas no config.js ("~" + base64 invertido)
  var STORE = !!CFG.store;
  (function () {
    function dk(v) { try { return typeof v === "string" && v.charAt(0) === "~" ? atob(v.slice(1)).split("").reverse().join("") : v; } catch (e) { return v; } }
    CFG.tmdbApiKey = dk(CFG.tmdbApiKey);
    if (CFG.openSubtitles) CFG.openSubtitles.apiKey = dk(CFG.openSubtitles.apiKey);
    if (CFG.supabase) CFG.supabase.anonKey = dk(CFG.supabase.anonKey);
  })();
  // demonstração com filmes livres (Blender Foundation, Creative Commons) — para a equipe de testes da loja
  var DEMO_M3U = CFG.demoM3u || "https://deliafilipe.github.io/Trailers-Maik.flix/demo/demo.m3u";
  // a lista IPTV de cada pessoa chega do celular pelo QR code (criptografada) e fica SÓ neste aparelho
  (function () {
    var v = null;
    try { v = JSON.parse(localStorage.getItem("iptv") || "null"); } catch (e) {}
    if (v && v.host && v.username && v.password) { CFG.xtream = { host: v.host, username: v.username, password: v.password }; CFG.m3uUrl = ""; }
    else if (v && v.m3u) { CFG.xtream = null; CFG.m3uUrl = v.m3u; }
  })();
  var LANG = CFG.language || "pt-BR";
  var TTL = (CFG.cacheHours > 0 ? CFG.cacheHours : 12) * 3600000;
  var MEM_MAX_ITEMS = CFG.memoryItems > 0 ? CFG.memoryItems : 30000;
  var KEY = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, OK: 13, BACK: 461, ESC: 27, BKSP: 8,
    PLAYPAUSE: 10252, PLAY: 415, PAUSE: 19, STOP: 413, REW: 412, FF: 417, CHUP: 427, CHDN: 428,
    RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406, PGUP: 33, PGDN: 34 };
  // no webOS os botões CH+/CH− chegam como PageUp/PageDown (33/34); 427/428 são de outros sistemas
  function isChUp(k) { return k === KEY.CHUP || k === KEY.PGUP; }
  function isChDn(k) { return k === KEY.CHDN || k === KEY.PGDN; }
  var TYPES = ["live", "movie", "series"];

  /* ---------------------------------------------------------
     Utilidades
     --------------------------------------------------------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function store(k, v) {
    try {
      if (v === undefined) { var s = localStorage.getItem(k); return s ? JSON.parse(s) : null; }
      if (v === null) { localStorage.removeItem(k); syncNote(k); return null; }
      localStorage.setItem(k, JSON.stringify(v));
      syncNote(k);
    } catch (e) { return null; }
    return v;
  }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function hhmm(d) { return pad2(d.getHours()) + ":" + pad2(d.getMinutes()); }
  function fmtTime(s) {
    s = Math.max(0, Math.floor(s || 0));
    var h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    return (h ? h + ":" + (m < 10 ? "0" : "") : "") + m + ":" + (x < 10 ? "0" : "") + x;
  }
  function fmtLeft(s) {
    var m = Math.max(1, Math.round(s / 60));
    return m < 60 ? "Restam " + m + " min" : "Restam " + Math.floor(m / 60) + "h " + pad2(m % 60) + "min";
  }
  function fmtN(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, "."); }
  var HAS_NORM = !!String.prototype.normalize;
  function norm(s) {
    s = String(s || "").toLowerCase();
    if (HAS_NORM && /[^\x00-\x7f]/.test(s)) s = s.normalize("NFD").replace(/[̀-ͯ]/g, "");
    return s;
  }
  var raf = window.requestAnimationFrame || window.webkitRequestAnimationFrame || function (f) { return setTimeout(f, 16); };
  function tx(el, x, y) {
    var v = "translate3d(" + (x || 0) + "px," + (y || 0) + "px,0)";
    el.style.webkitTransform = v; el.style.transform = v;
  }
  function http(url) {
    return new Promise(function (res, rej) {
      var x = new XMLHttpRequest();
      x.open("GET", url, true);
      x.timeout = 30000;
      x.onload = function () {
        if (x.status >= 200 && x.status < 300) { try { res(JSON.parse(x.responseText)); } catch (e) { rej(new Error("Resposta inválida do servidor")); } }
        else {                                              // a ponte segura explica o erro em {erro}
          var pe = null; if (PXB && url.indexOf(PXB) === 0) { try { pe = JSON.parse(x.responseText).erro; } catch (e) {} }
          rej(new Error(pe ? pe + " (HTTP " + x.status + ")" : PXB && url.indexOf(PXB) === 0 ? "O servidor IPTV recusou a ponte (HTTP " + x.status + ")" : "HTTP " + x.status));
        }
      };
      x.onerror = function () { rej(new Error(netErrMsg(url))); };
      x.ontimeout = function () { rej(new Error("Tempo esgotado")); };
      x.send();
    });
  }
  // no site (https) o navegador bloqueia servidor http sem dizer o motivo: explica
  function netErrMsg(url) {
    if (WEB && location.protocol === "https:" && /^http:\/\//i.test(String(url)) && !PXB)
      return "O navegador bloqueou o servidor IPTV (http). Configure a ponte segura (proxy no config.js)";
    return "Falha de rede";
  }

  /* ---------------------------------------------------------
     PONTE SEGURA — só na versão site (GitHub Pages / Media Station X)
     O site roda em https e o IPTV costuma estar em http e sem CORS:
     o navegador bloqueia. Aqui tudo do IPTV passa pela ponte (pasta
     proxy/ do repositório, um Cloudflare Worker), que só atende quem
     entrou com a conta Google do Maik Player e recebeu um tíquete
     assinado (vale 24 h, fica só na memória). Nas TVs com o app
     instalado (file:// ou app://) nada muda: a conexão continua direta.
     --------------------------------------------------------- */
  var WEB = /^https?:$/.test(location.protocol);
  var PXB = WEB && CFG.proxy ? String(CFG.proxy).replace(/\/+$/, "") : "";
  var PXT = { t: "", exp: 0, p: null };
  function b64url(s) {
    return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function pxFresh() { return !PXB || (PXT.t && Date.now() < PXT.exp - 30 * 60000); }
  function px(u) {
    if (!PXB || !u || !/^https?:\/\//i.test(u)) return u;
    return PXB + "/p/" + b64url(u) + "?t=" + encodeURIComponent(PXT.t);
  }
  function pxErr(msg) { var e = new Error(msg); e.px = true; return e; }
  function pxReady() {
    if (pxFresh()) return Promise.resolve();
    if (PXT.p) return PXT.p;
    if (!AC || !AC.on) return Promise.reject(pxErr("Entre com sua conta Google para assistir pelo navegador"));
    PXT.p = acToken().then(function () {
      return new Promise(function (res, rej) {
        var x = new XMLHttpRequest();
        x.open("POST", PXB + "/ticket", true);
        x.timeout = 20000;
        x.setRequestHeader("Authorization", "Bearer " + AC.at);
        x.onload = function () {
          var j = null; try { j = JSON.parse(x.responseText); } catch (e) {}
          if (x.status === 200 && j && j.t) { PXT.t = j.t; PXT.exp = j.exp || Date.now() + 12 * 3600000; return res(); }
          rej(pxErr((j && j.erro) || ("A ponte segura respondeu HTTP " + x.status)));
        };
        x.onerror = function () { rej(pxErr("Não consegui falar com a ponte segura")); };
        x.ontimeout = function () { rej(pxErr("A ponte segura demorou demais")); };
        x.send();
      });
    }).then(function () { PXT.p = null; }, function (e) { PXT.p = null; throw e.px ? e : pxErr(e.message || String(e)); });
    return PXT.p;
  }
  function b64(s) {
    if (!s) return "";
    try { return decodeURIComponent(escape(atob(s))); } catch (e) { try { return atob(s); } catch (e2) { return s; } }
  }
  function cssUrl(u) { return 'url("' + String(u).replace(/"/g, "%22") + '")'; }

  var ICO = {
    play: '<svg viewBox="0 0 24 24"><path d="M7 4.6v14.8c0 .8.9 1.3 1.5.8l11.6-7.4c.6-.4.6-1.3 0-1.7L8.5 3.8C7.9 3.3 7 3.8 7 4.6z"/></svg>',
    info: '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16zm-1.1 6.6v6.8h2.2v-6.8h-2.2zm0-3.6v2.2h2.2V7h-2.2z"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><path d="M10.9 4h2.2v6.9H20v2.2h-6.9V20h-2.2v-6.9H4v-2.2h6.9z"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M9 16.2l-4.2-4.2-1.5 1.5L9 19.2 21.2 7l-1.5-1.5z"/></svg>',
    next: '<svg viewBox="0 0 24 24"><path d="M5 5.5v13a1 1 0 0 0 1.5.86L16 13.7V18h2V6h-2v4.3L6.5 4.64A1 1 0 0 0 5 5.5z"/></svg>',
    up: '<svg viewBox="0 0 24 24"><path d="M2 21h3V9H2v12zm19-11a2 2 0 0 0-2-2h-6.3l.95-4.57.03-.32a1.5 1.5 0 0 0-.44-1.06L12.17 1 6.59 6.59A2 2 0 0 0 6 8v11a2 2 0 0 0 2 2h9a2 2 0 0 0 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z"/></svg>',
    down: '<svg viewBox="0 0 24 24"><path d="M22 3h-3v12h3V3zM3 14a2 2 0 0 0 2 2h6.3l-.95 4.57-.03.32c0 .41.17.79.44 1.06l1.07 1.05 5.58-5.59c.36-.36.59-.86.59-1.41V5a2 2 0 0 0-2-2H7a2 2 0 0 0-1.84 1.22L2.14 11.27c-.09.23-.14.47-.14.73v2z"/></svg>',
    film: '<svg viewBox="0 0 24 24"><path d="M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm1 2v2h2V6H5zm12 0v2h2V6h-2zM5 10v4h2v-4H5zm12 0v4h2v-4h-2zM5 16v2h2v-2H5zm12 0v2h2v-2h-2zM9 6v12h6V6H9z"/></svg>',
    x: '<svg viewBox="0 0 24 24"><path d="M18.3 7.1l-1.4-1.4L12 10.6 7.1 5.7 5.7 7.1l4.9 4.9-4.9 4.9 1.4 1.4 4.9-4.9 4.9 4.9 1.4-1.4-4.9-4.9z"/></svg>',
    grid: '<svg viewBox="0 0 24 24"><path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/></svg>',
    restart: '<svg viewBox="0 0 24 24"><path d="M12 5V1.5L7 6.5l5 5V7.2a5.8 5.8 0 1 1-5.8 5.8H4a8 8 0 1 0 8-8z"/></svg>'
  };

  /* ---------------------------------------------------------
     Banco local (IndexedDB) — fallback em memória
     --------------------------------------------------------- */
  var IDB = null, MEMDB = { kv: {}, cat: {}, tm: {} };
  function dbOpen() {
    return new Promise(function (res) {
      var idb = window.indexedDB || window.webkitIndexedDB, done = false;
      if (!idb) return res(null);
      var t = setTimeout(function () { if (!done) { done = true; res(null); } }, 5000);
      function fin(v) { if (done) return; done = true; clearTimeout(t); res(v); }
      try {
        var rq = idb.open("flixtv", 1);
        rq.onupgradeneeded = function () {
          var d = rq.result;
          ["kv", "cat", "tm"].forEach(function (s) { if (!d.objectStoreNames.contains(s)) d.createObjectStore(s); });
        };
        rq.onsuccess = function () { IDB = rq.result; fin(IDB); };
        rq.onerror = function () { fin(null); };
        rq.onblocked = function () { fin(null); };
      } catch (e) { fin(null); }
    });
  }
  function dbGet(s, k) {
    if (!IDB) return Promise.resolve(MEMDB[s][k]);
    return new Promise(function (res) {
      try {
        var r = IDB.transaction(s, "readonly").objectStore(s).get(k);
        r.onsuccess = function () { res(r.result); };
        r.onerror = function () { res(undefined); };
      } catch (e) { res(undefined); }
    });
  }
  var NOCATDB = /nocatdb/.test(location.search);              // só para teste: simula TV sem espaço
  function dbPut(s, k, v) {
    if (NOCATDB && s === "cat") return Promise.resolve(false);
    if (!IDB) { MEMDB[s][k] = v; return Promise.resolve(true); }
    return new Promise(function (res) {
      try {
        var tr = IDB.transaction(s, "readwrite");
        tr.objectStore(s).put(v, k);
        tr.oncomplete = function () { res(true); };
        tr.onerror = tr.onabort = function () { res(false); };
      } catch (e) { res(false); }
    });
  }
  function dbCount(s) {
    if (!IDB) return Promise.resolve(Object.keys(MEMDB[s]).length);
    return new Promise(function (res) {
      try { var r = IDB.transaction(s, "readonly").objectStore(s).count(); r.onsuccess = function () { res(r.result); }; r.onerror = function () { res(0); }; }
      catch (e) { res(0); }
    });
  }
  // cache do TMDB (metadados, trailers, legendas…) cresce com o uso: acima de 9 mil entradas recomeça
  function pruneTm() { dbCount("tm").then(function (n) { if (n > 9000) dbClear("tm"); }); }
  function dbClear(s) {
    if (!IDB) { MEMDB[s] = {}; return Promise.resolve(); }
    return new Promise(function (res) {
      try { var tr = IDB.transaction(s, "readwrite"); tr.objectStore(s).clear(); tr.oncomplete = tr.onerror = tr.onabort = function () { res(); }; }
      catch (e) { res(); }
    });
  }

  /* ---------------------------------------------------------
     Telas, aviso, diálogo
     --------------------------------------------------------- */
  var screen = "loading";
  function show(id) {
    if (id !== screen && typeof previewStop === "function" && !(id === "detail" && PV.host && PV.playing)) previewStop();
    screen = id;
    var s = document.querySelectorAll(".screen");
    for (var i = 0; i < s.length; i++) {
      if (s[i].id === id) s[i].classList.add("active"); else s[i].classList.remove("active");
    }
  }
  function loadMsg(html, pct) {
    $("loadingMsg").innerHTML = html;
    var f = $("loadFill");
    if (pct == null) { f.className = ""; f.style.width = ""; } else { f.className = "det"; f.style.width = pct + "%"; }
    show("loading");
  }
  var toastT = null;
  function toast(t) {
    var el = $("toast");
    el.innerHTML = "<span>" + esc(t) + "</span>"; el.className = "show";
    clearTimeout(toastT); toastT = setTimeout(function () { el.className = ""; }, 2000);
  }
  var DLG = { open: false, idx: 0, btns: [] };
  function dialog(text, btns) {
    DLG.open = true; DLG.idx = 0; DLG.btns = btns;
    $("dlgText").textContent = text; renderDlg(); $("dialog").className = "show";
  }
  function renderDlg() {
    var h = "";
    DLG.btns.forEach(function (b, i) { h += '<div data-dl="' + i + '" class="btn' + (i === DLG.idx ? " focus" : "") + '">' + esc(b.label) + "</div>"; });
    $("dlgBtns").innerHTML = h;
  }
  function dlgKey(k) {
    if (k === KEY.LEFT && DLG.idx > 0) DLG.idx--;
    else if (k === KEY.RIGHT && DLG.idx < DLG.btns.length - 1) DLG.idx++;
    else if (k === KEY.OK || isBack(k)) {
      var b = isBack(k) ? null : DLG.btns[DLG.idx];
      DLG.open = false; $("dialog").className = "";
      if (b && b.act) b.act();
      return;
    }
    renderDlg();
  }
  function isBack(k) { return k === KEY.BACK || k === 10009 || k === KEY.ESC || k === KEY.BKSP; }   // 461 = LG, 10009 = Samsung
  function askExit() {
    if (STORE) { exitApp(); return; }
    dialog("Deseja sair do Maik Player?", [{ label: "Sair", act: exitApp }, { label: "Cancelar" }]);
  }
  function exitApp() {
    if (window.FlixTizenExit && window.FlixTizenExit()) return;                     // Samsung
    try { if (window.webOS && window.webOS.platformBack) { window.webOS.platformBack(); return; } } catch (e) {}
    window.close();
  }

  /* ---------------------------------------------------------
     Fonte (Xtream / M3U)
     --------------------------------------------------------- */
  function hasXtream() { return CFG.xtream && CFG.xtream.host && CFG.xtream.username && CFG.xtream.password; }
  function hasM3U() { return CFG.m3uUrl && !/^\s*$/.test(CFG.m3uUrl); }
  function srcId() { return hasXtream() ? "x:" + CFG.xtream.host + "|" + CFG.xtream.username : "m:" + CFG.m3uUrl; }
  function xtBase() { return CFG.xtream.host.replace(/\/+$/, ""); }
  function xtApiUrl(p) {
    var u = xtBase() + "/player_api.php?username=" + encodeURIComponent(CFG.xtream.username) + "&password=" + encodeURIComponent(CFG.xtream.password);
    for (var k in p) if (p.hasOwnProperty(k)) u += "&" + k + "=" + encodeURIComponent(p[k]);
    return px(u);
  }
  function pausa(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }
  // n = quantas vezes tentar: uma falha passageira do servidor não pode virar "não carregou"
  function xtApi(p, n) {
    function go() { return PXB ? pxReady().then(function () { return http(xtApiUrl(p)); }) : http(xtApiUrl(p)); }
    function vez(i) {
      return go().then(null, function (e) {
        if (i >= (n || 1) || navigator.onLine === false || /HTTP 40[014]/.test(String(e && e.message))) throw e;
        return pausa(i === 1 ? 900 : 2800).then(function () { return vez(i + 1); });
      });
    }
    return vez(1);
  }
  // o servidor devolve uma lista (às vezes um objeto numerado). Qualquer outra coisa é erro, não "lista vazia"
  function toList(r) {
    if (!r || typeof r !== "object") return null;
    if (typeof r.length === "number") return r;
    if (r.user_info) return null;
    var out = [];
    for (var k in r) if (r.hasOwnProperty(k)) { if (!r[k] || typeof r[k] !== "object") return null; out.push(r[k]); }
    return out;
  }
  // por que não abriu? sem internet, lista vencida, bloqueada ou (só para vídeo) em uso em outra tela
  function whyNot(vid) {
    if (navigator.onLine === false) return Promise.resolve("A TV está sem internet.");
    if (!hasXtream()) return Promise.resolve("");
    return withTimeout(xtApi({}), 12000).then(function (r) {
      var u = r && r.user_info; if (!u) return "";
      if (String(u.auth) === "0") return "O servidor não aceitou o usuário e a senha da sua lista.";
      var st = String(u.status || ""), ex = parseInt(u.exp_date, 10), d = ex ? new Date(ex * 1000) : null;
      if (/expired/i.test(st) || (d && d < new Date())) return "Sua lista venceu" + (d ? " em " + pad2(d.getDate()) + "/" + pad2(d.getMonth() + 1) + "/" + d.getFullYear() : "") + ". Fale com quem fornece a lista.";
      if (/banned|disabled/i.test(st)) return "Sua lista está bloqueada no servidor. Fale com quem fornece a lista.";
      var on = parseInt(u.active_cons, 10) || 0, m = parseInt(u.max_connections, 10) || 0;
      if (vid && m && on >= m) return "Sua lista permite " + m + (m > 1 ? " telas" : " tela") + " por vez, e o servidor diz que já está no limite.";
      return "";
    }, function () { return "O servidor da sua lista não respondeu."; });
  }
  var XTP = null;
  function xtUrl(kind, id, ext) {
    if (!XTP) {
      var tail = "/" + encodeURIComponent(CFG.xtream.username) + "/" + encodeURIComponent(CFG.xtream.password) + "/";
      XTP = { live: xtBase() + "/live" + tail, movie: xtBase() + "/movie" + tail, series: xtBase() + "/series" + tail };
    }
    return XTP[kind === "live" ? "live" : kind === "movie" ? "movie" : "series"] + id + "." + (ext || (kind === "live" ? "m3u8" : "mp4"));
  }

  /* ---------------------------------------------------------
     Catálogo: índice de categorias (pequeno, sempre em memória)
     CAT = { v, src, ts, cats:{live:[{id,name,n,ts}],...}, recent:{movie:[{c,o}],series:[...]} }
     --------------------------------------------------------- */
  var CAT = null, CATNAME = {}, CATQ = {}, catSaveT = null;
  // versões que vêm no nome (ou na categoria): D = dublado, L = legendado, 2 = dual áudio, 4 = 4K
  function qualOf(raw) {
    var t = norm(raw), q = "";
    if (/\b(dub|dublad[oa]s?|dublagem)\b/.test(t)) q += "D";
    if (/\b(leg|legendad[oa]s?)\b/.test(t)) q += "L";
    if (/\bdual\b/.test(t)) q += "2";
    if (/\b(4k|uhd|2160p?)\b/.test(t)) q += "4";
    return q;
  }
  function qTags(it) {
    var q = (it && it.q) || "", l = [];
    if (q.indexOf("4") >= 0) l.push(["4K", "k4"]);
    if (q.indexOf("2") >= 0) l.push(["DUAL", ""]);
    else { if (q.indexOf("D") >= 0) l.push(["DUB", ""]); if (q.indexOf("L") >= 0) l.push(["LEG", ""]); }
    return l;
  }
  function qBadges(it) {
    var l = qTags(it); if (!l.length) return "";
    return '<div class="qbs">' + l.map(function (x) { return '<span class="qb' + (x[1] ? " " + x[1] : "") + '">' + x[0] + "</span>"; }).join("") + "</div>";
  }
  function qNames(it) {
    var q = (it && it.q) || "", l = [];
    if (q.indexOf("D") >= 0) l.push("Dublado"); if (q.indexOf("L") >= 0) l.push("Legendado");
    if (q.indexOf("2") >= 0) l.push("Dual áudio"); if (q.indexOf("4") >= 0) l.push("4K");
    return l;
  }
  function emptyCatalog() { return { v: 2, src: srcId(), ts: 0, cats: { live: [], movie: [], series: [] }, recent: { movie: [], series: [] } }; }
  function indexCatNames() {
    CATNAME = {}; CATQ = {};
    TYPES.forEach(function (t) { (CAT.cats[t] || []).forEach(function (c) { CATNAME[t + ":" + c.id] = c.name; var q = qualOf(c.name); if (q) CATQ[t + ":" + c.id] = q; }); });
  }
  function catEntry(t, id) {
    var l = CAT.cats[t] || [];
    for (var i = 0; i < l.length; i++) if (String(l[i].id) === String(id)) return l[i];
    return null;
  }
  function saveCatalog(now) {
    clearTimeout(catSaveT);
    if (now) { dbPut("kv", "catalog", CAT); return; }
    catSaveT = setTimeout(function () { dbPut("kv", "catalog", CAT); }, 2000);
  }

  // transforma o registro compacto num item usado pela interface
  function mk(t, c, o) {
    var it = { type: t, cat: c, _o: o, name: o.n || "", logo: o.l || "", group: CATNAME[t + ":" + c] || "", q: (o.q || "") + (CATQ[t + ":" + c] || "") };
    if (t === "live") {
      it.num = o.h || ""; it.epgId = o.e || ""; it.sid = o.i;
      it.url = o.u || xtUrl("live", o.i, "m3u8");
      it.key = "live:" + (o.i != null ? o.i : o.u);
    } else if (t === "movie") {
      it.rating = o.r || 0; it.added = o.a || 0; it.year = o.y || null; it.tmdbId = o.t || null;
      it.url = o.u || xtUrl("movie", o.i, o.x || "mp4");
      it.key = "movie:" + (o.i != null ? o.i : o.u);
    } else {
      it.rating = o.r || 0; it.added = o.a || 0; it.year = o.y || null; it.overview = o.p || "";
      it.backdrop = it.backdropSm = o.b || ""; it.genreText = o.g || ""; it.seriesId = o.i;
      it.key = "series:" + (o.i != null ? o.i : norm(c + "|" + o.n));
      if (o.eps) it.episodes = o.eps.map(function (e) { return { season: e[0], episode: e[1], url: e[2], title: "" }; });
      else if (EPCACHE[it.key]) it.episodes = EPCACHE[it.key];
    }
    it.oname = it.name;
    if (NEWSET[it.key]) it.isNew = true;
    if (t === "live" && FAV_PENDING_N && FAV_PENDING[it.url]) adoptOldFav(it);
    return it;
  }
  function snap(it) { return { t: it.type, c: it.cat, o: it._o }; }
  function unsnap(s) { return s && s.o ? mk(s.t, s.c, s.o) : null; }

  /* ---------------------------------------------------------
     Categorias em memória (LRU) — carregadas sob demanda
     --------------------------------------------------------- */
  var MEM = {}, memTotal = 0, memTick = 0, LOADING = {}, WAIT = {};
  function ck(t, c) { return t + ":" + c; }
  function memItems(t, c) { var m = MEM[ck(t, c)]; if (m) { m.u = ++memTick; return m.items; } return null; }
  function putMem(t, c, arr) {
    var k = ck(t, c);
    if (MEM[k]) memTotal -= MEM[k].items.length;
    var items = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) items[i] = mk(t, c, arr[i]);
    MEM[k] = { items: items, u: ++memTick };
    memTotal += items.length;
    evictMem();
    return items;
  }
  function evictMem() {
    if (memTotal <= MEM_MAX_ITEMS) return;
    var keep = {};
    if (screen === "home") for (var r in H.rowEls) if (H.rowEls.hasOwnProperty(r)) { var s = secs()[r]; if (s && s.cat != null) keep[ck(s.type, s.cat)] = 1; }
    if (D.it) keep[ck(D.it.type, D.it.cat)] = 1;
    if (P.it) keep[ck(P.it.type, P.it.cat)] = 1;
    var ks = Object.keys(MEM).filter(function (k) { return !keep[k]; }).sort(function (a, b) { return MEM[a].u - MEM[b].u; });
    for (var i = 0; i < ks.length && memTotal > MEM_MAX_ITEMS; i++) { memTotal -= MEM[ks[i]].items.length; delete MEM[ks[i]]; }
  }
  // entrega (ou avisa que falhou) para quem estava esperando a categoria: sem isto a fileira ficava "carregando" para sempre
  function solta(k, items, err) {
    var w = WAIT[k]; if (!w) return; delete WAIT[k];
    w.forEach(function (f) { if (err) f.no(err); else f.ok(items); });
  }
  function soltaTipo(t, err) { Object.keys(WAIT).forEach(function (k) { if (!t || k.indexOf(t + ":") === 0) solta(k, [], err); }); }
  function loadCat(t, c) {
    var k = ck(t, c);
    var m = memItems(t, c);
    if (m) return Promise.resolve(m);
    if (LOADING[k]) return LOADING[k];
    LOADING[k] = dbGet("cat", k).then(function (rec) {
      if (rec && rec.j != null) {
        var arr; try { arr = JSON.parse(rec.j); } catch (e) { arr = []; }
        return putMem(t, c, arr);
      }
      return new Promise(function (res, rej) { (WAIT[k] = WAIT[k] || []).push({ ok: res, no: rej }); Sync.prioritize(t, c); });
    }).then(function (items) { delete LOADING[k]; return items; }, function (e) { delete LOADING[k]; throw e; });
    return LOADING[k];
  }

  /* ---------------------------------------------------------
     Estado pessoal (Minha Lista, progresso, recentes)
     Guardam um "retrato" do item, então funcionam mesmo sem
     carregar o catálogo inteiro.
     --------------------------------------------------------- */
  /* ---------- Perfis ---------- */
  var PROFILES = store("profiles") || [{ id: "p1", name: "Maik", c: 0, kids: false }];
  var PROF = null;
  (function () { var cur = store("profCur"); PROFILES.forEach(function (p) { if (p.id === cur) PROF = p; }); if (!PROF) PROF = PROFILES[0]; })();
  function pkey(k) { return PROF.id === "p1" ? k : PROF.id + "/" + k; }   // o 1º perfil usa as chaves antigas (nada se perde)
  function pstore(k, v) { return store(pkey(k), v); }
  var PROGC = {};
  function getProg(url) { if (!PROGC.hasOwnProperty(url)) PROGC[url] = pstore("prog:" + url); return PROGC[url]; }
  function setProg(url, v) { PROGC[url] = v; pstore("prog:" + url, v); }
  function recsKey() { return PROF.id === "p1" ? "recs" : "recs:" + PROF.id; }
  var KIDS_RE = /infantil|kids|crian|desenho|anima|cartoon|disney|pixar|dreamworks|nick|gloob|famil|baby|junior|júnior/i;
  function catOk(t, c) { return !PROF.kids || KIDS_RE.test(CATNAME[t + ":" + c] || ""); }
  function loadPersonal() {
    PROGC = {};
    FAV = pstore("mylist2") || {};
    RECENT = pstore("recent3") || [];
    RECENT_LIVE = pstore("recentLive2") || [];
    RECS = { ts: 0, basis: "", forYou: [], because: [] };
    RATE = pstore("ratings") || {}; NEWEP = pstore("newEp") || {}; INT = pstore("interest") || []; UPC = (pstore("upc") || {}).l || [];
    return dbGet("kv", recsKey()).then(function (r) { if (r && r.forYou) RECS = r; return dbGet("kv", collKey()); })
      .then(function (c) { COLL = c && c.rows ? c : { ts: 0, basis: "", rows: [] }; });
  }
  var RATE = pstore("ratings") || {};                       // key -> {v: 1|-1, ts, s}
  var NEWEP = pstore("newEp") || {};                        // série -> nº de episódios novos
  var UPC = (pstore("upc") || {}).l || [];                  // próximos lançamentos
  var TOP = { ts: 0, l: [] };
  var FAV = pstore("mylist2") || {};                       // key -> {ts, s}
  var FAV_PENDING = {}, FAV_PENDING_N = 0;
  (function migrateFavs() {                               // favoritos da v1.0 eram só URLs de canais
    var old = store("favs");
    if (old) for (var u in old) if (old.hasOwnProperty(u)) { FAV_PENDING[u] = 1; FAV_PENDING_N++; }
  })();
  function adoptOldFav(it) {
    delete FAV_PENDING[it.url]; FAV_PENDING_N--;
    FAV[it.key] = { ts: Date.now(), s: snap(it) }; pstore("mylist2", FAV);
    if (!FAV_PENDING_N) store("favs", null);
    else store("favs", FAV_PENDING);
    pagesDirty = true;
  }
  var RECENT = pstore("recent3") || [];                    // [{k,u,l,ts,s}]
  var RECENT_LIVE = pstore("recentLive2") || [];           // [snap]
  var EPCACHE = {};
  var pagesDirty = false;

  function isFav(it) { return !!(it && FAV[it.key]); }
  function toggleFav(it) {
    if (!it || !it.key || it.type === "mood") return;
    if (FAV[it.key]) { delete FAV[it.key]; toast("Removido da Minha Lista"); }
    else { FAV[it.key] = { ts: Date.now(), s: snap(it) }; toast(it.type === "live" ? "Canal adicionado aos favoritos" : "Adicionado à Minha Lista"); }
    pstore("mylist2", FAV);
    pagesDirty = true;
    if (screen === "home") rebuildPages(true);
    if (screen === "detail") renderDetailBtns();
  }

  /* ---------------------------------------------------------
     Sincronização em segundo plano
     --------------------------------------------------------- */
  var Sync = { running: false, queue: [], inflight: 0, jobs: {}, jobSeq: 0, worker: null, useWorker: true, full: {},
    total: 0, done: 0, errors: 0, t0: 0, force: false, onCats: null, later: 0, pt: null, redo: 0, redoT: null };

  function syncStatus(txt) { var el = $("syncStatus"); if (el) el.innerHTML = txt || ""; }
  function idleStatus() {
    syncStatus("");
  }
  function syncLog(entry) {
    var log = store("syncLog") || [];
    log.unshift(entry); store("syncLog", log.slice(0, 15));
  }
  function getWorker() {
    if (!Sync.useWorker) return null;
    if (Sync.worker) return Sync.worker;
    try {
      Sync.worker = new Worker("sync.js");
      Sync.worker.onmessage = function (e) { onSyncMsg(e.data); };
      Sync.worker.onerror = function (e) {                  // TV sem suporte: volta para o modo sem worker
        if (e && e.preventDefault) e.preventDefault();
        Sync.useWorker = false; try { Sync.worker.terminate(); } catch (x) {}
        Sync.worker = null;
        var lost = [];
        for (var id in Sync.jobs) if (Sync.jobs.hasOwnProperty(id)) lost.push(Sync.jobs[id]);
        Sync.jobs = {}; Sync.inflight = 0;
        lost.forEach(function (j) { Sync.queue.unshift(j); });
        setTimeout(syncPump, 50);
      };
    } catch (e) { Sync.useWorker = false; Sync.worker = null; }
    return Sync.worker;
  }
  function sendJob(job) {
    job.id = ++Sync.jobSeq;
    Sync.jobs[job.id] = job; Sync.inflight++;
    if (!pxFresh()) {                                       // site: espera o tíquete da ponte segura
      pxReady().then(function () { postJob(job); }, function (e) { onSyncMsg({ cmd: "done", job: job.id, err: e.message || String(e) }); });
      return;
    }
    postJob(job);
  }
  function postJob(job) {
    var msg = { job: job.id, type: job.type, cat: job.cat };
    if (job.m3u) { msg.cmd = "m3u"; msg.url = px(CFG.m3uUrl); }
    else if (job.full) { msg.cmd = "full"; msg.url = xtApiUrl({ action: streamAction(job.type) }); }
    else { msg.cmd = "cat"; msg.url = xtApiUrl({ action: streamAction(job.type), category_id: job.cat }); msg.ms = WAIT[ck(job.type, job.cat)] ? 35000 : 60000; }
    var w = getWorker();
    if (w) w.postMessage(msg);
    else if (window.FlixSync) window.FlixSync.handle(msg, function (m) { setTimeout(function () { onSyncMsg(m); }, 0); });
    else { Sync.inflight--; delete Sync.jobs[job.id]; }
  }
  function streamAction(t) { return t === "live" ? "get_live_streams" : t === "movie" ? "get_vod_streams" : "get_series"; }
  function catAction(t) { return t === "live" ? "get_live_categories" : t === "movie" ? "get_vod_categories" : "get_series_categories"; }

  // 1) categorias (3 pedidos pequenos)  2) fila de categorias desatualizadas
  function syncStart(force, onCats) {
    if (Sync.running) { if (force) toast("A atualização já está em andamento"); return; }
    Sync.running = true; Sync.force = !!force; Sync.errors = 0; Sync.t0 = Date.now(); Sync.onCats = onCats || null;
    Sync.partial = false; Sync.phase = "cats";
    syncStatus("Atualizando catálogo…");
    if (!hasXtream()) {                                     // M3U: um único job
      Sync.queue = [{ m3u: true }]; Sync.total = 1; Sync.done = 0; Sync.phase = "items"; syncPump(); return;
    }
    Promise.all(TYPES.map(function (t) {
      return xtApi({ action: catAction(t) }, 3).then(function (r) {
        var l = toList(r), vz = CAT.vz || (CAT.vz = {});
        if (!l) throw new Error("Resposta inválida do servidor");
        if (l.length) { delete vz[t]; return l; }
        if (!(CAT.cats[t] || []).length) return l;
        // tinha categorias e agora veio vazio: mantém as salvas e só acredita se continuar assim por 2 dias
        if (!vz[t]) vz[t] = Date.now();
        if (Date.now() - vz[t] < 2 * 86400000) throw new Error("Resposta vazia do servidor");
        return l;
      }).then(null, function (e) { return { err: e }; });
    })).then(function (res) {
      var allErr = res.every(function (r) { return r && r.err; });
      if (allErr) { syncFinish(res[0].err); return; }
      var changed = false;
      Sync.catErr = res.filter(function (r) { return r.err; }).length;
      CAT.falta = TYPES.some(function (t, i) { return res[i].err && !(CAT.cats[t] || []).length; });      // um tipo inteiro não veio: procura de novo logo, sem esperar 12 h
      TYPES.forEach(function (t, i) {
        if (res[i].err) return;
        var old = {}; (CAT.cats[t] || []).forEach(function (c) { old[String(c.id)] = c; });
        var nl = res[i].map(function (c) {
          var o = old[String(c.category_id)];
          return { id: String(c.category_id), name: c.category_name || "Sem nome", n: o ? o.n : undefined, ts: o ? o.ts : 0 };
        });
        if (JSON.stringify(nl.map(function (c) { return c.id + c.name; })) !== JSON.stringify((CAT.cats[t] || []).map(function (c) { return c.id + c.name; }))) changed = true;
        CAT.cats[t] = nl;
      });
      indexCatNames(); saveCatalog(true);
      if (Sync.onCats) { var cb = Sync.onCats; Sync.onCats = null; cb(); }
      else if (changed) { pagesDirty = true; scheduleRebuild(); }
      buildQueue();
      Sync.phase = "items";
      syncPump();
    });
  }
  function buildQueue() {
    var now = Date.now(), q = [], seen = {};
    Sync.queue.forEach(function (j) { if (!j.full && !j.m3u && esperado(j)) { seen[ck(j.type, j.cat)] = 1; q.push(j); } });      // o que uma tela já está esperando continua na frente
    function push(t, c) {
      var k = ck(t, c.id); if (seen[k]) return; seen[k] = 1;
      for (var id in Sync.jobs) if (Sync.jobs.hasOwnProperty(id) && ck(Sync.jobs[id].type, Sync.jobs[id].cat) === k) return;
      if (Sync.force || !c.ts || now - c.ts > TTL) q.push({ type: t, cat: c.id });
    }
    // primeiro o que aparece no Início, depois canais, filmes e séries
    (CAT.cats.movie || []).slice(0, 4).forEach(function (c) { push("movie", c); });
    (CAT.cats.series || []).slice(0, 3).forEach(function (c) { push("series", c); });
    TYPES.forEach(function (t) { (CAT.cats[t] || []).forEach(function (c) { push(t, c); }); });
    Sync.queue = q; Sync.total = q.length; Sync.done = 0;
  }
  function esperado(j) { return !!j && (j.m3u || j.full ? Object.keys(WAIT).some(function (k) { return j.m3u || k.indexOf(j.type + ":") === 0; }) : !!WAIT[ck(j.type, j.cat)]); }
  function syncPump() {
    if (!Sync.running) return;
    var play = screen === "player", max = function () { return esperado(Sync.queue[0]) ? 4 : play ? 0 : 2; };      // o que está na tela não espera a fila de fundo
    while (Sync.queue.length && Sync.inflight < max()) sendJob(Sync.queue.shift());
    if (play) { clearTimeout(Sync.pt); Sync.pt = setTimeout(syncPump, 3000); return; }                              // não disputa banda com o vídeo
    if (!Sync.queue.length && !Sync.inflight && !Sync.later) { if (Sync.phase !== "cats") syncFinish(); }
    else if (Sync.total) syncStatus("Atualizando catálogo · " + Math.min(99, Math.round(Sync.done / Sync.total * 100)) + "%");
  }
  function syncPrioritize(t, c) {
    var k = ck(t, c);
    for (var i = 0; i < Sync.queue.length; i++) {
      var j = Sync.queue[i];
      if (!j.full && !j.m3u && ck(j.type, j.cat) === k) { Sync.queue.splice(i, 1); Sync.queue.unshift(j); return; }
      if (j.full && j.type === t) return;
    }
    for (var id in Sync.jobs) if (Sync.jobs.hasOwnProperty(id)) { var r = Sync.jobs[id]; if (r.m3u || (r.full && r.type === t) || ck(r.type, r.cat) === k) return; }
    if (!hasXtream()) { if (!Sync.running) syncStart(true); return; }
    if (Sync.full[t]) Sync.queue.unshift({ type: t, full: true });
    else Sync.queue.unshift({ type: t, cat: c });
    if (!Sync.running) { Sync.running = true; Sync.partial = true; Sync.phase = "items"; Sync.errors = 0; Sync.t0 = Date.now(); Sync.total = 1; Sync.done = 0; }
    syncPump();
  }
  Sync.prioritize = syncPrioritize;

  function onSyncMsg(m) {
    var job = Sync.jobs[m.job];
    if (m.cmd === "cats") {                                 // M3U trouxe a lista de categorias
      CAT.cats = m.cats; TYPES.forEach(function (t) { if (!CAT.cats[t]) CAT.cats[t] = []; });
      indexCatNames(); saveCatalog(true);
      if (Sync.onCats) { var cb = Sync.onCats; Sync.onCats = null; cb(); } else { pagesDirty = true; scheduleRebuild(); }
      return;
    }
    if (m.cmd === "cat") {
      if (job && !job.full && !job.m3u && m.mism > 0.5 && m.n > 0) {
        // servidor ignora category_id: troca para baixar tudo de uma vez (no worker) e fatiar
        if (!Sync.full[m.type]) {
          Sync.full[m.type] = true;
          Sync.queue = Sync.queue.filter(function (j) { return j.type !== m.type; });
          Sync.queue.unshift({ type: m.type, full: true });
        }
        return;
      }
      storeCat(m.type, m.cat, m);
      return;
    }
    if (m.cmd === "done") {
      if (job) { delete Sync.jobs[m.job]; Sync.inflight--; }
      if (m.err && job) {
        job.tries = (job.tries || 0) + 1;
        if (job.tries < 3 && !job.m3u) {                    // caiu: refaz sozinho daqui a pouco
          Sync.later++;
          setTimeout(function () {
            Sync.later--;
            if (!job.full && Sync.full[job.type]) { if (esperado(job)) syncPrioritize(job.type, job.cat); }      // enquanto isso, descobriu que este servidor só manda tudo junto
            else if (esperado(job)) Sync.queue.unshift(job); else Sync.queue.push(job);
            syncPump();
          }, job.tries === 1 ? 1200 : 4000);
          setTimeout(syncPump, 40);
          return;
        }
      }
      if (m.err) Sync.errors++;
      if (job && (job.full || job.m3u)) soltaTipo(job.type, m.err ? new Error(m.err) : null);      // categoria que não apareceu na lista inteira está vazia mesmo
      else if (job && m.err) solta(ck(job.type, job.cat), null, new Error(m.err));
      if (job && !job.full) Sync.done++;
      if (job && job.full) { Sync.done = Sync.total - Sync.queue.length; }
      setTimeout(syncPump, 40);
    }
  }
  function storeCat(t, c, m) {
    var k = ck(t, c), now = Date.now();
    var e = catEntry(t, c);
    // categoria vazia (falha ou limite de conexões?): pergunta de novo em seguida; se já teve títulos, só aceita se repetir em outra atualização
    if (!m.n && e) {
      var first = !e.z; if (first) e.z = now;
      if (e.n > 0 ? now - e.z < 3600000 : first) {
        if (first) setTimeout(function () { syncPrioritize(t, c); }, 1500);
        else solta(k, null, new Error("Resposta vazia do servidor"));
        return;
      }
    }
    if (m.n && e) delete e.z;
    dbPut("cat", k, { ts: now, n: m.n, j: m.j, x: m.x });
    if (e) { e.n = m.n; e.ts = m.n ? now : now - TTL + 3600000; e.h = m.h || 0; }       // h = assinatura do conteúdo (coleções só releem o que mudou)
    // "Adicionados recentemente": mantém os 40 mais novos de cada tipo
    if (t !== "live" && CAT.recent[t]) {
      var hadRecent = CAT.recent[t].length > 0;
      var merged = CAT.recent[t].filter(function (r) { return String(r.c) !== String(c); }).concat(m.top || []);
      merged.sort(function (a, b) { return (b.o.a || 0) - (a.o.a || 0); });
      CAT.recent[t] = merged.slice(0, 40);
      if (!hadRecent && CAT.recent[t].length) { pagesDirty = true; scheduleRebuild(); }
    }
    saveCatalog();
    SIDX = null; SMAP = null; SIDX_GEN++;
    if (MEM[k] || WAIT[k]) {
      var arr; try { arr = JSON.parse(m.j); } catch (x) { arr = []; }
      var items = putMem(t, c, arr);
      solta(k, items);
      refreshRowsFor(t, c);
    }
  }
  function syncFinish(err) {
    var wasForce = Sync.force, partial = Sync.partial;
    Sync.running = false; Sync.force = false; Sync.partial = false;
    if (partial) { saveCatalog(); idleStatus(); return; }      // só buscou uma categoria pedida pela tela
    if (err || Sync.errors || Sync.catErr) resync(); else Sync.redo = 0;
    Sync.catErr = 0;
    if (err && Sync.queue.some(esperado)) { Sync.queue = Sync.queue.filter(esperado); Sync.running = Sync.partial = true; Sync.phase = "items"; setTimeout(syncPump, 0); }
    if (err && !CAT.ts) {
      if (screen === "loading") loadMsg("Não consegui conectar ao IPTV:<br><b>" + esc(err.message || err) + "</b><br><span class=\"hint\">" +
        (PXB ? "Versão site: o IPTV passa pela ponte segura" : "Confira o servidor/usuário/senha ou o link M3U no config.js") + " · OK para tentar de novo</span>", 0);
      syncStatus("Sem conexão com o servidor");
      return;
    }
    if (err) { syncStatus("Sem conexão · usando catálogo salvo"); syncLog({ ts: Date.now(), ok: false, err: String(err.message || err) }); return; }
    var total = 0; TYPES.forEach(function (t) { (CAT.cats[t] || []).forEach(function (c) { total += c.n || 0; }); });
    if (Sync.errors < Math.max(1, Sync.total)) CAT.ts = Date.now();
    saveCatalog(true);
    syncLog({ ts: Date.now(), ok: !Sync.errors, ms: Date.now() - Sync.t0, items: total, errors: Sync.errors });
    idleStatus();
    if (wasForce) toast("Catálogo atualizado · " + fmtN(total) + " itens");
    pagesDirty = true; scheduleRebuild();
    if (CAT.ts && typeof scheduleBg === "function") scheduleBg(6000);   // catálogo novo: monta as coleções logo
  }

  // faltou alguma coisa: procura de novo em alguns minutos, sem esperar a próxima atualização (12 h)
  function resync() {
    var w = [90000, 300000, 900000, 1800000][Math.min(3, Sync.redo++)];
    clearTimeout(Sync.redoT);
    Sync.redoT = setTimeout(function vai() {
      if (Sync.running || screen === "player") { Sync.redoT = setTimeout(vai, 60000); return; }
      if (CAT && screen !== "loading") syncStart(false);
    }, w);
  }
  function catStale() { return !!CAT && (CAT.falta || Date.now() - (CAT.ts || 0) > TTL || TYPES.some(function (t) { return (CAT.cats[t] || []).some(function (c) { return !c.ts; }); })); }
  // TV que fica ligada dias, ou em espera, também atualiza: antes só atualizava ao abrir o app
  function refreshIfOld() {
    if (!CAT || Sync.running || screen === "player" || screen === "loading" || document.hidden) return;
    if (catStale() && Date.now() - Math.max(Sync.t0, CAT.ts || 0) > 1800000) syncStart(false);
  }
  setInterval(refreshIfOld, 20 * 60000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) setTimeout(refreshIfOld, 5000); });
  window.addEventListener("online", function () { setTimeout(function () { if (CAT && !Sync.running && screen !== "player" && screen !== "loading" && (Sync.redo || catStale())) syncStart(false); }, 3000); });

  /* ---------------------------------------------------------
     TMDB sob demanda (só o que está em foco)
     --------------------------------------------------------- */
  var TMDB_IMG = "https://image.tmdb.org/t/p/";
  var GENRES = {
    movie: { 28: "Ação", 12: "Aventura", 16: "Animação", 35: "Comédia", 80: "Crime", 99: "Documentário", 18: "Drama", 10751: "Família", 14: "Fantasia", 36: "História", 27: "Terror", 10402: "Música", 9648: "Mistério", 10749: "Romance", 878: "Ficção científica", 53: "Suspense", 10752: "Guerra", 37: "Faroeste" },
    tv: { 10759: "Ação e Aventura", 16: "Animação", 35: "Comédia", 80: "Crime", 99: "Documentário", 18: "Drama", 10751: "Família", 10762: "Infantil", 9648: "Mistério", 10764: "Reality", 10765: "Ficção e Fantasia", 10766: "Novela", 10768: "Guerra e Política", 37: "Faroeste" }
  };
  var TMMEM = {}, TMMEM_N = 0, tmQ = [], tmRun = 0, NEWSET = {};
  function hasTmdb() { return CFG.tmdbApiKey && !/^\s*$/.test(CFG.tmdbApiKey); }
  function tmKey(it) { return (it.type === "series" ? "tv:" : "mv:") + norm(it.oname || it.name) + ":" + (it.year || ""); }
  function cleanQuery(n) {
    var q = String(n).replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
      .replace(/\b(dublado|legendado|dual|audio|4k|uhd|fhd|hd|sd|1080p|720p|nacional|leg|dub)\b/gi, " ")
      .replace(/[|_]+/g, " ").replace(/\s+/g, " ").trim();
    return q || n;
  }
  function tmGet(path, params) {
    var q = "api_key=" + encodeURIComponent(CFG.tmdbApiKey) + (params && params.language ? "" : "&language=" + LANG);
    for (var k in params) if (params.hasOwnProperty(k) && params[k] != null) q += "&" + k + "=" + encodeURIComponent(params[k]);
    return http("https://api.themoviedb.org/3" + path + "?" + q);
  }
  // m = [id, generos, popularidade, nota, poster, backdrop, sinopse]  ou 0
  function applyMeta(it, m) {
    it._tm = 2;
    if (!m) return;
    it.genres = m[1] || [];
    it.pop = m[2] || 0;
    if (m[3] && !it.rating) it.rating = m[3];
    if (m[6]) it.overview = m[6];
    if (m[4] && !it.logo) it.logo = TMDB_IMG + "w342" + m[4];
    if (m[5]) { it.backdrop = TMDB_IMG + "w1280" + m[5]; it.backdropSm = TMDB_IMG + "w780" + m[5]; }
  }
  function rememberMeta(k, m) {
    if (TMMEM_N > 3000) { TMMEM = {}; TMMEM_N = 0; }
    if (!TMMEM.hasOwnProperty(k)) TMMEM_N++;
    TMMEM[k] = m;
  }
  function metaSync(it) {                                   // aplica o que já está em memória, sem rede
    if (!it || it._tm === 2 || it.type === "live" || it.type === "mood" || !TMMEM_N) return;
    var k = tmKey(it);
    if (TMMEM.hasOwnProperty(k)) applyMeta(it, TMMEM[k]);
  }
  function ensureMeta(it) {
    if (!it || it.type === "live" || it.type === "mood" || !hasTmdb() || it._tm === 2 || it._tmq) return;
    var k = tmKey(it);
    if (TMMEM.hasOwnProperty(k)) { applyMeta(it, TMMEM[k]); return; }
    it._tmq = true;
    dbGet("tm", k).then(function (m) {
      if (m !== undefined) { rememberMeta(k, m); applyMeta(it, m); onMeta(it); }
      else { tmQ.push(it); tmPump(); }
    });
  }
  function tmPump() {
    while (tmRun < 3 && tmQ.length) {
      var it = tmQ.pop();                                    // o mais recente (o que está em foco agora) primeiro
      if (it._tm === 2) continue;
      tmRun++;
      tmLookup(it).then(tmDone, tmDone);
    }
    if (tmQ.length > 40) tmQ = tmQ.slice(-40);              // descarta pedidos velhos de itens que já saíram da tela
  }
  function tmDone() { tmRun--; tmPump(); }
  function tmLookup(it) {
    var tv = it.type === "series", k = tmKey(it);
    function search(withYear) {
      var q = { query: cleanQuery(it.oname), include_adult: "false" };
      if (withYear && it.year) q[tv ? "first_air_date_year" : "year"] = it.year;
      return tmGet(tv ? "/search/tv" : "/search/movie", q).then(function (r) { return r && r.results && r.results.length ? r.results[0] : null; });
    }
    function bySearch() { return search(true).then(function (r) { return r || (it.year ? search(false) : null); }); }
    var p = (!tv && it.tmdbId) ? tmGet("/movie/" + it.tmdbId, {}).then(function (r) { return r && r.id ? r : bySearch(); }, bySearch) : bySearch();
    return p.then(function (r) {
      var m = r ? [r.id, r.genre_ids || (r.genres || []).map(function (g) { return g.id; }), Math.round((r.popularity || 0) * 10) / 10,
        Math.round((r.vote_average || 0) * 10) / 10, r.poster_path || "", r.backdrop_path || "", (r.overview || "").slice(0, 420)] : 0;
      rememberMeta(k, m);
      dbPut("tm", k, m);
      applyMeta(it, m || null);
      onMeta(it);
    }, function () { it._tmq = false; });
  }
  function onMeta(it) {
    if (screen === "home") {
      refreshCardsFor(it.key);
      if (H.zone === "hero" || (H.zone === "nav" && hasHero())) { var f = page().featured[H.heroIdx]; if (f && f.key === it.key) renderHero(); }
      else if (H.infoIt && H.infoIt.key === it.key) { if (H.infoIt !== it) applyMeta(H.infoIt, TMMEM[tmKey(it)]); updateInfo(true); }
    }
    if (screen === "detail" && D.it && D.it.key === it.key) { if (D.it !== it) applyMeta(D.it, TMMEM[tmKey(it)]); renderDetailInfo(); }
  }

  /* ---------------------------------------------------------
     Montagem das páginas (só índices — itens vêm sob demanda)
     --------------------------------------------------------- */
  var CONT = {}, CONT_LIST = [], PAGES = [];
  // "Explore por clima": junta categorias do próprio catálogo pelo nome (funciona com qualquer lista IPTV)
  var MOODS = [
    { id: "rir", n: "Para rir", d: "Comédias para dar risada", re: /com[eé]di|humor|stand.?up|besteirol/i, c: ["#f7b733", "#d9480f"] },
    { id: "adr", n: "Adrenalina", d: "Ação, aventura e suspense", re: /a[cç][aã]o|aventura|policia|crime|suspense|thriller|guerra|faroeste|western/i, c: ["#ff5f45", "#9d0b28"] },
    { id: "fam", n: "Em família", d: "Animações e filmes para todas as idades", re: /infan|kids|crian[cç]|anima[cç]|desenho|fam[ií]li|disney|pixar/i, c: ["#2bd2c0", "#16627e"] },
    { id: "medo", n: "Para arrepiar", d: "Terror e sobrenatural", re: /terror|horror|sobrenatural/i, c: ["#9b59d0", "#2e0f52"] },
    { id: "amor", n: "Romance", d: "Histórias de amor, novelas e doramas", re: /romanc|rom[aâ]ntic|novela|dorama|k-?drama/i, c: ["#ff6fa3", "#8f1d4c"] },
    { id: "real", n: "Histórias reais", d: "Documentários e biografias", re: /document|biograf|hist[oó]ri|true ?crime|reality/i, c: ["#4f8cff", "#1d2f80"] },
    { id: "fic", n: "Ficção e fantasia", d: "Outros mundos, heróis e futuro", re: /fic[cç][aã]o|sci-?fi|fantasi|super.?her|marvel/i, c: ["#7a6cff", "#2a1f86"] },
    { id: "br", n: "Nacionais", d: "Produções brasileiras", re: /naciona|brasil/i, c: ["#38c768", "#0f5f2e"] },
    { id: "anime", n: "Animes", d: "Animações japonesas", re: /anime/i, c: ["#ff8a3d", "#7a1f6b"] }
  ];
  var MOOD_ADULT = /adult|xxx|\+ ?18|18 ?\+|porn|er[oó]tic/i;
  function moodItems() {
    var out = [];
    MOODS.forEach(function (m) {
      var cats = [], n = 0;
      ["movie", "series"].forEach(function (t) {
        (CAT.cats[t] || []).forEach(function (c) {
          if (c.n !== 0 && catOk(t, c.id) && m.re.test(c.name) && !MOOD_ADULT.test(c.name)) { cats.push([t, c.id, c.name]); n += c.n || 0; }
        });
      });
      if (cats.length) out.push({ type: "mood", key: "mood:" + m.id, name: m.n, mood: m, cats: cats, n: n });
    });
    return out;
  }
  var rebuildT = null, lastRebuild = 0;
  function byAdded(a, b) { return (b.added || 0) - (a.added || 0); }

  /* "Continuar assistindo". Filme sai quando termina. Série fica: terminou um episódio, aponta para o próximo;
     só sai pelo botão "Tirar de Continuar" (ou segurando a capa no celular). */
  var REC_MAX = 80;
  function recEntry(key) { for (var i = 0; i < RECENT.length; i++) if (RECENT[i] && RECENT[i].k === key) return RECENT[i]; return null; }
  function epIndex(eps, ep) {                               // a lista pode ter sido trocada por uma mais nova: acha pelo endereço ou pelo número
    if (!eps || !ep) return -1;
    var i = eps.indexOf(ep), j;
    for (j = 0; i < 0 && j < eps.length; j++) if (eps[j].url === ep.url) i = j;
    for (j = 0; i < 0 && j < eps.length; j++) if (eps[j].season === ep.season && eps[j].episode === ep.episode) i = j;
    return i;
  }
  // está em "Continuar assistindo"? (abrir o 1º episódio só para espiar não conta)
  function contHas(e) {
    if (!e || !e.s) return false;
    var pr = getProg(e.u) || {}, f = pr.d ? pr.t / pr.d : 0;
    return e.s.t === "movie" ? f >= 0.02 && f <= 0.92 : !(f < 0.02 && (pr.t || 0) < 60 && /^T1 E1$/.test(e.l || ""));
  }
  function recEp(e) { var m = /T(\d+)\s*E(\d+)/.exec((e && e.l) || ""); return m ? { url: e.u, season: +m[1], episode: +m[2] } : null; }
  function buildCont() {
    CONT = {}; CONT_LIST = [];
    RECENT.forEach(function (e) {
      if (!contHas(e) || CONT[e.k] || CONT_LIST.length >= 30) return;
      var it = unsnap(e.s); if (it) { CONT[e.k] = contInfo(e); CONT_LIST.push(it); }
    });
  }
  function contInfo(e) {
    var pr = getProg(e.u) || {}, f = pr.d ? pr.t / pr.d : 0, lb = e.l ? e.l + " · " : "";
    if (e.s.t === "movie") return { p: f, sub: fmtLeft(pr.d - pr.t), u: e.u, t: pr.t };
    if (f > 0.92) {
      var eps = EPCACHE[e.k], i = epIndex(eps, recEp(e)), nx = i >= 0 ? eps[i + 1] : null;
      return { p: 0, sub: nx ? "T" + nx.season + " E" + nx.episode + " · próximo episódio" : i >= 0 ? "Em dia · visto até " + e.l : e.l ? "Visto " + e.l + " · próximo episódio" : "Próximo episódio", u: e.u, done: true };
    }
    if (f < 0.02) return { p: 0, sub: lb + "começar", u: e.u, t: pr.t || 0, ep: e.l, done: true };
    return { p: f, sub: lb + fmtLeft(pr.d - pr.t), u: e.u, t: pr.t, ep: e.l };
  }
  // cartão de episódio terminado: descobre qual é o próximo (do que está salvo; senão, pergunta com calma)
  var EPASK = {};
  function contNext() {
    var l = CONT_LIST.filter(function (it) { var c = CONT[it.key]; return c && c.done && it.type === "series" && it.seriesId != null && !EPCACHE[it.key] && !EPASK[it.key]; }).slice(0, 8);
    if (!l.length) return;
    l.forEach(function (it) { EPASK[it.key] = 1; });
    (function next() {
      var it = l[0];
      if (!it) return;
      if (screen === "player") { setTimeout(next, 5000); return; }
      l.shift();
      loadEpisodes(it).then(function () {
        var e = recEntry(it.key); if (!CONT[it.key] || !contHas(e)) return;
        CONT[it.key] = contInfo(e); if (screen === "home") refreshCardsFor(it.key);
      }).then(null, function () {}).then(function () { setTimeout(next, 300); });
    })();
  }
  // tira da fileira: fica só a marca com a hora, para o celular tirar também (assistir de novo traz de volta)
  function contDrop(it) {
    var old = recEntry(it.key);
    RECENT = [{ k: it.key, u: "", l: "", ts: Math.max(Date.now(), ((old && old.ts) || 0) + 1), x: 1 }].concat(RECENT.filter(function (e) { return e && e.k !== it.key; })).slice(0, REC_MAX);
    pstore("recent3", RECENT); delete CONT[it.key]; pagesDirty = true;
  }
  function recentOf(t, n) {
    return ((CAT.recent && CAT.recent[t]) || []).filter(function (r) { return catOk(t, r.c); }).slice(0, n || 40).map(function (r) { return mk(t, r.c, r.o); });
  }
  function catSections(t, layout, limit) {
    var l = (CAT.cats[t] || []).filter(function (c) { return c.n !== 0 && catOk(t, c.id); });
    if (limit) l = l.slice(0, limit);
    return l.map(function (c) { return { title: c.name, layout: layout, type: t, cat: c.id, count: c.n }; });
  }
  function featuredFrom(types) {
    var f = [];
    types.forEach(function (t) { f = f.concat(recentOf(t, 8)); });
    f.sort(byAdded);
    f = f.slice(0, 7);
    if (!f.length) {                                       // servidor sem data de inclusão: usa a 1ª categoria carregada
      for (var i = 0; i < types.length && !f.length; i++) {
        var c = catSections(types[i], "poster", 1)[0], m = c ? memItems(types[i], c.cat) : null;
        if (m) f = m.slice(0, 6);
      }
    }
    return f;
  }
  function buildPages() {
    indexCatNames();
    // marca "NOVO": entre os mais novos, adicionados até 14 dias antes do mais recente
    NEWSET = {};
    ["movie", "series"].forEach(function (t) {
      var r = (CAT.recent && CAT.recent[t]) || [];
      if (!r.length) return;
      var lim = (r[0].o.a || 0) - 14 * 86400;
      r.slice(0, 30).forEach(function (x) { if ((x.o.a || 0) >= lim) NEWSET[t + ":" + x.o.i] = 1; });
    });
    buildCont();
    var favVod = [], favLive = [];
    Object.keys(FAV).sort(function (a, b) { return (FAV[b].ts || 0) - (FAV[a].ts || 0); }).forEach(function (k) {
      var it = unsnap(FAV[k].s); if (!it) return;
      if (it.type === "live") favLive.push(it); else favVod.push(it);
    });
    var recentLive = RECENT_LIVE.map(unsnap).filter(Boolean);
    var newMovies = recentOf("movie", 30), newSeries = recentOf("series", 30);
    function hub(title, layout, items, extra) {
      var s = { title: title, layout: layout, items: items };
      if (extra) for (var k in extra) if (extra.hasOwnProperty(k)) s[k] = extra[k];
      return s;
    }
    function contOf(t) { return CONT_LIST.filter(function (i) { return !t || i.type === t; }); }

    PAGES = [{ id: "search", label: "Buscar", icon: true, sections: [], featured: [] }];
    var cr = collRows(), nowD = new Date();

    // ---- Início ----
    var home = [];
    if (CONT_LIST.length) home.push(hub("Continuar assistindo", "wide", contOf(), { cont: true, noBad: true }));
    var intRows = interestRows(), intKeys = {};
    intRows.forEach(function (r) { intKeys[r.k] = 1; home.push(hub(r.t, "poster", r.items)); });
    var top10 = TOP.l.map(unsnap).filter(function (i) { return i && catOk(i.type, i.cat); });
    if (top10.length >= 3) home.push(hub("Em alta esta semana", "top", top10.slice(0, 10)));
    var newEps = Object.keys(NEWEP).map(function (k) { return FAV[k] ? unsnap(FAV[k].s) : null; }).filter(Boolean);
    RECENT.forEach(function (e) { if (NEWEP[e.k] && !newEps.some(function (x) { return x.key === e.k; })) { var x = unsnap(e.s); if (x) newEps.push(x); } });
    if (newEps.length) home.push(hub("Novos episódios", "poster", newEps));
    var forYou = (RECS.forYou || []).map(unsnap).filter(Boolean);
    if (forYou.length >= 4) home.push(hub("Recomendados para você", "poster", forYou));
    if (favVod.length) home.push(hub("Minha Lista", "poster", favVod, { noBad: true }));
    (RECS.because || []).forEach(function (b) {
      if (b.k && intKeys[b.k]) return;
      var l = (b.items || []).map(unsnap).filter(Boolean);
      if (l.length >= 4) home.push(hub((b.liked ? "Porque você curtiu " : "Porque você assistiu ") + b.t, "poster", l));
    });
    var newAll = newMovies.concat(newSeries).sort(byAdded).slice(0, 30);
    if (newAll.length >= 5) home.push(hub("Novidades", "poster", newAll));
    var moods = moodItems();
    if (moods.length >= 2) home.splice(Math.min(home.length, CONT_LIST.length ? 2 : 1), 0, hub("Explore por clima", "mood", moods));
    if (cr.natal && natalSeason()) home.splice(Math.min(home.length, CONT_LIST.length ? 1 : 0), 0, hub("Especial de Natal", "poster", cr.natal));
    if (nowD.getDate() <= 7) {                                // começo do mês: retrospectiva do mês que passou
      var pm = new Date(nowD.getFullYear(), nowD.getMonth() - 1, 1), pym = ymOf(pm);
      if (retroData(pym).s >= 600) home.splice(Math.min(home.length, CONT_LIST.length ? 1 : 0), 0, hub("Sua retrospectiva de " + MESES[pm.getMonth()], "mood", [retroCard(pym, 0)]));
    }
    if (recentLive.length) home.push(hub("Vistos recentemente", "chan", recentLive, { sub: "Canais" }));
    if (favLive.length) home.push(hub("Canais favoritos", "chan", favLive));
    var mc = catSections("movie", "poster", 4), sc = catSections("series", "poster", 3);
    for (var g = 0; g < 4; g++) {
      if (mc[g]) { mc[g].sub = "Filmes"; home.push(mc[g]); }
      if (sc[g]) { sc[g].sub = "Séries"; home.push(sc[g]); }
    }
    if (!home.length) home = catSections("live", "chan", 6);
    PAGES.push({ id: "home", label: "Início", sections: home, featured: featuredFrom(["movie", "series"]) });

    if (catSections("live", "poster").length) {
      var lv = [];
      if (favLive.length) lv.push(hub("Favoritos", "chan", favLive));
      if (recentLive.length) lv.push(hub("Vistos recentemente", "chan", recentLive));
      PAGES.push({ id: "live", label: "Canais", sections: lv.concat(catSections("live", "chan")), featured: [] });
    }
    if (catSections("movie", "poster").length) {
      var mv = [], cm = contOf("movie");
      if (cm.length) mv.push(hub("Continuar assistindo", "wide", cm, { cont: true, noBad: true }));
      var fyM = forYou.filter(function (i) { return i.type === "movie"; });
      if (fyM.length >= 5) mv.push(hub("Recomendados para você", "poster", fyM));
      if (newMovies.length >= 5) mv.push(hub("Adicionados recentemente", "poster", newMovies));
      PAGES.push({ id: "movies", label: "Filmes", sections: mv.concat(catSections("movie", "poster")), featured: featuredFrom(["movie"]) });
    }
    if (catSections("series", "poster").length) {
      var sv = [], cs = contOf("series");
      if (cs.length) sv.push(hub("Continuar assistindo", "wide", cs, { cont: true, noBad: true }));
      var fyS = forYou.filter(function (i) { return i.type === "series"; });
      if (fyS.length >= 5) sv.push(hub("Recomendados para você", "poster", fyS));
      if (newSeries.length >= 5) sv.push(hub("Atualizadas recentemente", "poster", newSeries));
      PAGES.push({ id: "series", label: "Séries", sections: sv.concat(catSections("series", "poster")), featured: featuredFrom(["series"]) });
    }
    if (CAT && (catSections("movie", "poster").length || catSections("series", "poster").length)) {   // sempre no menu; vazia mostra o progresso
      var cl = [], cf = [];
      if (cr.natal && natalSeason()) cl.push(hub("Especial de Natal", "poster", cr.natal));
      cr.sagas.forEach(function (x) { cl.push(hub(x.t, "poster", x.l, { sub: x.sub, order: true })); cf.push(x.l[x.l.length - 1]); });
      if (cr.natal && !natalSeason()) cl.push(hub("Filmes de Natal", "poster", cr.natal));
      PAGES.push({ id: "coll", label: "Coleções", sections: cl, featured: cf.slice(0, 7) });
    }
    var ml = [];
    if (CONT_LIST.length) ml.push(hub("Continuar assistindo", "wide", contOf(), { cont: true, noBad: true }));
    ml.push(hub("Sua retrospectiva", "mood", retroMonths().map(retroCard)));
    var favM = favVod.filter(function (i) { return i.type === "movie"; }), favS = favVod.filter(function (i) { return i.type === "series"; });
    if (favM.length) ml.push(hub("Filmes", "poster", favM, { noBad: true }));
    if (favS.length) ml.push(hub("Séries", "poster", favS, { noBad: true }));
    var upc = UPC.map(function (u) { var x = unsnap(u.s); if (x) x._sub = "T" + u.se + " E" + u.ep + "  ·  " + dayLabel(u.d); return x; }).filter(Boolean);
    if (upc.length) ml.splice(CONT_LIST.length ? 1 : 0, 0, hub("Próximos lançamentos", "wide", upc));
    if (newEps.length) ml.splice(CONT_LIST.length ? 1 : 0, 0, hub("Novos episódios", "poster", newEps));
    if (favLive.length) ml.push(hub("Canais favoritos", "chan", favLive));
    var hid = badItems();
    if (hid.length) ml.push(hub("Escondidos pela faxina", "poster", hid, { noBad: true, sub: "Não abriram 2 vezes" }));
    PAGES.push({ id: "mylist", label: "Minha Lista", sections: ml, featured: [] });
    PAGES.push({ id: "profile", label: PROF.name, avatar: true, icon: false, sections: [], featured: [] });

    lastRebuild = Date.now();
    pagesDirty = false;
    setTimeout(contNext, 1500);
  }
  function pageIndex(id) { for (var i = 0; i < PAGES.length; i++) if (PAGES[i].id === id) return i; return -1; }
  function homeIdx() { return Math.max(0, pageIndex("home")); }
  // reorganiza só quando o usuário está parado (sem "pulos" na tela)
  function scheduleRebuild() {
    if (rebuildT) return;
    rebuildT = setTimeout(function tryIt() {
      var idle = Date.now() - lastKey, since = Date.now() - lastRebuild;
      if (idle < 2500 || since < 6000) { rebuildT = setTimeout(tryIt, 1500); return; }
      rebuildT = null;
      if (screen === "home" && H.zone !== "search") rebuildPages(true);
    }, 2500);
  }

  /* ---------------------------------------------------------
     HOME — barra, destaque e fileiras virtualizadas
     --------------------------------------------------------- */
  var LAY = {
    poster: { cls: "poster", step: 244, rowH: 430, vis: 7 },
    top:    { cls: "top",    step: 364, rowH: 430, vis: 4 },
    wide:   { cls: "wide",   step: 424, rowH: 325, vis: 4 },
    chan:   { cls: "chan",   step: 324, rowH: 270, vis: 5 },
    mood:   { cls: "mood",   step: 344, rowH: 262, vis: 5 }
  };
  var H = { pageIdx: 1, navIdx: 1, zone: "nav", heroIdx: 0, heroBtn: 0, heroBtns: [], row: 0, cols: [], offs: [], rowEls: {}, navT: null, heroT: null, infoIt: null };

  function page() { return PAGES[H.pageIdx]; }
  function secs() { var p = page(); return p && p.sections ? p.sections : []; }
  function secItems(s) {
    var a = s ? (s.items || (s.cat != null ? memItems(s.type, s.cat) : null)) : null;
    if (!a || !BADN || s.noBad) return a;                    // faxina: tira os que não abrem
    if (s._src === a && s._bv === BADV) return s._f;
    s._src = a; s._bv = BADV; s._f = a.filter(function (x) { return !isBad(x); });
    return s._f;
  }
  function hasHero() { var p = page(); return !!(p && p.featured && p.featured.length); }
  function focusedItem() {
    if (!page()) return null;
    if (H.zone === "hero" && hasHero()) return page().featured[H.heroIdx];
    if (H.zone === "search") return S.zone === "res" ? S.results[S.ri] : null;
    var it = secItems(secs()[H.row]);
    return it ? it[H.cols[H.row] || 0] : null;
  }
  var NAV_IC = {
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
    home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    live: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M8 3l4 3 4-3"/>',
    movies: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M17 9h4M3 15h4M17 15h4"/>',
    series: '<rect x="6" y="7" width="15" height="12" rx="2"/><path d="M3 15V6a2 2 0 0 1 2-2h11"/>',
    coll: '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/>',
    mylist: '<path d="M6 3h12v18l-6-4-6 4z"/>'
  };
  // menu lateral: coluna de ícones; abre com os nomes quando o foco está nele
  function renderNav() {
    var h = "", open = H.zone === "nav";
    PAGES.forEach(function (p, i) {
      var c = "navi" + (i === H.pageIdx ? " active" : "") + (open && i === H.navIdx ? " focus" : "");
      var ic = p.avatar ? avatarHTML(PROF, 44) : '<svg viewBox="0 0 24 24">' + (NAV_IC[p.id] || NAV_IC.home) + "</svg>";
      h += '<div data-nav="' + i + '" class="' + c + '"><span class="nic">' + ic + '</span><span class="nlb">' + esc(p.id === "search" ? "Buscar" : p.avatar ? "Perfil · " + p.label : p.label) + "</span></div>";
    });
    $("navItems").innerHTML = h;
    var hm = $("home");
    if ((hm.className.indexOf(" navOpen") >= 0) !== (open && screen === "home")) applyHomeClass();
  }
  function applyHomeClass() {
    var p = page(), c = "screen" + (screen === "home" ? " active" : "");
    if (p && p.id === "search") c += " searching st-top";
    else { c += H.zone === "rows" ? " st-browse" : " st-top"; if (!hasHero()) c += " nohero"; }
    if (H.zone === "nav" && screen === "home") c += " navOpen";
    $("home").className = c;
  }
  function clearRows() { $("rows").innerHTML = ""; H.rowEls = {}; }
  function computeOffsets() {
    var o = 0;
    H.offs = secs().map(function (s) { var r = o; o += LAY[s.layout].rowH; return r; });
  }
  function rowsBase() { return hasHero() && H.zone !== "rows" ? 796 : 580; }
  function setPage(i) { if (S.mood && PAGES[i] && PAGES[i].id !== "search") S.mood = null; H.pageIdx = i; H.row = 0; H.cols = []; H.heroIdx = 0; H.heroBtn = 0; fullRender(); }
  function fullRender() {
    clearRows(); computeOffsets(); renderNav(); applyHomeClass();
    if (page().id === "search") { previewStop(); renderSearch(true); buildIndex(function () {}); }   // índice pronto quando a 1ª letra chegar
    else { renderHero(); renderRows(); updateInfo(true); }
    emptyCheck(); heroTick();
  }
  function refreshHome() {
    applyHomeClass(); renderNav(); renderHeroBtns(); renderRows();
    if (H.zone !== "rows" && hasHero()) previewSchedule(page().featured[H.heroIdx], $("heroBg"));
    else updateInfo(true);
    heroTick();
  }
  function emptyCheck() {
    var p = page(), el = $("emptyMsg");
    if (p.id !== "search" && !secs().length) {
      el.innerHTML = p.id === "mylist"
        ? "Sua lista está vazia.<br>Nos detalhes de um filme ou série escolha <b>Minha Lista</b>,<br>ou aperte o botão <b style=\"color:#e3c400\">amarelo</b> sobre qualquer título ou canal."
        : p.id === "coll" ? collMsg()
        : "Nada por aqui ainda.";
      el.className = "show";
    } else el.className = "";
  }
  // aba Coleções vazia: mostra em que pé está a montagem (e começa se ainda não começou)
  function collMsg() {
    var st = COLL_ST, ver = UPD.mine ? '<br><span class="hint">Maik Player ' + esc(UPD.mine) + "</span>" : "";
    if (!CAT || !CAT.ts) return 'Montando as suas coleções<br><b>Esperando o catálogo terminar de baixar…</b><br><span class="hint">Elas aparecem aqui assim que a lista estiver completa.</span>' + ver;
    if (!collRunning && st.phase === "") { st.phase = "idx"; setTimeout(function () { computeColl(false); if (!collRunning) st.phase = "done"; }, 0); }
    if (collRunning || st.phase === "idx") {
      var what = st.phase === "scan" && st.todo ? "Procurando as sagas no seu catálogo… " + st.done + " de " + st.todo
        : st.phase === "tmdb" ? "Buscando as sagas no TMDB… " + (st.stot ? st.sdone + " de " + st.stot : "") : "Preparando…";
      return "Montando as suas coleções<br><b>" + what + '</b><br><span class="hint">Só na primeira vez. Deixe a TV parada nesta tela que fica pronto mais rápido.</span>' + ver;
    }
    var nT = 0; ["movie", "series"].forEach(function (t) { (CAT.cats[t] || []).forEach(function (c) { nT += c.n || 0; }); });
    return "Não encontrei sagas no seu catálogo" + (nT ? " (" + fmtN(nT) + " títulos)" : "") + '.<br><span class="hint">Cada coleção junta os filmes de uma saga (Harry Potter, Velozes e Furiosos, Nárnia…) que existem na sua lista.</span>' + ver;
  }
  var collStatusOn = false;
  setInterval(function () {                                 // atualiza o progresso da aba Coleções
    var on = screen === "home" && page() && page().id === "coll";
    if (on && !secs().length) emptyCheck();
    if (Sync.running) { collStatusOn = false; return; }
    if (!on) { if (collStatusOn) { collStatusOn = false; idleStatus(); } return; }
    var st = COLL_ST, inf = COLL.info, txt;
    if (collRunning) txt = st.phase === "scan" ? "Coleções · procurando sagas " + st.done + "/" + st.todo : st.phase === "tmdb" ? "Coleções · buscando sagas no TMDB " + st.sdone + "/" + st.stot : "Coleções · preparando…";
    else if (inf) txt = inf.sg + (inf.sg === 1 ? " saga" : " sagas") + " · TMDB " + inf.tm + "/" + inf.of + " · " + inf.cats + " categorias" + (inf.fail ? " · " + inf.fail + " não abriram" : "");
    else txt = "";
    if (txt && /^\d+\.\d+/.test(UPD.mine || "")) txt += " · v" + UPD.mine;
    syncStatus(esc(txt)); collStatusOn = true;
  }, 1500);

  // ---- destaque ----
  function kickerOf(it) { return it.type === "live" ? "Canal ao vivo" : it.type === "series" ? "Série" : "Filme"; }
  function kickerHTML(it, badge) {
    var tg = badge ? null : tagOf(it), b = badge || (tg ? tg[1] : "");
    return esc(kickerOf(it)) + (b ? '<span class="kb' + (tg ? " t-" + tg[2] : "") + '">' + esc(b) + "</span>" : "");
  }
  // ---- etiquetas de contexto: por que este título está aqui (como a Netflix) ----
  var TOPRANK = {}, TOPRANK_TS = -1, FORYOU = {}, FORYOU_TS = -1;
  function topRank(it) {
    if (TOPRANK_TS !== TOP.ts) { TOPRANK = {}; TOP.l.forEach(function (sn, i) { var x = unsnap(sn); if (x && i < 10) TOPRANK[x.key] = i + 1; }); TOPRANK_TS = TOP.ts; }
    return TOPRANK[it.key] || 0;
  }
  function forYouHas(it) {
    if (FORYOU_TS !== RECS.ts) { FORYOU = {}; (RECS.forYou || []).slice(0, 20).forEach(function (sn) { var x = unsnap(sn); if (x) FORYOU[x.key] = 1; }); FORYOU_TS = RECS.ts; }
    return !!FORYOU[it.key];
  }
  function addedRecent(it) {
    var a = it.added || 0; if (!a) return false;
    if (a < 1e12) a *= 1000;
    var age = Date.now() - a;
    return age < 7 * 86400000 && age > -86400000;
  }
  // [texto curto do card, texto do destaque, cor]
  function tagOf(it) {
    if (!it || !it.key || it.type === "live" || it.type === "mood" || it.retro) return null;
    if (NEWEP[it.key]) return ["NOVO EP.", "Novo episódio", "ep"];
    var r = topRank(it);
    if (r) return ["TOP 10", "Top 10 · nº " + r + " esta semana", "top"];
    if (it.isNew || addedRecent(it)) return ["NOVIDADE", "Chegou esta semana", "new"];
    if (forYouHas(it)) return ["PRA VOCÊ", "Combina com você", "you"];
    if ((it.rating || 0) >= 8.3) return ["ACLAMADO", "Aclamado · nota " + (Math.round(it.rating * 10) / 10).toFixed(1), "acl"];
    return null;
  }
  function genreNames(it) {
    var names = GENRES[it.type === "series" ? "tv" : "movie"], out = [];
    (it.genres || []).forEach(function (g) { if (names[g] && out.length < 2) out.push(names[g]); });
    if (!out.length && it.genreText) out = it.genreText.split(/\s*[,\/]\s*/).slice(0, 2);
    return out.join(", ");
  }
  function metaHTML(it, ext) {
    var p = [];
    var c = function (t, k) { return '<span class="mc' + (k ? " " + k : "") + '">' + t + "</span>"; };
    if (it.type === "live") {
      p.push(c("AO VIVO", "live"));
      if (it.num) p.push(c("Canal " + esc(it.num)));
      if (it.group) p.push(c(esc(it.group)));
    } else {
      if (it.year) p.push(c(it.year));
      if (ext) p.push(ext.indexOf('class="mc') >= 0 ? ext : c(esc(ext), "left"));
      var g = genreNames(it) || it.group; if (g) p.push(c(esc(g).replace(/, /g, " · ")));
      if (it.rating) p.push(c("★ " + Number(it.rating).toFixed(1), "star"));
      qNames(it).forEach(function (n) { p.push(c(n, "q")); });
    }
    return p.join("");
  }
  function renderHero() {
    if (!hasHero()) return;
    var f = page().featured;
    if (H.heroIdx >= f.length) H.heroIdx = 0;
    var it = f[H.heroIdx], c = CONT[it.key];
    f.forEach(ensureMeta);                                // só 7 itens: busca o fundo de todos
    $("heroKicker").innerHTML = kickerHTML(it, c && !c.done ? "Continuar" + (c.ep ? " " + c.ep : "") : "");
    $("heroTitle").textContent = it.name;
    $("heroMeta").innerHTML = metaHTML(it);
    $("heroOverview").textContent = it.overview || "";
    var badge = "";
    if (c && !c.done) badge = "<b>●</b>Continuar" + (c.ep ? " " + esc(c.ep) : "");
    else if (it.isNew) badge = "<b>●</b>Novidade";
    $("heroBadge").innerHTML = "";
    var dots = "";
    if (f.length > 1) for (var i = 0; i < f.length; i++) dots += '<i class="' + (i === H.heroIdx ? "on" : "") + '"></i>';
    $("heroDots").innerHTML = dots;
    setBg($("heroBg"), it.backdrop || it.logo, !it.backdrop);
    if (screen === "home" && H.zone !== "rows") previewSchedule(it, $("heroBg"));
    renderHeroBtns();
  }
  function renderHeroBtns() {
    if (!hasHero()) return;
    var it = page().featured[H.heroIdx], c = CONT[it.key];
    H.heroBtns = [
      { label: c && !c.done ? "Continuar" : "Assistir", icon: ICO.play, act: function () { playPrimary(it, "home"); } },
      { label: "Mais informações", icon: ICO.info, act: function () { openDetail(it, true); } }
    ];
    var h = "";
    H.heroBtns.forEach(function (b, i) {
      var cls = "btn" + (H.zone === "hero" && i === H.heroBtn ? " focus" : (H.zone !== "hero" && i === 0 ? " on" : ""));
      h += '<div data-hb="' + i + '" class="' + cls + '">' + b.icon + esc(b.label) + "</div>";
    });
    $("heroBtns").innerHTML = h;
  }
  function heroTick() {
    clearTimeout(H.heroT);
    if (!hasHero() || page().featured.length < 2) return;
    H.heroT = setTimeout(function () {
      if (screen === "home" && H.zone !== "rows" && H.zone !== "search" && hasHero() && Date.now() - lastKey > 7000 && !PV.el) {
        H.heroIdx = (H.heroIdx + 1) % page().featured.length; renderHero();
      }
      heroTick();
    }, 9000);
  }
  function setBg(pair, url, poster) {
    if (pair._url === url) return;
    pair._url = url;
    var L = pair.children, tok = (pair._tok || 0) + 1;
    pair._tok = tok;
    if (!url) { L[0].className = "bgL"; L[1].className = "bgL"; return; }
    var img = new Image();
    img.onload = function () {
      if (pair._tok !== tok) return;
      var cur = pair._cur || 0, nx = 1 - cur;
      L[nx].style.backgroundImage = cssUrl(url);
      L[nx].className = "bgL show" + (poster ? " poster" : "");
      L[cur].className = L[cur].className.replace(" show", "");
      pair._cur = nx;
    };
    img.onerror = function () { if (pair._tok === tok) { L[0].className = "bgL"; L[1].className = "bgL"; } };
    img.src = url;
  }

  /* ---------------------------------------------------------
     PRÉVIA DE TRAILER NO FUNDO (estilo Netflix)
     Foco parado 3 s num título -> o trailer/teaser (TMDB -> YouTube)
     começa atrás do título. Só existe UM player por vez e ele é
     destruído assim que o foco sai. Se o YouTube recusar o player
     embutido nesta TV, a prévia se desliga sozinha na sessão.
     --------------------------------------------------------- */
  var PV = { t: null, pre: null, el: null, frame: null, it: null, pair: null, key: null, keys: null, host: false, playing: false,
    failT: null, muteT: null, fails: 0, tok: 0, ok: CFG.trailerPreview !== false, delay: CFG.trailerDelay > 0 ? CFG.trailerDelay : 3000 };
  var TRV = CFG.trailerVolume > 0 ? CFG.trailerVolume : 45;          // volume
  var TRS = CFG.trailerStart >= 0 ? CFG.trailerStart : 2;            // começa alguns segundos depois (pula a tela de classificação)
  var BADKEY = {}, VIDMEM = {};
  // player persistente (trailer.html v2): fica carregado ATRÁS da tela e só troca de vídeo.
  // Sem recarregar a página e o player do YouTube a cada título, o trailer começa bem mais rápido.
  var HOST = { el: null, fr: null, mode: CFG.trailerProxy ? "unknown" : "legacy", ready: false, last: 0, readyT: null };

  // lista de trailers candidatos (melhor primeiro): se um não puder ser incorporado, tenta o próximo
  function tmVideos(it) {
    return tmIdOf(it).then(function (id) {
      if (!id) return [];
      var tv = it.type === "series", k = "vid2:" + (tv ? "tv:" : "mv:") + id;
      if (VIDMEM[k]) return VIDMEM[k];
      return dbGet("tm", k).then(function (c) {
        if (c && Date.now() - c.ts < 7 * 86400000) return (VIDMEM[k] = c.v || []);
        return tmGet((tv ? "/tv/" : "/movie/") + id + "/videos", { include_video_language: "pt,en,null" }).then(function (r) {
          function score(v) { return (v.type === "Trailer" ? 0 : v.type === "Teaser" ? 1 : 3) + (v.iso_639_1 === "pt" ? 0 : 2) + (v.official ? 0 : 0.5); }
          var l = ((r && r.results) || []).filter(function (v) { return v.site === "YouTube" && v.key && score(v) < 5; });
          l.sort(function (a, b) { return score(a) - score(b); });
          var v = l.slice(0, 4).map(function (x) { return x.key; });
          dbPut("tm", k, { ts: Date.now(), v: v });
          return (VIDMEM[k] = v);
        }, function () { return []; });
      });
    }, function () { return []; });
  }
  function tmVideo(it) { return tmVideos(it).then(function (l) { for (var i = 0; i < l.length; i++) if (!BADKEY[l[i]]) return l[i]; return l[0] || null; }); }

  function warmHost() {
    if (!PV.ok || HOST.mode === "legacy" || HOST.el) return;
    var el = document.createElement("div");
    el.id = "pvHost";
    el.innerHTML = '<iframe tabindex="-1" frameborder="0" allow="autoplay; encrypted-media"></iframe>';
    document.body.insertBefore(el, document.body.firstChild);
    HOST.el = el; HOST.fr = el.firstChild; HOST.ready = false; HOST.last = Date.now();
    HOST.fr.src = CFG.trailerProxy + (CFG.trailerProxy.indexOf("?") < 0 ? "?" : "&") + "host=1&vol=" + TRV;
    clearTimeout(HOST.readyT);
    HOST.readyT = setTimeout(function () { if (!HOST.ready && HOST.mode !== "v2") hostLegacy(); else if (!HOST.ready) destroyHost(); }, 15000);
  }
  function hostLegacy() { HOST.mode = "legacy"; destroyHost(); }      // trailer.html antigo: usa o modo de 1 player por título
  function destroyHost() {
    clearTimeout(HOST.readyT);
    if (HOST.el) { try { HOST.fr.src = "about:blank"; } catch (e) {} if (HOST.el.parentNode) HOST.el.parentNode.removeChild(HOST.el); }
    HOST.el = null; HOST.fr = null; HOST.ready = false;
  }
  function hostPost(m) { try { HOST.fr.contentWindow.postMessage(JSON.stringify(m), "*"); } catch (e) {} }
  setInterval(function () {                                  // libera a memória do player depois de 5 min sem uso
    if (HOST.el && !PV.host && Date.now() - HOST.last > 300000) destroyHost();
  }, 60000);

  function previewSchedule(it, pair) {
    if (it && PV.it && PV.it.key === it.key && PV.pair === pair) return;          // mesmo título: deixa continuar
    // mesmo título em outra área (ex.: destaque -> detalhes): o vídeo continua, só muda de lugar
    if (it && PV.it && PV.it.key === it.key && PV.host && PV.playing) { PV.it = it; pvMove(pair); return; }
    previewStop();
    if (!PV.ok || !it || it.type === "live" || it.type === "mood" || !hasTmdb()) return;
    PV.it = it; PV.pair = pair;
    var tok = PV.tok, t0 = Date.now();
    PV.revealAt = t0 + PV.delay;
    // já busca o trailer enquanto o foco "assenta". Com o player persistente o vídeo começa a carregar
    // SEM SOM 1,5 s antes e aparece (com som) quando completa o tempo de espera.
    PV.pre = setTimeout(function () {
      tmVideo(it).then(function (key) {
        if (PV.tok !== tok || !key) return;
        warmHost();
        var lead = HOST.mode !== "legacy" && HOST.el ? 1500 : 0;
        PV.t = setTimeout(function () { if (PV.tok === tok) previewStart(pair, key); }, Math.max(0, PV.delay - lead - (Date.now() - t0)));
      });
    }, 350);
  }
  function previewStart(pair, key) {
    var tok = PV.tok;
    PV.key = key; PV.playing = false;
    if (HOST.mode !== "legacy" && HOST.el && !HOST.ready) {             // player persistente ainda carregando: espera até 4 s
      var waited = 0;
      (function wait() {
        if (PV.tok !== tok) return;
        if (HOST.ready) return previewStart(pair, key);
        if (HOST.mode === "legacy" || !HOST.el || waited >= 4000) return legacyStart(pair, key);
        waited += 250; setTimeout(wait, 250);
      })();
      return;
    }
    if (HOST.mode !== "v2" || !HOST.ready) return legacyStart(pair, key);
    PV.host = true; PV.el = HOST.el;
    pvMove(pair);
    hostPost({ flix: "load", v: key, vol: TRV, start: TRS, mute: true });
    HOST.last = Date.now();
    PV.failT = setTimeout(function () { if (PV.tok === tok && !PV.playing) pvFail(0); }, 12000);
  }
  // posiciona o player persistente exatamente sobre a área do fundo (ele fica atrás da tela)
  function pvMove(pair) {
    if (!HOST.el) return;
    var r = pair.getBoundingClientRect(), w = Math.round(r.width), h = Math.round(r.height);
    if (!w || !h) return;
    var sc = Math.max(w / 16, h / 9) * 1.16, fw = Math.round(16 * sc), fh = Math.round(9 * sc);   // "cover" + corta as bordas do YouTube
    var hs = HOST.el.style, fs = HOST.fr.style;
    hs.left = Math.round(r.left) + "px"; hs.top = Math.round(r.top) + "px"; hs.width = w + "px"; hs.height = h + "px";
    hs.borderRadius = "0";      // cantos arredondados em cima de vídeo deixam a imagem preta no webOS (o som continua)
    fs.width = fw + "px"; fs.height = fh + "px"; fs.left = Math.round((w - fw) / 2) + "px"; fs.top = Math.round((h - fh) / 2) + "px";
    if (PV.pair && PV.pair !== pair) unmarkPair(PV.pair);
    PV.pair = pair;
    if (PV.playing) markPair(pair);
  }
  function markPair(p) { p.classList.add("pvOn"); if (p.id === "heroBg") $("hero").classList.add("pvOn"); }
  function unmarkPair(p) { p.classList.remove("pvOn"); if (p.id === "heroBg") $("hero").classList.remove("pvOn"); }
  function pvReveal() {
    PV.shown = true;
    if (PV.host) { if (HOST.el) HOST.el.className = "on"; if (PV.pair) markPair(PV.pair); hostPost({ flix: "unmute", vol: TRV }); }
    else if (PV.el) PV.el.className = "pv on";
  }

  // modo antigo: um iframe por título (trailer.html v1 ou sem página auxiliar)
  function legacyStart(pair, key) {
    var w = pair.offsetWidth, h = pair.offsetHeight, tok = PV.tok;
    if (!w || !h) return;
    PV.host = false; PV.key = key;
    var sc = Math.max(w / 16, h / 9) * 1.16, fw = Math.round(16 * sc), fh = Math.round(9 * sc);
    var src = CFG.trailerProxy
      ? CFG.trailerProxy + (CFG.trailerProxy.indexOf("?") < 0 ? "?" : "&") + "v=" + encodeURIComponent(key) + "&vol=" + TRV
      : "https://www.youtube.com/embed/" + key + "?autoplay=1&controls=0&disablekb=1&fs=0&iv_load_policy=3&modestbranding=1&playsinline=1&rel=0&cc_load_policy=0&enablejsapi=1&hl=pt-BR&start=" + TRS;
    var box = document.createElement("div");
    box.className = "pv";
    box.innerHTML = '<iframe tabindex="-1" frameborder="0" allow="autoplay; encrypted-media" style="width:' + fw + "px;height:" + fh + "px;left:" + Math.round((w - fw) / 2) + "px;top:" + Math.round((h - fh) / 2) + 'px"></iframe>';
    pair.appendChild(box);
    var fr = box.firstChild;
    PV.el = box; PV.frame = fr; PV.playing = false;
    fr.onload = function () {
      if (PV.frame !== fr) return;
      pvSend("listening");
      pvCmd("setVolume", [TRV]);
      // sem página auxiliar alguns webOS não repassam o estado do player: mostra mesmo assim
      if (!CFG.trailerProxy) setTimeout(function () { if (PV.frame === fr && PV.tok === tok) { PV.playing = true; clearTimeout(PV.failT); pvReveal(); } }, 4500);
    };
    fr.src = src;
    PV.muteT = setTimeout(function () { if (PV.frame === fr && !PV.playing) { pvCmd("mute"); pvCmd("playVideo"); pvPost({ flix: "mute" }); } }, 5000);
    PV.failT = setTimeout(function () { if (PV.frame === fr && !PV.playing) pvFail(0); }, 14000);
  }
  function pvSend(ev) { try { PV.frame.contentWindow.postMessage(JSON.stringify({ event: ev, id: 1, channel: "widget" }), "*"); } catch (e) {} }
  function pvCmd(f, a) { try { PV.frame.contentWindow.postMessage(JSON.stringify({ event: "command", func: f, args: a || [], id: 1, channel: "widget" }), "*"); } catch (e) {} }
  function pvPost(m) { try { PV.frame.contentWindow.postMessage(JSON.stringify(m), "*"); } catch (e) {} }
  function pvFail(code) {
    var it = PV.it, pair = PV.pair, key = PV.key;
    // 2/5/100/101/150: problema só DESTE vídeo (ex.: dono bloqueou incorporação) -> tenta o próximo trailer
    if (code === 2 || code === 5 || code === 100 || code === 101 || code === 150) {
      if (key) BADKEY[key] = 1;
      previewStop();
      if (it && pair) { PV.it = it; PV.pair = pair; var tok = PV.tok; tmVideo(it).then(function (k2) { if (PV.tok === tok && k2 && !BADKEY[k2]) previewStart(pair, k2); }); }
      return;
    }
    PV.fails++;
    if (PV.fails >= 3 && PV.ok) {
      PV.ok = false;
      toast("Prévia de trailers indisponível" + (code ? " (YouTube erro " + code + ")" : "") + " · use o botão Trailer nos detalhes");
    }
    previewStop();
  }
  function onPlayState(st) {
    if (st === 1 && !PV.playing) {
      PV.playing = true; PV.fails = 0; clearTimeout(PV.failT); clearTimeout(PV.muteT);
      var tok = PV.tok, wait = Math.max(700, (PV.revealAt || 0) - Date.now());   // 0,7 s: o título do YouTube some
      setTimeout(function () { if (PV.tok === tok) pvReveal(); }, wait);
    } else if (st === 2 && PV.host && PV.shown && !PV.retried) {           // TV pausou ao ligar o som: segue sem som
      PV.retried = true; hostPost({ flix: "mute" });
    } else if (st === 0) {                                                  // acabou: volta para a imagem
      var it = PV.it, pair = PV.pair;
      previewStop(); PV.it = it; PV.pair = pair;                            // não recomeça enquanto o foco continuar ali
    }
  }
  window.addEventListener("message", function (e) {
    var d; try { d = typeof e.data === "string" ? JSON.parse(e.data) : e.data; } catch (x) { return; }
    if (!d) return;
    if (HOST.fr && e.source === HOST.fr.contentWindow) {
      if (d.flix === "ready" && d.ver >= 2) { HOST.ready = true; HOST.mode = "v2"; clearTimeout(HOST.readyT); return; }
      if (d.flix === "error" && !HOST.ready) { hostLegacy(); return; }
      if (!PV.host || !PV.key || (d.v && d.v !== PV.key)) return;          // evento de um vídeo anterior
      if (d.flix === "error") { pvFail(d.e); return; }
      if (d.flix === "state") onPlayState(d.s);
      return;
    }
    if (!PV.frame || e.source !== PV.frame.contentWindow) return;
    if (d.event === "onError") { pvFail(d.info); return; }
    if (d.flix === "error") { pvFail(d.e); return; }
    onPlayState(d.flix === "state" ? d.s : d.event === "onStateChange" ? d.info : (d.info && d.info.playerState));
  });
  // abre o vídeo no app do YouTube da TV (o Voltar do YouTube retorna para cá)
  var ytBridge = null;
  function launchYouTube(key) {
    var params = { id: "youtube.leanback.v4", params: { contentTarget: "https://www.youtube.com/tv?v=" + key } };
    if (window.FlixTizenYT) { window.FlixTizenYT(key, function () { toast("Não consegui abrir o YouTube nesta TV"); }); return; }
    try {
      if (window.webOS && window.webOS.service && window.webOS.service.request) {
        window.webOS.service.request("luna://com.webos.applicationManager", { method: "launch", parameters: params,
          onFailure: function () { toast("Não consegui abrir o YouTube"); } });
        return;
      }
      if (window.PalmServiceBridge) {
        ytBridge = new window.PalmServiceBridge();
        ytBridge.onservicecallback = function (r) { try { if (JSON.parse(r).returnValue === false) toast("Não consegui abrir o YouTube"); } catch (e) {} };
        ytBridge.call("luna://com.webos.applicationManager/launch", JSON.stringify(params));
        return;
      }
    } catch (e) {}
    toast("Não consegui abrir o YouTube nesta TV");
  }
  function previewStop() {
    clearTimeout(PV.t); clearTimeout(PV.pre); clearTimeout(PV.failT); clearTimeout(PV.muteT);
    PV.tok++;
    if (PV.host) {
      if (HOST.el) { HOST.el.className = ""; hostPost({ flix: "stop" }); HOST.last = Date.now(); }
      if (PV.pair) unmarkPair(PV.pair);
    } else if (PV.el) {
      var el = PV.el, fr = PV.frame;
      try { fr.src = "about:blank"; } catch (e) {}             // corta o som na hora
      el.className = "pv";
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 400);
    }
    PV.it = null; PV.pair = null; PV.key = null; PV.playing = false; PV.el = null; PV.frame = null; PV.host = false; PV.shown = false; PV.retried = false;
  }

  // ---- painel de informação ----
  var infoT = null, infoEpgT = null, infoMetaT = null;
  function updateInfo(force) {
    var p = page();
    if (!p || p.id === "search" || (H.zone !== "rows" && hasHero())) return;
    var items = secItems(secs()[H.row]), it = items ? items[H.cols[H.row] || 0] : null;
    if (!force && it === H.infoIt) return;
    H.infoIt = it;
    showInfo(it);
  }
  function showInfo(it) {
    clearTimeout(infoT); clearTimeout(infoEpgT); clearTimeout(infoMetaT);
    metaSync(it);
    if (H.zone === "rows" || !hasHero()) previewSchedule(it, $("infoBg"));
    if (!it) {
      var s = secs()[H.row];
      $("infoKicker").textContent = ""; $("infoTitle").textContent = s && !secItems(s) ? s.title : "";
      var rw = H.rowEls[H.row];
      $("infoMeta").innerHTML = ""; $("infoOverview").textContent = s && !secItems(s) ? (rw && rw.state === "fail" ? "O servidor não respondeu. Aperte OK para tentar de novo." : "Carregando…") : "";
      setBg($("infoBg"), null); $("infoLogo").className = ""; return;
    }
    if (it.retro) {
      $("infoKicker").innerHTML = "Retrospectiva";
      $("infoTitle").textContent = "Sua retrospectiva · " + it.name;
      $("infoMeta").innerHTML = '<span class="mc">' + esc(it.sub2 || "") + "</span>";
      $("infoOverview").textContent = "Quanto você assistiu, seus títulos favoritos e seus hábitos no mês. OK para abrir.";
      setBg($("infoBg"), null); $("infoLogo").className = "";
      return;
    }
    if (it.type === "mood") {
      $("infoKicker").innerHTML = "Explorar";
      $("infoTitle").textContent = it.name;
      $("infoMeta").innerHTML = '<span class="mc">' + (it.n ? fmtN(it.n) + " títulos" : "Catálogo") + '</span><span class="mc">' + esc(it.cats.map(function (c) { return c[2]; }).slice(0, 3).join(" · ")) + "</span>";
      $("infoOverview").textContent = it.mood.d + ". OK para ver tudo junto, sem precisar procurar categoria por categoria.";
      setBg($("infoBg"), null); $("infoLogo").className = "";
      return;
    }
    $("infoKicker").innerHTML = kickerHTML(it);
    $("infoTitle").textContent = it.name;
    $("infoMeta").innerHTML = metaHTML(it, CONT[it.key] && !CONT[it.key].done ? CONT[it.key].sub : "");
    var ov = $("infoOverview");
    if (it.type === "live") {
      ov.innerHTML = EPG[it.sid] ? epgInfoHTML(EPG[it.sid].list) : "";
      infoEpgT = setTimeout(function () {
        loadEpg(it, function (x, list) { if (H.infoIt === x && screen === "home") ov.innerHTML = epgInfoHTML(list); });
      }, 500);
    } else {
      ov.textContent = it.overview || "";
      infoMetaT = setTimeout(function () { if (H.infoIt === it) ensureMeta(it); }, 450);   // só depois que o foco "assenta"
    }
    infoT = setTimeout(function () {
      var lg = $("infoLogo");
      if (it.type === "live") {
        setBg($("infoBg"), null);
        lg.innerHTML = it.logo ? '<span data-alt=""><img src="' + esc(it.logo) + '"></span>' : "";
        lg.className = it.logo ? "show" : "";
      } else {
        lg.className = "";
        setBg($("infoBg"), it.backdropSm || it.logo, !it.backdrop);
      }
    }, 260);
  }

  // ---- fileiras ----
  function renderRows() {
    var SE = secs(), rowsEl = $("rows");
    if (!SE.length) return;
    var browse = H.zone === "rows";
    var from = Math.max(0, H.row - 1), to = Math.min(SE.length - 1, H.row + 3);
    for (var k in H.rowEls) if (H.rowEls.hasOwnProperty(k)) {
      var n = +k;
      if (n < from || n > to) { rowsEl.removeChild(H.rowEls[k].el); delete H.rowEls[k]; }
    }
    for (var i = from; i <= to; i++) {
      var r = H.rowEls[i] || (H.rowEls[i] = makeRow(i));
      var cls = "row" + (browse && i < H.row ? " gone" : "") + (browse && i === H.row ? " cur" : "");
      if (r.el.className !== cls) r.el.className = cls;
      updateTrack(i);
    }
    tx(rowsEl, 0, rowsBase() - (H.offs[H.row] || 0));
  }
  function rowTitleHTML(s) {
    var items = secItems(s), n = items ? items.length : s.count;
    return esc(s.title) + (s.sub ? "<em>" + esc(s.sub) + "</em>" : (s.cat != null && n ? "<em>" + fmtN(n) + "</em>" : ""));
  }
  function makeRow(i) {
    var s = secs()[i], el = document.createElement("div");
    el.style.top = H.offs[i] + "px";
    el.style.height = LAY[s.layout].rowH + "px";
    el.innerHTML = '<div class="rowTitle">' + rowTitleHTML(s) + '</div><div class="track"></div>';
    $("rows").appendChild(el);
    return { el: el, track: el.lastChild, cards: {}, s: s, state: "" };
  }
  function updateTrack(i) {
    var r = H.rowEls[i], s = secs()[i];
    if (!r || !s) return;
    var L = LAY[s.layout], items = secItems(s);
    if (!items) {                                           // ainda não carregada: esqueleto + pede a categoria
      if (r.state !== "skel" && r.state !== "fail") {
        var h = "";
        for (var q = 0; q < L.vis + 1; q++) h += '<div class="card skel ' + L.cls + '" style="left:' + q * L.step + 'px"></div>';
        r.track.innerHTML = h; r.cards = {}; r.state = "skel"; tx(r.track, 0, 0);
        loadCat(s.type, s.cat).then(function () {
          if (H.rowEls[i] !== r) return;
          if (screen !== "home") { r.state = ""; return; }     // saiu da tela: pede de novo quando voltar
          r.el.firstChild.innerHTML = rowTitleHTML(s);
          updateTrack(i);
          if (i === H.row) updateInfo(true);
        }, function () {
          if (H.rowEls[i] !== r) return;
          if (screen !== "home") { r.state = ""; return; }
          r.state = "fail"; r.fails = (r.fails || 0) + 1;
          r.track.innerHTML = '<div class="rowEmpty" data-rf="' + i + '">Não carregou agora. Aperte <b>OK</b> para tentar de novo.</div>';
          if (i === H.row) updateInfo(true);
          if (r.fails < 6) setTimeout(function () { retryRow(i, r); }, 20000);      // e tenta sozinho
        });
      }
      return;
    }
    if (r.state !== "ok") { r.track.innerHTML = ""; r.cards = {}; r.state = "ok"; }
    if (!items.length) { r.track.innerHTML = '<div class="rowEmpty">Nenhum conteúdo nesta categoria</div>'; return; }
    var n = items.length, col = H.cols[i] || 0;
    if (col >= n) col = H.cols[i] = n - 1;
    var sc = Math.max(0, Math.min(col, n - L.vis));
    var first = Math.max(0, sc - 1), last = Math.min(n - 1, sc + L.vis + 1);
    for (var c in r.cards) if (r.cards.hasOwnProperty(c)) {
      var ci = +c;
      if (ci < first || ci > last) { r.track.removeChild(r.cards[c]); delete r.cards[c]; }
    }
    for (var j = first; j <= last; j++) {
      var el = r.cards[j];
      if (!el) {
        el = r.cards[j] = document.createElement("div");
        el.setAttribute("data-r", i); el.setAttribute("data-c", j);
        el.style.left = (j * L.step) + "px";
        fillCard(el, items[j], s);
        r.track.appendChild(el);
        if (!items[j].logo || s.layout === "wide") ensureMeta(items[j]);   // sem capa: busca no TMDB
      }
      var foc = H.zone === "rows" && i === H.row && j === col;
      var cls = el._base + (j < sc ? " past" : "") + (foc ? " focus" : "");
      if (el.className !== cls) el.className = cls;
    }
    tx(r.track, -sc * L.step, 0);
  }
  function retryRow(i, r) {
    r = r || H.rowEls[i];
    if (!r || H.rowEls[i] !== r || r.state !== "fail" || screen !== "home") return false;
    r.state = ""; updateTrack(i); if (i === H.row) updateInfo(true);
    return true;
  }
  window.addEventListener("online", function () { setTimeout(function () { for (var k in H.rowEls) if (H.rowEls.hasOwnProperty(k)) retryRow(+k); }, 2500); });
  function refreshRowsFor(t, c) {
    if (screen !== "home") return;
    for (var k in H.rowEls) if (H.rowEls.hasOwnProperty(k)) {
      var r = H.rowEls[k];
      if (r.s.cat != null && r.s.type === t && String(r.s.cat) === String(c) && r.state === "ok") {
        r.state = ""; r.el.firstChild.innerHTML = rowTitleHTML(r.s); updateTrack(+k);
      }
    }
  }
  function fillCard(el, it, s) {
    el._it = it; el._s = s;
    el._base = "card " + LAY[s.layout].cls;
    el.innerHTML = cardInner(it, s);
  }
  function refreshCardsFor(key) {
    for (var k in H.rowEls) if (H.rowEls.hasOwnProperty(k)) {
      var cards = H.rowEls[k].cards;
      for (var c in cards) if (cards.hasOwnProperty(c) && cards[c]._it.key === key) cards[c].innerHTML = cardInner(cards[c]._it, cards[c]._s);
    }
  }
  function progBar(f) { return '<div class="prog"><i style="width:' + Math.round(Math.min(1, f) * 100) + '%"></i></div>'; }
  function movieProg(it) {
    var p = getProg(it.url);
    if (p && p.d) { var f = p.t / p.d; if (f > 0.02 && f < 0.97) return f; }
    return 0;
  }
  function cardInner(it, s) {
    var h;
    if (it.type === "mood") {
      var mc = it.mood.c;
      return '<div class="mbg" style="background:' + mc[1] + ";background:-webkit-linear-gradient(135deg," + mc[0] + "," + mc[1] + ");background:linear-gradient(135deg," + mc[0] + "," + mc[1] + ')"></div>' +
        '<div class="mglow"></div><div class="mn">' + esc(it.name) + '</div><div class="mc2">' + (it.n ? fmtN(it.n) + " títulos" : it.sub2 ? esc(it.sub2) : "") + "</div>";
    }
    if (s.layout === "chan" || it.type === "live") {
      h = '<div class="num">' + esc(it.num || "") + "</div>" + (isFav(it) ? '<div class="fav">★</div>' : "");
      h += '<div class="lw"><span data-alt="' + esc(it.name) + '">' + (it.logo ? '<img decoding="async" src="' + esc(it.logo) + '">' : esc(it.name)) + "</span></div>";
      return h + '<div class="cname">' + esc(it.name) + "</div>";
    }
    if (s.layout === "top") {
      var rk = s.items.indexOf(it) + 1;
      h = '<div class="rk">' + rk + '</div><div class="pst"><div class="ph"><span>' + esc(it.name) + "</span></div>";
      if (it.logo) h += '<img decoding="async" class="cimg" src="' + esc(it.logo) + '">';
      if (NEWEP[it.key]) h += '<div class="tag">NOVO EP.</div>';
      return h + "</div>";
    }
    if (s.layout === "wide") {
      metaSync(it);
      var c = CONT[it.key] || {}, img = it.backdropSm || it.backdrop, isP = false;
      if (!img) { img = it.logo; isP = true; }
      h = '<div class="ph"><span>' + esc(it.name) + "</span></div>";
      if (img) h += '<img decoding="async" class="cimg' + (isP ? " pimg" : "") + '" src="' + esc(img) + '">';
      h += '<div class="wgrad"></div><div class="wtxt"><div class="wtitle">' + esc(it.name) + '</div><div class="wsub">' + esc(c.sub || it._sub || "") + "</div></div>";
      return h + (c.p ? progBar(c.p) : "");
    }
    h = '<div class="ph"><span>' + esc(it.name) + (it.year ? "<small>" + it.year + "</small>" : "") + "</span></div>";
    if (it.logo) h += '<img decoding="async" class="cimg" src="' + esc(it.logo) + '">';
    var tg = tagOf(it);
    if (tg) h += '<div class="tag t-' + tg[2] + '">' + tg[0] + "</div>";
    if (s.order && it._ord) h += '<div class="ord">' + it._ord + "</div>";   // número do filme na saga
    h += qBadges(it);
    var pf = it.type === "movie" ? movieProg(it) : (CONT[it.key] && CONT[it.key].p) || 0;
    if (pf) h += progBar(pf);
    return h;
  }

  // ---- navegação ----
  var movePending = false;
  function afterMove() {
    if (movePending) return;
    movePending = true;
    raf(function () { movePending = false; renderRows(); updateInfo(); });
  }
  function goTop() { H.row = 0; H.zone = hasHero() ? "hero" : "nav"; H.heroBtn = 0; H.navIdx = H.pageIdx; refreshHome(); }
  function homeKey(k) {
    if (k === KEY.RED) { syncStart(true); toast("Atualizando catálogo em segundo plano…"); return; }
    if (H.zone === "nav") return navKey(k);
    if (H.zone === "hero") return heroKey(k);
    if (H.zone === "search") return searchKey(k);
    return rowsKey(k);
  }
  function openNav() { H.zone = "nav"; H.navIdx = H.pageIdx; renderNav(); renderHeroBtns(); renderSearchFocus(); refreshHome(); }
  function navKey(k) {
    if (k === KEY.UP || k === KEY.DOWN) {
      var n = H.navIdx + (k === KEY.DOWN ? 1 : -1);
      if (n < 0 || n >= PAGES.length) return;
      H.navIdx = n; renderNav();                             // só move o foco; a página troca no OK/clique
    } else if (k === KEY.RIGHT || k === KEY.OK) {
      clearTimeout(H.navT);
      if (k === KEY.RIGHT) H.navIdx = H.pageIdx;             // ▶ volta ao conteúdo da página atual, sem trocar
      if (PAGES[H.navIdx].id === "profile") { if (k === KEY.OK) showProfiles("nav"); return; }
      if (H.navIdx !== H.pageIdx) setPage(H.navIdx);
      if (page().id === "search") { H.zone = "search"; S.zone = "kbd"; renderNav(); renderSearchFocus(); return; }
      if (hasHero()) { H.zone = "hero"; H.heroBtn = 0; }
      else if (secs().length) H.zone = "rows";
      else return;
      refreshHome();
    } else if (isBack(k)) {
      if (H.pageIdx !== homeIdx()) { H.navIdx = homeIdx(); setPage(H.navIdx); } else askExit();
    }
  }
  function heroKey(k) {
    var f = page().featured, n = H.heroBtns.length;
    if (k === KEY.LEFT) {
      if (H.heroBtn > 0) { H.heroBtn--; renderHeroBtns(); }
      else { openNav(); return; }                             // ◀ no 1º botão abre o menu lateral
    } else if (k === KEY.RIGHT) {
      if (H.heroBtn < n - 1) H.heroBtn++;
      else if (f.length > 1) { H.heroIdx = (H.heroIdx + 1) % f.length; renderHero(); }
      renderHeroBtns();
    } else if (k === KEY.UP || isBack(k)) {
      H.zone = "nav"; H.navIdx = H.pageIdx; refreshHome();
    } else if (k === KEY.DOWN) {
      if (secs().length) { H.zone = "rows"; H.row = 0; refreshHome(); }
    } else if (k === KEY.OK) {
      var b = H.heroBtns[H.heroBtn]; if (b) b.act();
    } else if (k === KEY.YELLOW) toggleFav(f[H.heroIdx]);
    heroTick();
  }
  function rowsKey(k) {
    var SE = secs(), s = SE[H.row];
    if (!s) return;
    var items = secItems(s) || [], col = H.cols[H.row] || 0;
    if (k === KEY.LEFT) { if (col > 0) { H.cols[H.row] = col - 1; afterMove(); } else openNav(); }
    else if (k === KEY.RIGHT) { if (col < items.length - 1) { H.cols[H.row] = col + 1; afterMove(); } }
    else if (k === KEY.UP) { if (H.row > 0) { H.row--; afterMove(); } else goTop(); }
    else if (k === KEY.DOWN) { if (H.row < SE.length - 1) { H.row++; afterMove(); } }
    else if (k === KEY.OK) { if (!items.length) retryRow(H.row); else openItem(items[col], s); }
    else if (k === KEY.YELLOW) toggleFav(items[col]);
    else if (isBack(k)) goTop();
  }
  function openMood(it) {
    var from = { p: H.pageIdx, r: H.row, c: H.cols[H.row] || 0 };
    var si = pageIndex("search"); if (si < 0) return;
    S.mood = { it: it, items: null, from: from };
    S.q = ""; S.ri = 0;
    H.navIdx = si; setPage(si);
    H.zone = "search"; S.zone = "res"; renderNav(); renderSearchFocus();
    var cats = it.cats.slice(0, 12), lists = [], left = cats.length, done = false;
    function finish() {
      if (done || !S.mood || S.mood.it !== it) return;
      done = true;
      var all = [], seen = {}, sorted = lists.filter(Boolean).map(function (l) { return l.slice().sort(byAdded); });
      for (var i = 0; all.length < 60; i++) {
        var any = false;
        for (var j = 0; j < sorted.length && all.length < 60; j++) { var x = sorted[j][i]; if (x) { any = true; if (!seen[x.key]) { seen[x.key] = 1; all.push(x); } } }
        if (!any) break;
      }
      S.mood.items = all;
      if (page().id === "search" && !S.q) doSearch();
    }
    cats.forEach(function (c, i) {
      loadCat(c[0], c[1]).then(function (l) { lists[i] = l; if (--left === 0) finish(); }, function () { if (--left === 0) finish(); });
    });
    setTimeout(finish, 6000);                                  // não espera para sempre por uma categoria ainda baixando
  }
  function closeMood() {
    var f = S.mood && S.mood.from; S.mood = null;
    if (!f) return false;
    H.navIdx = f.p; setPage(f.p);
    if (secs().length > f.r) { H.zone = "rows"; H.row = f.r; H.cols[f.r] = f.c; refreshHome(); }
    return true;
  }
  function openItem(it, s) {
    if (!it) return;
    if (it.retro) return openRetro(it.retro);
    if (it.type === "mood") return openMood(it);
    if (it.type === "live") return playLive(it, screen, s ? secItems(s) : null);
    if (s && s.cont && it.type === "movie") { var c = CONT[it.key]; return playVod(it, it.url, it.name, c ? c.t : 0, null, screen); }
    if (screen === "home" && page() && page().id === "search") noteInterest(it, "search");
    openDetail(it, true);
  }
  function playPrimary(it, from) {
    if (it.type === "live") return playLive(it, from);
    if (it.type === "movie") { var p = getProg(it.url), f = p && p.d ? p.t / p.d : 0; return playVod(it, it.url, it.name, f > 0.02 && f < 0.92 ? p.t : 0, null, from); }
    toast("Carregando episódios…");
    loadEpisodes(it).then(function () {
      var n = nextEpisode(it);
      if (n) playEpisode(it, n.ep, n.resume ? n.t : 0, from); else toast("Nenhum episódio encontrado");
    }, function () { toast("Não foi possível carregar os episódios"); });
  }

  // ---- reconstrução preservando o foco ----
  function rebuildPages(keep) {
    var pid = page() ? page().id : "home", navPid = PAGES[H.navIdx] ? PAGES[H.navIdx].id : pid;
    var it = keep && H.zone === "rows" ? focusedItem() : null;
    var title = it && secs()[H.row] ? secs()[H.row].title : null;
    var heroKey0 = hasHero() ? page().featured[H.heroIdx].key : null;
    buildPages();
    var idx = pageIndex(pid);
    H.pageIdx = idx < 0 ? homeIdx() : idx;
    H.navIdx = Math.max(0, pageIndex(navPid));
    var SE = secs();
    H.row = 0; H.cols = [];
    if (it) {
      var found = false;
      for (var pass = 0; pass < 2 && !found; pass++) {
        for (var r = 0; r < SE.length && !found; r++) {
          if (pass === 0 && SE[r].title !== title) continue;
          var items = secItems(SE[r]) || [];
          for (var c = 0; c < items.length; c++) if (items[c].key === it.key) { H.row = r; H.cols[r] = c; found = true; break; }
        }
      }
    }
    if (hasHero()) {
      H.heroIdx = 0;
      page().featured.forEach(function (f, i) { if (f.key === heroKey0) H.heroIdx = i; });
    } else if (H.zone === "hero") H.zone = "nav";
    if (H.zone === "rows" && !SE.length) H.zone = hasHero() ? "hero" : "nav";
    if (screen === "home") {
      var rowsEl = $("rows");
      rowsEl.className = "noanim";
      fullRender();
      raf(function () { raf(function () { rowsEl.className = ""; }); });
    }
  }
  function showHome() {
    show("home");
    if (pagesDirty) rebuildPages(true); else fullRender();
    $("clock").textContent = hhmm(new Date());
  }

  /* ---------------------------------------------------------
     BUSCA — índice montado aos poucos, sem travar
     --------------------------------------------------------- */
  var KB = "abcdefghijklmnopqrstuvwxyz0123456789".split("");
  var S = { q: "", r: 0, c: 0, zone: "kbd", ri: 0, results: [], built: false, t: null };
  var SIDX = null, SIDX_BUILD = null, SIDX_LAST = 0, SIDX_GEN = 0;
  // espera o usuário "dar uma pausa" para fazer trabalho pesado (a navegação nunca engasga)
  function idleWait(fn) {
    var searching = screen === "home" && H.zone === "search";
    if (screen === "player" || (!searching && Date.now() - lastKey < 900)) { setTimeout(function () { idleWait(fn); }, 300); return; }
    fn();
  }
  // percorre uma lista em fatias de ~10 ms
  function sliced(n, step, done) {
    var j = 0;
    (function run() {
      var t0 = Date.now();
      while (j < n && Date.now() - t0 < 10) { var end = Math.min(n, j + 150); for (; j < end; j++) step(j); }
      if (j < n) setTimeout(function () { idleWait(run); }, 0); else done();
    })();
  }
  var SIDX_PCT = 0;
  function buildIndex(onDone) {
    if (SIDX) { SIDX_LAST = Date.now(); return onDone(); }
    if (SIDX_BUILD) { SIDX_BUILD.push(onDone); return; }
    SIDX_BUILD = [onDone];
    var list = [], jobs = [], i = 0, partial = false, gen0 = SIDX_GEN;
    ["movie", "series", "live"].forEach(function (t) { (CAT.cats[t] || []).forEach(function (c) { if (c.n !== 0 && catOk(t, c.id)) jobs.push([t, c.id]); }); });
    function add(t, c, arr, keys, cb) {
      sliced(arr.length, function (j) {
        var o = arr[j], kk = keys && keys[j];
        list.push({ n: kk ? kk[0] : norm(o.n), k: kk ? kk[1] : null, t: t, c: c, o: o });
      }, function () { setTimeout(function () { idleWait(next); }, 0); });
    }
    function next() {
      SIDX_PCT = jobs.length ? i / jobs.length : 1;
      if (i >= jobs.length) {
        SIDX = list; SIDX_LAST = Date.now();
        var cbs = SIDX_BUILD; SIDX_BUILD = null;
        cbs.forEach(function (f) { f(); });
        // faltou alguma categoria ou o catálogo mudou durante a montagem: usa agora, mas monta de novo na próxima busca
        if (partial || gen0 !== SIDX_GEN) { SIDX = null; SMAP = null; }
        return;
      }
      var t = jobs[i][0], c = jobs[i][1]; i++;
      if (screen === "home" && H.zone === "search" && jobs.length > 20 && i % 10 === 0) $("searchTitle").innerHTML = "Preparando busca… " + Math.round(i / jobs.length * 100) + "%";
      var m = MEM[ck(t, c)];
      if (m) { add(t, c, m.items.map(function (x) { return x._o; }), null); return; }
      var ce = catEntry(t, c);
      (function tryGet(tries) {
       dbGet("cat", ck(t, c)).then(function (rec) {
        if (!rec || !rec.j) {
          if (ce && ce.n > 0) {                             // a categoria tem itens: a leitura do banco falhou
            if (tries < 2) { setTimeout(function () { tryGet(tries + 1); }, 300); return; }
            partial = true;
          }
          setTimeout(next, 0); return;
        }
        var arr, keys = null;
        try { arr = JSON.parse(rec.j); } catch (e) { arr = []; }
        if (rec.x) { try { keys = JSON.parse(rec.x); } catch (e) { keys = null; } }
        add(t, c, arr, keys && keys.length === arr.length ? keys : null);
       });
      })(0);
    }
    idleWait(next);
  }
  setInterval(function () {                                 // libera ~10–20 MB quando a busca/índice não é usada
    if (SIDX && !SIDX_BUILD && !SMAP_BUILD && Date.now() - SIDX_LAST > 240000 && !(screen === "home" && H.zone === "search")) { SIDX = null; SMAP = null; }
  }, 60000);
  /* ---------------------------------------------------------
     RECOMENDAÇÕES
     - "Porque você assistiu X": títulos que o TMDB recomenda/considera
       parecidos com X e que EXISTEM no seu catálogo (casados por nome/ano).
     - Completa com a mesma categoria (melhor nota / mais novos).
     - "Recomendados para você": junta os 3 últimos títulos assistidos.
     Tudo calculado em segundo plano e salvo no cache.
     --------------------------------------------------------- */
  var SMAP = null, SMAP_BUILD = null, RECS = { ts: 0, basis: "", forYou: [], because: [] }, recsT = null, recsRunning = false;
  function normKey(s) { return norm(cleanQuery(s || "")).replace(/[^a-z0-9]+/g, " ").replace(/^\s+|\s+$/g, ""); }
  function withTimeout(p, ms) {
    return new Promise(function (res, rej) { var t = setTimeout(function () { rej(new Error("timeout")); }, ms); p.then(function (v) { clearTimeout(t); res(v); }, function (e) { clearTimeout(t); rej(e); }); });
  }
  function buildMap(cb) {
    if (SMAP) { SIDX_LAST = Date.now(); return cb(); }
    if (SMAP_BUILD) { SMAP_BUILD.push(cb); return; }
    SMAP_BUILD = [cb];
    buildIndex(function () {
      var map = {}, list = SIDX || [];
      sliced(list.length, function (i) {
        var e = list[i]; if (e.t === "live") return;
        var k = e.k || (e.k = normKey(e.o.n)); if (k) (map[k] || (map[k] = [])).push(e);
      }, function () {
        SMAP = map; SIDX_LAST = Date.now();
        var cbs = SMAP_BUILD; SMAP_BUILD = null;
        cbs.forEach(function (f) { f(); });
      });
    });
  }
  function tmIdOf(it) {
    if (!hasTmdb() || !it || it.type === "live") return Promise.resolve(null);
    var k = tmKey(it);
    if (TMMEM.hasOwnProperty(k)) return Promise.resolve(TMMEM[k] ? TMMEM[k][0] : null);
    return dbGet("tm", k).then(function (m) {
      if (m !== undefined) { rememberMeta(k, m); return m ? m[0] : null; }
      return tmLookup(it).then(function () { var x = TMMEM[k]; return x ? x[0] : null; });
    });
  }
  function tmRecs(tv, id) {
    var k = "rec2:" + (tv ? "tv:" : "mv:") + id;
    return dbGet("tm", k).then(function (c) {
      if (c && Date.now() - c.ts < 7 * 86400000) return c.l;
      var base = (tv ? "/tv/" : "/movie/") + id;
      function conv(r) {
        return ((r && r.results) || []).map(function (x) {
          return [normKey(x.title || x.name), normKey(x.original_title || x.original_name), parseInt(String(x.release_date || x.first_air_date || "").substring(0, 4), 10) || 0, x.genre_ids || []];
        });
      }
      return tmGet(base + "/recommendations", {}).then(conv, function () { return null; }).then(function (l) {
        if (l && l.length >= 10) return l;
        return tmGet(base + "/similar", {}).then(function (r) { return (l || []).concat(conv(r)); }, function () { return l; });
      }).then(function (l) { if (l) dbPut("tm", k, { ts: Date.now(), l: l }); return l || []; });
    });
  }
  // gêneros combinam? animação só com animação (e infantil só com infantil), e pelo menos um gênero em comum
  var G_STRICT = [16, 10762];
  function genreOk(src, cand) {
    if (!src || !src.length) return true;
    if (!cand || !cand.length) return false;
    for (var i = 0; i < G_STRICT.length; i++) if ((src.indexOf(G_STRICT[i]) >= 0) !== (cand.indexOf(G_STRICT[i]) >= 0)) return false;
    var a = src.filter(function (g) { return G_STRICT.indexOf(g) < 0; });
    if (!a.length) return true;
    for (var j = 0; j < a.length; j++) if (cand.indexOf(a[j]) >= 0) return true;
    return false;
  }
  function matchRecs(type, list, ex, gids) {
    var out = [], seen = {};
    list.forEach(function (r) {
      if (gids && !genreOk(gids, r[3])) return;
      var c = (SMAP[r[0]] || []).concat(r[1] && r[1] !== r[0] ? (SMAP[r[1]] || []) : []);
      for (var i = 0; i < c.length; i++) {
        var e = c[i];
        if (e.t !== type || !catOk(e.t, e.c)) continue;
        if (r[2] && e.o.y && Math.abs(r[2] - e.o.y) > 1) continue;
        var it = mk(e.t, e.c, e.o);
        if (!seen[it.key] && !ex[it.key]) { seen[it.key] = 1; out.push(it); }
        break;
      }
    });
    return out;
  }
  function watchedSet() {
    var w = {}; RECENT.forEach(function (e) { w[e.k] = 1; });
    for (var k in RATE) if (RATE.hasOwnProperty(k) && RATE[k].v < 0) w[k] = 1;      // "não gostei" nunca é sugerido
    return w;
  }
  function likedSeeds() {
    return Object.keys(RATE).filter(function (k) { return RATE[k].v > 0; })
      .sort(function (a, b) { return RATE[b].ts - RATE[a].ts; }).slice(0, 3);
  }
  function catFill(it, ex, n) {
    if (it.cat == null) return Promise.resolve([]);
    var g = it.genres || [];
    return withTimeout(loadCat(it.type, it.cat), 8000).then(function (items) {
      return items.filter(function (x) { return !ex[x.key] && x.key !== it.key && (!g.length || genreOk(g, x.genres)); })
        .sort(function (a, b) { return (b.rating || 0) - (a.rating || 0) || (b.added || 0) - (a.added || 0); })
        .slice(0, n);
    });
  }
  function recsFor(it, n, all) {
    n = n || 12;
    var ex = all ? {} : watchedSet(); ex[it.key] = 1;
    var tv = it.type === "series";
    return tmIdOf(it).then(function (id) { return id ? tmRecs(tv, id) : []; }, function () { return []; })
      .then(function (list) {
        if (!list.length) return [];
        return new Promise(function (res) { buildMap(function () { res(matchRecs(it.type, list, ex, it.genres && it.genres.length ? it.genres : null)); }); });
      })
      .then(function (hits) {
        if (hits.length >= n) return hits.slice(0, n);
        return catFill(it, ex, n * 2).then(function (more) {
          var seen = {}; hits.forEach(function (h) { seen[h.key] = 1; });
          return hits.concat(more.filter(function (m) { return !seen[m.key]; })).slice(0, n);
        }, function () { return hits; });
      });
  }
  function seedOk(e) {
    if (!e.s || e.s.t === "live") return false;
    var p = getProg(e.u);
    return !!(p && p.d && p.t / p.d > 0.25);
  }
  function recBasis() {
    var k = [], seen = {};
    RECENT.forEach(function (e) { if (k.length < 3 && !seen[e.k] && seedOk(e)) { seen[e.k] = 1; k.push(e.k); } });
    return k.join("|") + "#" + likedSeeds().join("|") + "#" + Object.keys(RATE).length;
  }
  // interesses do momento: curtiu, viu o trailer ou pesquisou → fileira de parecidos logo na volta ao Início
  var INT = pstore("interest") || [];
  var INT_WHY = { like: "Porque você curtiu ", trailer: "Porque você viu o trailer de ", search: "Porque você pesquisou " };
  var INT_TTL = 3 * 86400000;
  function noteInterest(it, why) {
    if (!it || !it.key || it.type === "live" || it.type === "mood" || it.retro || !hasTmdb()) return;
    var now = Date.now();
    INT = INT.filter(function (e) { return e.k !== it.key && now - e.ts < INT_TTL; });
    var e = { k: it.key, n: it.name, s: snap(it), why: why, ts: now, items: [] };
    INT.unshift(e); INT = INT.slice(0, 3);
    pstore("interest", INT);
    recsFor(it, 12).then(function (l) {
      if (INT.indexOf(e) < 0) return;
      e.items = l.map(snap); pstore("interest", INT);
      if (l.length >= 4) { pagesDirty = true; scheduleRebuild(); }
    }, function () {});
  }
  function dropInterest(key) {
    var n = INT.length; INT = INT.filter(function (e) { return e.k !== key; });
    if (INT.length !== n) { pstore("interest", INT); pagesDirty = true; scheduleRebuild(); }
  }
  function interestRows() {
    var now = Date.now(), out = [];
    INT.forEach(function (e) {
      if (out.length >= 2 || now - e.ts > INT_TTL || (RATE[e.k] && RATE[e.k].v < 0)) return;
      var l = (e.items || []).map(unsnap).filter(function (x) { return x && catOk(x.type, x.cat); });
      if (l.length >= 4) out.push({ k: e.k, t: (INT_WHY[e.why] || "Porque você gostou de ") + e.n, items: l });
    });
    return out;
  }
  function scheduleRecs(delay) {
    clearTimeout(recsT);
    recsT = setTimeout(function () {
      if (screen === "player" || Date.now() - lastKey < 3000) { scheduleRecs(5000); return; }
      computeRecs(false);
    }, delay);
  }
  function computeRecs(force) {
    if (recsRunning || !CAT) return;
    var basis = recBasis();
    if (!force && basis === RECS.basis && Date.now() - RECS.ts < 86400000) return;
    var seeds = [], seen = {};
    likedSeeds().forEach(function (k) { if (seeds.length < 2 && !seen[k]) { seen[k] = 1; var it = unsnap(RATE[k].s); if (it) { it._liked = true; seeds.push(it); } } });
    RECENT.forEach(function (e) { if (seeds.length < 4 && !seen[e.k] && seedOk(e)) { seen[e.k] = 1; var it = unsnap(e.s); if (it) seeds.push(it); } });
    if (!seeds.length) {
      if (RECS.forYou.length || RECS.because.length) { pagesDirty = true; scheduleRebuild(); }
      RECS = { ts: Date.now(), basis: basis, forYou: [], because: [] }; dbPut("kv", recsKey(), RECS); return;
    }
    recsRunning = true;
    var results = [], i = 0;
    (function next() {
      if (i >= seeds.length) return done();
      if (screen === "player") { setTimeout(next, 5000); return; }
      var sd = seeds[i++];
      recsFor(sd, 16).then(function (l) { results.push({ seed: sd, items: l }); setTimeout(next, 300); }, function () { setTimeout(next, 300); });
    })();
    function done() {
      recsRunning = false;
      var score = {}, byKey = {};
      results.forEach(function (r, si) {
        r.items.forEach(function (it, rank) { score[it.key] = (score[it.key] || 0) + (1 / (rank + 2)) * (r.seed._liked ? 1.8 : si === 0 ? 1.4 : 1); byKey[it.key] = it; });
      });
      var forYou = Object.keys(score).sort(function (a, b) { return score[b] - score[a]; }).slice(0, 30).map(function (k) { return snap(byKey[k]); });
      var because = results.filter(function (r) { return r.items.length >= 4; }).slice(0, 2)
        .map(function (r) { return { t: r.seed.name, k: r.seed.key, liked: !!r.seed._liked, items: r.items.map(snap) }; });
      RECS = { ts: Date.now(), basis: basis, forYou: forYou, because: because };
      dbPut("kv", recsKey(), RECS);
      pagesDirty = true; scheduleRebuild();
    }
  }

  function renderSearch(full) {
    if (!S.built) {
      var h = "";
      KB.forEach(function (ch, i) { h += '<div class="key" data-sk="' + i + '" id="k' + i + '">' + ch + "</div>"; });
      h += '<div class="key w2" data-sk="36" id="k_sp">ESPAÇO</div><div class="key w2" data-sk="37" id="k_del">APAGAR</div><div class="key w2" data-sk="38" id="k_clr">LIMPAR</div>';
      $("kbd").innerHTML = h; S.built = true;
    }
    $("searchText").textContent = S.q;
    if (full) doSearch();
    renderSearchFocus();
  }
  function keyId() { if (S.r < 6) return "k" + (S.r * 6 + S.c); return ["k_sp", "k_del", "k_clr"][S.c >> 1]; }
  function renderSearchFocus() {
    var prev = document.querySelectorAll("#kbd .focus");
    for (var i = 0; i < prev.length; i++) prev[i].className = prev[i].className.replace(" focus", "");
    if (H.zone === "search" && S.zone === "kbd") { var el = $(keyId()); if (el) el.className += " focus"; }
    var cards = $("searchGrid").children;
    for (var j = 0; j < cards.length; j++) {
      var want = cards[j]._base + (H.zone === "search" && S.zone === "res" && j === S.ri ? " focus" : "");
      if (cards[j].className !== want) cards[j].className = want;
    }
    tx($("searchGrid"), 0, S.zone === "res" ? -Math.max(0, Math.floor(S.ri / 5) - 1) * 324 : 0);
  }
  function typeChar(ch) { if (S.q.length < 40) { S.q += ch; queueSearch(); } }
  function queueSearch() { $("searchText").textContent = S.q; clearTimeout(S.t); S.t = setTimeout(doSearch, 350); }
  function pressKey() {
    if (S.r < 6) return typeChar(KB[S.r * 6 + S.c]);
    var a = S.c >> 1;
    if (a === 0) typeChar(" ");
    else if (a === 1) { S.q = S.q.slice(0, -1); queueSearch(); }
    else { S.q = ""; queueSearch(); }
  }
  function doSearch() {
    var q = norm(S.q).replace(/^\s+|\s+$/g, "");
    if (!q && S.mood) {
      var mi = S.mood.it;
      if (!S.mood.items) { showResults([], esc(mi.name) + ' <em class="stSub">carregando…</em>'); return; }
      showResults(S.mood.items, esc(mi.name) + ' <em class="stSub">' + esc(mi.mood.d) + "</em>");
      return;
    }
    if (!q) {
      var sug = (PAGES[homeIdx()] && PAGES[homeIdx()].featured || []).concat(recentOf("movie", 15), recentOf("series", 10)), seen = {};
      showResults(sug.filter(function (i) { if (seen[i.key]) return false; seen[i.key] = 1; return true; }).slice(0, 30), "Sugestões para você");
      return;
    }
    var want = S.q;
    buildIndex(function () {
      if (S.q !== want) return;
      var toks = q.split(/\s+/), hits = [];
      for (var i = 0; i < SIDX.length; i++) {
        var e = SIDX[i], ok = true;
        for (var t = 0; t < toks.length; t++) if (e.n.indexOf(toks[t]) < 0) { ok = false; break; }
        if (ok) { hits.push({ e: e, s: e.n.indexOf(q) === 0 ? 0 : e.n.indexOf(" " + q) >= 0 ? 1 : 2 }); if (hits.length > 600) break; }
      }
      hits.sort(function (a, b) { return a.s - b.s; });
      var res = hits.slice(0, 80).map(function (h) { return mk(h.e.t, h.e.c, h.e.o); }).filter(function (x) { return !BADN || !isBad(x); }).slice(0, 60);
      var seenK = {}; res.forEach(function (x) { seenK[x.key] = 1; });
      res = personalHits(toks).filter(function (x) { if (seenK[x.key]) return false; seenK[x.key] = 1; return true; }).concat(res).slice(0, 60);
      showResults(res, res.length ? "Resultados para “" + esc(S.q) + "”" : (hasTmdb() && q.length >= 3 ? "Procurando “" + esc(S.q) + "”…" : "Nada encontrado para “" + esc(S.q) + "”"));
      // nome de ator/diretor → filmes e séries dele que existem na sua lista
      personSearch(q).then(function (p) {
        if (S.q !== want || !p || !p.items.length) {
          if (S.q === want && !res.length) showResults([], "Nada encontrado para “" + esc(S.q) + "”");
          return;
        }
        var seen = {}, merged = [];
        function add(x) { if (!seen[x.key]) { seen[x.key] = 1; merged.push(x); } }
        if (S.zone === "res") { res.forEach(add); p.items.forEach(add); } else { p.items.forEach(add); res.forEach(add); }
        showResults(merged.slice(0, 60), (p.dir ? "Dirigidos por " : "Com ") + esc(p.name) + ' <em class="stSub">' + p.items.length + (p.items.length === 1 ? " título" : " títulos") + " na sua lista</em>");
      }, function () { if (S.q === want && !res.length) showResults([], "Nada encontrado para “" + esc(S.q) + "”"); });
    });
  }
  // busca por pessoa (TMDB): acha o ator/diretor e cruza os trabalhos dele com o catálogo
  var PCACHE = {};
  function personSearch(q) {
    if (!hasTmdb() || q.length < 3) return Promise.resolve(null);
    var key = normKey(q);
    var toks = key.split(" ");
    var p = PCACHE[key] || (PCACHE[key] = dbGet("tm", "pers:" + key).then(function (c) {
      if (c && Date.now() - c.ts < 7 * 86400000) return c.v;
      return tmGet("/search/person", { query: q, include_adult: "false" }).then(function (r) {
        var list = ((r && r.results) || []).filter(function (x) {
          var w = normKey(x.name).split(" ");
          // cada palavra digitada = palavra do nome (a última pode estar pela metade); 1 palavra só vale se for um nome inteiro com 5+ letras
          for (var i = 0; i < toks.length; i++) {
            var ok = false, last = i === toks.length - 1;
            for (var j = 0; j < w.length; j++) if (w[j] === toks[i] || (last && toks.length > 1 && w[j].indexOf(toks[i]) === 0)) ok = true;
            if (!ok) return false;
          }
          if (toks.length === 1 && w.length > 1 && toks[0].length < 5) return false;
          return (x.known_for_department === "Acting" || x.known_for_department === "Directing") && (x.popularity || 0) >= 1;
        });
        var pr = list[0];
        if (!pr) return null;
        return tmGet("/person/" + pr.id + "/combined_credits", {}).then(function (cr) {
          var dir = pr.known_for_department === "Directing", out = [];
          function push(x, role) {
            var g = x.genre_ids || [];
            if (g.indexOf(10767) >= 0 || g.indexOf(10763) >= 0) return;          // talk show / jornal
            if (role === "cast" && /^(self|himself|herself|narrator)\b|\(voice\)|\bself\b/i.test(x.character || "") && x.media_type === "tv") return;
            out.push([normKey(x.title || x.name), normKey(x.original_title || x.original_name), parseInt(String(x.release_date || x.first_air_date || "").substring(0, 4), 10) || 0, x.media_type === "tv" ? "series" : "movie", x.popularity || 0]);
          }
          ((cr && cr.crew) || []).forEach(function (x) { if (x.job === "Director") push(x, "crew"); });
          ((cr && cr.cast) || []).forEach(function (x) { push(x, "cast"); });
          out.sort(function (a, b) { return b[4] - a[4]; });
          return { name: pr.name, dir: dir, l: out.slice(0, 300) };
        });
      }).then(function (v) { dbPut("tm", "pers:" + key, { ts: Date.now(), v: v }); return v; });
    }));
    p.then(null, function () { delete PCACHE[key]; });
    return p.then(function (v) {
      if (!v || !v.l.length) return null;
      return new Promise(function (res) {
        buildMap(function () {
          var items = [], seen = {};
          v.l.forEach(function (r) {
            var c = (SMAP[r[0]] || []).concat(r[1] && r[1] !== r[0] ? (SMAP[r[1]] || []) : []);
            for (var i = 0; i < c.length; i++) {
              var e = c[i];
              if (e.t !== r[3] || !catOk(e.t, e.c)) continue;
              if (r[3] === "movie" && r[2] && e.o.y && Math.abs(r[2] - e.o.y) > 1) continue;
              var it = mk(e.t, e.c, e.o);
              if (BADN && isBad(it)) continue;
              if (!seen[it.key]) { seen[it.key] = 1; items.push(it); }
              break;
            }
          });
          res({ name: v.name, dir: v.dir, items: items });
        });
      });
    });
  }
  // procura também no que você já assistiu / Minha Lista (não depende do índice do catálogo)
  function personalHits(toks) {
    var out = [], seen = {};
    function test(sn) {
      var it = sn && sn.o ? unsnap(sn) : null;
      if (!it || seen[it.key] || !catOk(it.type, it.cat)) return;
      var n = norm(it.name);
      for (var t = 0; t < toks.length; t++) if (n.indexOf(toks[t]) < 0) return;
      seen[it.key] = 1; out.push(it);
    }
    RECENT.forEach(function (e) { test(e.s); });
    for (var fk in FAV) if (FAV.hasOwnProperty(fk)) test(FAV[fk].s);
    RECENT_LIVE.forEach(test);
    return out;
  }
  function showResults(res, title) {
    S.results = res;
    if (S.ri >= res.length) S.ri = Math.max(0, res.length - 1);
    if (!res.length && S.zone === "res") S.zone = "kbd";
    $("searchTitle").innerHTML = title;
    var grid = $("searchGrid");
    grid.innerHTML = "";
    res.forEach(function (it, i) {
      var el = document.createElement("div");
      el.style.left = (i % 5) * 220 + "px"; el.style.top = Math.floor(i / 5) * 324 + "px";
      el._base = "card grid" + (it.type === "live" ? " gl" : "");
      el.setAttribute("data-sr", i);
      el._it = it;
      if (it.type === "live") el.innerHTML = '<div class="tag">AO VIVO</div><div class="lw"><span data-alt="">' + (it.logo ? '<img src="' + esc(it.logo) + '">' : "") + '</span></div><div class="cname">' + esc(it.name) + "</div>";
      else el.innerHTML = cardInner(it, { layout: "poster" });
      grid.appendChild(el);
    });
    renderSearchFocus();
  }
  function searchKey(k) {
    if (k >= 48 && k <= 57) return typeChar(String.fromCharCode(k));
    if (k >= 65 && k <= 90) return typeChar(String.fromCharCode(k + 32));
    if (S.zone === "kbd") {
      if (k === KEY.UP) { if (S.r > 0) S.r--; else { H.zone = "nav"; H.navIdx = H.pageIdx; renderNav(); } }
      else if (k === KEY.DOWN) { if (S.r < 6) { S.r++; if (S.r === 6) S.c = (S.c >> 1) * 2; } }
      else if (k === KEY.LEFT) { if (S.r === 6 ? S.c < 2 : S.c === 0) { H.zone = "nav"; H.navIdx = H.pageIdx; renderNav(); } else if (S.r === 6) S.c -= 2; else S.c--; }
      else if (k === KEY.RIGHT) {
        var atEnd = S.r === 6 ? S.c >= 4 : S.c >= 5;
        if (atEnd) { if (S.results.length) { S.zone = "res"; S.ri = 0; } }
        else S.c += S.r === 6 ? 2 : 1;
      }
      else if (k === KEY.OK) pressKey();
      else if (isBack(k)) { if (S.q) { S.q = S.q.slice(0, -1); queueSearch(); } else if (S.mood) { closeMood(); return; } else { H.zone = "nav"; H.navIdx = H.pageIdx; renderNav(); } }
    } else {
      var n = S.results.length, col = S.ri % 5;
      if (k === KEY.LEFT) { if (col === 0) S.zone = "kbd"; else S.ri--; }
      else if (k === KEY.RIGHT) { if (col < 4 && S.ri < n - 1) S.ri++; }
      else if (k === KEY.UP) { if (S.ri >= 5) S.ri -= 5; else { H.zone = "nav"; H.navIdx = H.pageIdx; renderNav(); } }
      else if (k === KEY.DOWN) { if (S.ri + 5 < n) S.ri += 5; else if (Math.floor(S.ri / 5) < Math.floor((n - 1) / 5)) S.ri = n - 1; }
      else if (k === KEY.OK) openItem(S.results[S.ri]);
      else if (k === KEY.YELLOW) toggleFav(S.results[S.ri]);
      else if (isBack(k)) { if (S.mood && !S.q) { closeMood(); return; } S.zone = "kbd"; }
    }
    renderSearchFocus();
  }

  /* ---------------------------------------------------------
     Episódios (sob demanda): os salvos aparecem na hora e são conferidos por trás.
     Resposta vazia ou quebrada nunca toma o lugar de uma lista boa.
     --------------------------------------------------------- */
  var EPTS = {}, EPBUSY = {};
  function epSig(l) { return l.map(function (e) { return e.url + "|" + e.season + "|" + e.episode; }).join(); }
  // o provedor às vezes recadastra a série com outro código: acha pelo nome, na mesma categoria
  function renewed(s) {
    if (s.cat == null || s.cat === "") return Promise.resolve(null);
    function nk(n) { return normKey(n).replace(/ (19|20)\d\d$/, ""); }
    return xtApi({ action: "get_series", category_id: s.cat }, 2).then(function (r) {
      var l = toList(r) || [], a = nk(s.oname || s.name), q = (s._o && s._o.q) || "", hit = null, i;
      for (i = 0; i < l.length; i++) {
        if (String(l[i].series_id) === String(s.seriesId)) return null;            // continua lá com o mesmo código
        if (nk(l[i].name) === a && (!hit || qualOf(l[i].name) === q)) hit = l[i];
      }
      return hit ? hit.series_id : null;
    }, function () { return null; });
  }
  function epsFetch(s) {
    if (EPBUSY[s.key]) return EPBUSY[s.key];
    function pega(id) {
      return xtApi({ action: "get_series_info", series_id: id }, 3).then(function (r) { if (!r || typeof r !== "object" || r.user_info) throw new Error("Resposta inválida do servidor"); return r; });
    }
    function tem(r) { var e = r.episodes; for (var a in e) if (e.hasOwnProperty(a) && (toList(e[a]) || []).length) return true; return false; }
    var p = pega(s.seriesId).then(function (r) {
      return tem(r) ? r : pausa(900).then(function () { return pega(s.seriesId); });               // servidor cheio às vezes responde "sem episódios"
    }).then(function (r) {
      return tem(r) ? r : renewed(s).then(function (id) { return id == null ? r : pega(id); });
    }).then(function (r) {
      var out = [], eps = r.episodes || {};
      for (var sn in eps) if (eps.hasOwnProperty(sn)) {
        (toList(eps[sn]) || []).forEach(function (e) {
          var inf = e.info || {};
          out.push({ season: parseInt(e.season, 10) || parseInt(sn, 10) || 1, episode: parseInt(e.episode_num, 10) || 0, title: e.title || "",
            url: xtUrl("series", e.id, e.container_extension || "mp4"), img: inf.movie_image || "", dur: parseInt(inf.duration_secs, 10) || 0 });
        });
      }
      out.sort(function (a, b) { return a.season - b.season || a.episode - b.episode; });
      out.forEach(function (ep, i) { if (!ep.episode) ep.episode = i + 1; });
      var plot = r.info ? r.info.plot || "" : "", bd = r.info ? (r.info.backdrop_path || [])[0] || "" : "";
      out.plot = plot; out.bd = bd;
      if (out.length) { EPCACHE[s.key] = out; EPTS[s.key] = Date.now(); dbPut("cat", "eps:" + s.seriesId, { ts: Date.now(), eps: out, plot: plot, bd: bd }); }
      return out;
    });
    function fim() { delete EPBUSY[s.key]; }
    EPBUSY[s.key] = p; p.then(fim, fim);
    return p;
  }
  // onNew(): o servidor tinha uma lista diferente da salva · fresh: só serve lista conferida há menos de 6 h
  function loadEpisodes(s, onNew, fresh) {
    if (s._o && s._o.eps) return Promise.resolve(s.episodes);                       // lista M3U já traz os episódios
    if (s.seriesId == null) return Promise.resolve(s.episodes || []);
    var c = EPCACHE[s.key], now = Date.now();
    function usa(eps) {
      if (!s.overview && eps.plot) s.overview = eps.plot;
      if (!s.backdrop && eps.bd) { s.backdrop = s.backdropSm = eps.bd; }
      s.episodes = eps; return eps;
    }
    if (c && c.length && now - (EPTS[s.key] || 0) < 3600000) return Promise.resolve(usa(c));
    return (c && c.length ? Promise.resolve({ eps: c, ts: EPTS[s.key] || 0 }) : dbGet("cat", "eps:" + s.seriesId)).then(function (rec) {
      var has = !!(rec && rec.eps && rec.eps.length), age = has ? now - rec.ts : 0;
      if (!has || (fresh && age > 6 * 3600000)) return epsFetch(s).then(usa, function (e) { if (has) return usa(rec.eps); throw e; });
      if (rec.plot && !rec.eps.plot) { rec.eps.plot = rec.plot; rec.eps.bd = rec.bd; }
      EPCACHE[s.key] = rec.eps; EPTS[s.key] = rec.ts;
      if (age > 3600000) epsFetch(s).then(function (n) { if (n.length && epSig(n) !== epSig(rec.eps)) { usa(n); if (onNew) onNew(n); } }, function () {});
      return usa(rec.eps);
    });
  }
  function epTitle(s, ep) {
    var t = String(ep.title || "").replace(/^.*?S\d{1,2}\s?E\d{1,3}\s*[\-–:]?\s*/i, "").trim();
    if (!t || norm(t) === norm(s.name)) return "Episódio " + ep.episode;
    return t;
  }
  function nextEpisode(s) {
    var eps = s.episodes || [];
    if (!eps.length) return null;
    var best = null, bestTs = 0, bi = 0;
    eps.forEach(function (ep, i) { var p = getProg(ep.url); if (p && p.ts > bestTs) { bestTs = p.ts; best = p; bi = i; } });
    // vale o que está em "Continuar assistindo", mesmo se o provedor tiver trocado o endereço dos episódios
    var e = recEntry(s.key), ri = e && e.s && (e.ts || 0) > bestTs + 5000 ? epIndex(eps, recEp(e)) : -1;
    if (ri >= 0) { best = getProg(e.u) || { t: 0, d: 0 }; bi = ri; }
    if (!best) return { ep: eps[0], resume: false, t: 0 };
    if (best.d && best.t / best.d > 0.92) return { ep: eps[Math.min(bi + 1, eps.length - 1)], resume: false, t: 0 };
    return { ep: eps[bi], resume: true, t: best.t };
  }

  /* ---------------------------------------------------------
     DETALHES
     --------------------------------------------------------- */
  var DL = { eps: { cls: "ep", step: 404, vis: 4 }, sim: { cls: "sim", step: 204, vis: 8 } };
  var D = { it: null, zone: "btn", btn: 0, btns: [], seasons: [], sIdx: 0, sFocus: 0, list: [], mode: "", col: 0, cards: {}, stack: [], loading: false };

  function openDetail(it, push) {
    if (screen !== "detail") D.stack = [];
    else if (push && D.it && D.it !== it) D.stack.push(D.it);
    D.det = null; D.trailer = null;
    if (SG.open) closeSeasonGrid();
    metaSync(it);
    D.it = it; D.zone = "btn"; D.btn = 0; D.col = 0; D.list = []; D.seasons = []; D.mode = ""; D.loading = false;
    D.tab = it.type === "series" ? "eps" : "sim"; D.simList = null; D.epList = null; D.simCol = 0; D.epCol = 0; D.simBusy = false; D.epErr = "";
    renderDetailInfo(); renderDetailBtns(); renderDetailLower(true);
    show("detail");
    previewSchedule(it, $("dBg"));
    D.trailer = null; D.det = null; renderDetailExtra();
    tmVideo(it).then(function (k) { if (D.it === it && k) { D.trailer = k; renderDetailBtns(); } });
    D.next = null; D.simTitle = "";
    D.detDone = false;
    tmDetails(it).then(function (d) {
      if (D.it !== it) return;
      D.detDone = true;
      if (!d) { if (D.tab === "info") renderDetailLower(false); return; }
      D.det = d; renderDetailInfo();
      if (D.tab === "info") renderDetailLower(false);
      if (d.col) sagaFor(d.col).then(function (sg) {             // filme de uma saga: mostra a saga em ordem
        if (D.it !== it || !sg || sg.items.length < 2) return;
        var at = 0; sg.items.forEach(function (x, i) { if (x.key === it.key) at = i; });
        setSim(sg.items, "Saga · " + sg.name, at);
      });
    });
    if (it.type === "series") tmNext(it).then(function (n) { if (D.it === it && n && n.d) { D.next = n; if (!D.det) D.det = { cast: [], crew: "" }; renderDetailExtra(); } });
    ensureMeta(it);
    if (it.type === "series") {
      detailEps(it);
    } else {
      D.mode = "sim";
      loadCat(it.type, it.cat).then(function (items) {
        if (D.it !== it || D.simTitle) return;
        var pos = -1;
        for (var i = 0; i < items.length; i++) if (items[i].key === it.key) { pos = i; break; }
        var start = Math.max(0, pos - 10);
        setSim(items.slice(start, start + 31).filter(function (x) { return x.key !== it.key; }).slice(0, SIM_MAX), "", 0);
      }, function () {});
      recsFor(it, SIM_MAX, true).then(function (l) {           // sem saga: títulos semelhantes (TMDB) do seu catálogo
        if (D.it !== it || (D.tab === "sim" && D.zone === "track") || (D.simTitle && D.simTitle.indexOf("Saga") === 0) || l.length < 3) return;
        setSim(l, "Títulos semelhantes", 0);
      }, function () {});
    }
  }
  function detailEps(it) {
    D.loading = true; D.epErr = ""; renderDetailBtns(); renderDetailLower(true);
    loadEpisodes(it, function () {                             // chegou episódio novo: entra sem tirar a pessoa de onde está
      if (D.it !== it || screen !== "detail") return;
      var sn = D.seasons[D.sIdx], i;
      D.seasons = []; it.episodes.forEach(function (e) { if (D.seasons.indexOf(e.season) < 0) D.seasons.push(e.season); });
      i = D.seasons.indexOf(sn); D.sIdx = i < 0 ? 0 : i; if (D.zone !== "season") D.sFocus = D.sIdx; D.done = null; D.epErr = "";
      D.epList = it.episodes.filter(function (e) { return e.season === D.seasons[D.sIdx]; });
      if (D.tab === "eps") { D.mode = "eps"; D.list = D.epList; D.col = Math.min(D.col, Math.max(0, D.list.length - 1)); }
      renderDetailBtns(); renderDetailLower(true); ackNewEps(it);
    }).then(function (eps) {
      if (D.it !== it) return;
      D.loading = false; D.epErr = eps.length ? "" : "nenhum episódio disponível agora";
      setupSeasons(); renderDetailInfo(); renderDetailBtns(); renderDetailLower(true);
      if (eps.length) ackNewEps(it);
    }, function () {
      if (D.it !== it) return;
      D.loading = false; D.epErr = "não foi possível carregar os episódios"; renderDetailBtns(); renderDetailLower(true);
      whyNot().then(function (m) { if (m && D.it === it && D.epErr) { D.epErr = m.charAt(0).toLowerCase() + m.slice(1); renderDetailLower(false); } });
    });
  }
  window.addEventListener("online", function () { setTimeout(function () { if (screen === "detail" && D.epErr && D.it && D.it.type === "series") detailEps(D.it); }, 2000); });
  // lista da aba "Semelhantes"/"Saga"; só aparece na trilha se essa aba estiver aberta
  var SIM_MAX = 7;   // "Semelhantes" mostra no máximo 7 títulos
  function setSim(list, title, at) {
    D.simList = list; D.simTitle = title; D.simCol = at || 0;
    if (D.tab === "sim") { D.mode = "sim"; D.list = list; D.col = D.simCol; }
    renderDetailLower(true);
  }
  function loadSeriesSim() {
    var it = D.it; D.simBusy = true;
    recsFor(it, SIM_MAX, true).then(function (l) {
      if (D.it !== it) return;
      D.simBusy = false; setSim(l, "Séries semelhantes", 0);
    }, function () { if (D.it === it) { D.simBusy = false; setSim([], "Séries semelhantes", 0); } });
  }
  function detailTabs() {
    var it = D.it, t = [];
    if (it.type === "series") t.push(["eps", "Episódios"]);
    var st = D.simTitle || "";
    t.push(["sim", it.type === "series" ? "Semelhantes" : st.indexOf("Saga") === 0 ? "Saga" : st ? "Semelhantes" : "Mais da categoria"]);
    t.push(["info", "Detalhes"]);
    return t;
  }
  function setTab(id) {
    if (D.tab === id) return;
    if (D.tab === "eps") D.epCol = D.col; else if (D.tab === "sim") D.simCol = D.col;
    D.tab = id;
    if (id === "eps") { D.mode = "eps"; D.list = D.epList || []; D.col = Math.min(D.epCol || 0, Math.max(0, D.list.length - 1)); }
    else if (id === "sim") {
      D.mode = "sim"; D.list = D.simList || []; D.col = Math.min(D.simCol || 0, Math.max(0, D.list.length - 1));
      if (D.it.type === "series" && !D.simList && !D.simBusy) loadSeriesSim();
    } else { D.mode = "info"; D.list = []; D.col = 0; }
  }
  function fmtDateBR(iso) {
    var m = String(iso || "").match(/(\d{4})-(\d{2})-(\d{2})/);
    return m ? parseInt(m[3], 10) + " de " + MESES[parseInt(m[2], 10) - 1] + " de " + m[1] : "";
  }
  function renderInfoTab() {
    var it = D.it, d = D.det, rows = [];
    function row(k, v) { if (v) rows.push('<div class="ifR"><b>' + k + "</b><span>" + v + "</span></div>"); }
    row(it.type === "series" ? "Criação" : "Direção", d && d.crew ? esc(d.crew) : "");
    row("Gêneros", esc((d && d.genres && d.genres.length ? d.genres.join(", ") : genreNames(it)) || ""));
    row("Lançamento", d && d.date ? fmtDateBR(d.date) : (it.year ? String(it.year) : ""));
    if (it.type === "series") {
      var ne = (it.episodes || []).length;
      row("Temporadas", D.seasons.length ? D.seasons.length + (ne ? " · " + ne + " episódios na sua lista" : "") : (d && d.nS ? String(d.nS) : ""));
    } else row("Duração", d && d.rt ? (d.rt >= 60 ? Math.floor(d.rt / 60) + "h " + pad2(d.rt % 60) + "min" : d.rt + " min") : "");
    row("Classificação", d && d.cert ? certChip(d.cert) : "");
    row("Título original", d && d.orig && norm(d.orig) !== norm(it.name) ? esc(d.orig) : "");
    row(it.type === "series" ? "Canal" : "Produção", d && d.studio ? esc(d.studio) : "");
    row("Versões", esc(qNames(it).join(" · ")));
    row("Na sua lista", esc(it.group || ""));
    var cast = d ? (d.castC || (d.cast || []).map(function (n) { return [n, ""]; })) : [];
    var ch = cast.slice(0, 9).map(function (c) {
      var ini = String(c[0] || "?").split(/\s+/).map(function (w) { return w.charAt(0); }).slice(0, 2).join("").toUpperCase();
      var ph = '<div class="ifP"><i>' + esc(ini) + "</i>" + (c[2] ? '<img decoding="async" src="' + TMDB_IMG + "w185" + esc(c[2]) + '" alt="">' : "") + "</div>";
      return '<div class="ifC">' + ph + '<div class="ifN"><b>' + esc(c[0]) + "</b>" + (c[1] ? "<span>" + esc(c[1]) + "</span>" : "") + "</div></div>";
    }).join("");
    var empty = !hasTmdb() || d || D.detDone ? "Sem informação de elenco" : "Carregando…";
    $("dInfoTab").innerHTML = '<div class="ifCol"><div class="ifH">Elenco</div>' + (ch ? '<div class="ifCast">' + ch + "</div>" : '<div class="ifEmpty">' + empty + "</div>") +
      '</div><div class="ifCol r"><div class="ifH">Sobre</div>' + rows.join("") + "</div>";
  }
  function setupSeasons() {
    var it = D.it, eps = it.episodes || [], seen = {};
    D.seasons = [];
    eps.forEach(function (e) { if (!seen[e.season]) { seen[e.season] = 1; D.seasons.push(e.season); } });
    var nx = nextEpisode(it), season = nx ? nx.ep.season : D.seasons[0];
    D.sIdx = D.sFocus = D.curIdx = Math.max(0, D.seasons.indexOf(season));
    D.sOff = 0; D.done = null;
    var other = D.tab !== "eps", sv = { mode: D.mode, list: D.list, col: D.col };
    D.mode = "eps";
    selectSeason();
    if (nx) D.col = Math.max(0, D.list.indexOf(nx.ep));
    if (other) { D.epCol = D.col; D.mode = sv.mode; D.list = sv.list; D.col = sv.col; }
  }
  function selectSeason() {
    var sn = D.seasons[D.sIdx];
    D.list = D.epList = (D.it.episodes || []).filter(function (e) { return e.season === sn; });
    D.col = 0;
  }
  /* ----- temporadas: até 8 em pílulas; acima disso, botão + grade ----- */
  var SEAS_MAX = 8, SG = { open: false, f: 0 };
  function manySeasons() { return D.mode === "eps" && D.seasons.length > SEAS_MAX; }
  function ensureDone() {
    if (D.done) return D.done;
    var eps = D.it.episodes || [], tot = {}, ok = {};
    eps.forEach(function (e) {
      tot[e.season] = (tot[e.season] || 0) + 1;
      var pr = getProg(e.url);
      if (pr && pr.d && pr.t / pr.d >= 0.9) ok[e.season] = (ok[e.season] || 0) + 1;
    });
    D.done = {};
    for (var sn in tot) if (ok[sn] === tot[sn]) D.done[sn] = 1;
    return D.done;
  }
  function openSeasonGrid() { SG.open = true; SG.f = D.sIdx; ensureDone(); renderSeasonGrid(); }
  function closeSeasonGrid() { SG.open = false; var g = $("sGrid"); if (g) { g.className = ""; g.innerHTML = ""; } }
  function renderSeasonGrid() {
    var g = $("sGrid");
    if (!g) { g = document.createElement("div"); g.id = "sGrid"; $("detail").appendChild(g); }
    var n = D.seasons.length, done = ensureDone(), h = "";
    h += '<div class="sgBox"><div class="sgHead"><span>' + esc(D.it.name) + " · " + n + ' temporadas</span><b>Escolha a temporada</b></div><div class="sgGrid">';
    D.seasons.forEach(function (sn, i) {
      h += '<div data-sg="' + i + '" class="sgN' + (done[sn] ? " done" : "") + (i === D.curIdx ? " cur" : "") + (i === D.sIdx ? " sel" : "") + (i === SG.f ? " focus" : "") + '">' + esc(sn) + "</div>";
    });
    h += '</div><div class="sgFoot"><div data-sg="' + n + '" class="sgGo' + (SG.f === n ? " focus" : "") + '">&#8634; Ir para a temporada atual (' + esc(D.seasons[D.curIdx]) + ')</div>';
    h += '<div class="sgLeg"><i class="lc"></i>Assistindo agora<i class="ld"></i>Já assistida<i class="lf"></i>Selecionada</div></div></div>';
    g.innerHTML = h; g.className = "on";
  }
  function pickSeason(i) {
    closeSeasonGrid();
    D.zone = "season"; D.sIdx = D.sFocus = i; selectSeason();
    renderDetailBtns(); renderDetailLower(true);
  }
  function sgKey(k) {
    var n = D.seasons.length, C = 10, f = SG.f;
    if (isBack(k)) { closeSeasonGrid(); renderDetailLower(false); return; }
    if (k === KEY.OK) { pickSeason(f === n ? D.curIdx : f); return; }
    if (f === n) { if (k === KEY.UP) f = n - 1; }
    else if (k === KEY.LEFT && f % C > 0) f--;
    else if (k === KEY.RIGHT && f % C < C - 1 && f < n - 1) f++;
    else if (k === KEY.UP && f >= C) f -= C;
    else if (k === KEY.DOWN) f = f + C < n ? f + C : (Math.floor(f / C) < Math.floor((n - 1) / C) ? n - 1 : n);
    else if (isChUp(k)) f = Math.min(n - 1, f + 5);
    else if (isChDn(k)) f = Math.max(0, f - 5);
    if (f !== SG.f) { SG.f = f; renderSeasonGrid(); }
  }
  function seasonPills() {
    var done = ensureDone(), sh = '<div id="dSeasTrk">';
    D.seasons.forEach(function (sn, i) {
      sh += '<div data-ds="' + i + '" class="pill' + (done[sn] ? " done" : "") + (i === D.sIdx ? " sel" : "") + (D.zone === "season" && i === D.sFocus ? " focus" : "") + '">Temporada ' + sn + "</div>";
    });
    return sh + "</div>";
  }
  function fitSeasonPills() {
    var trk = $("dSeasTrk"); if (!trk) return;
    var VW = 1720, tgt = trk.children[D.zone === "season" ? D.sFocus : D.sIdx]; if (!tgt) return;
    var x = D.sOff || 0, l = tgt.offsetLeft, r = l + tgt.offsetWidth, total = trk.scrollWidth;
    if (r - x > VW - 150) x = r - VW + 150;
    if (l - x < 150) x = l - 150;
    x = Math.max(0, Math.min(x, total - VW + 12));
    D.sOff = x; tx(trk, -x, 0);
    var hidL = [], hidR = [];
    for (var i = 0; i < trk.children.length; i++) {
      var c = trk.children[i];
      if (c.offsetLeft < x - 1) hidL.push(D.seasons[i]); else if (c.offsetLeft + c.offsetWidth > x + VW + 1) hidR.push(D.seasons[i]);
    }
    var a = "";
    if (hidL.length) a += '<div class="sArr l">&#8249;<small>T' + hidL[0] + (hidL.length > 1 ? "–T" + hidL[hidL.length - 1] : "") + "</small></div>";
    if (hidR.length) a += '<div class="sArr r"><small>T' + hidR[0] + (hidR.length > 1 ? "–T" + hidR[hidR.length - 1] : "") + "</small>&#8250;</div>";
    if (a) $("dSeasons").insertAdjacentHTML("beforeend", a);
  }
  function renderDetailInfo() {
    var it = D.it, ext = detailMetaExt();
    $("dKicker").innerHTML = kickerHTML(it);
    $("dTitle").textContent = it.name;
    $("dMeta").innerHTML = metaHTML(it, ext);
    $("dOverview").textContent = it.overview || "";
    renderDetailExtra();
    setBg($("dBg"), it.backdrop || it.logo, !it.backdrop);
    if (screen === "detail") previewSchedule(it, $("dBg"));
  }
  // elenco, direção/criação, classificação e duração (TMDB, cache de 14 dias)
  function tmDetails(it) {
    return tmIdOf(it).then(function (id) {
      if (!id) return null;
      var tv = it.type === "series", k = "det3:" + (tv ? "tv:" : "mv:") + id;
      return dbGet("tm", k).then(function (c) {
        if (c && Date.now() - c.ts < 14 * 86400000) return c.d;
        return tmGet((tv ? "/tv/" : "/movie/") + id, { append_to_response: tv ? "aggregate_credits,content_ratings" : "credits,release_dates" }).then(function (r) {
          var cred = tv ? r.aggregate_credits : r.credits, d = { cast: [], crew: "", cert: "", rt: 0 };
          d.cast = ((cred && cred.cast) || []).slice(0, 6).map(function (c) { return c.name; });
          d.castC = ((cred && cred.cast) || []).slice(0, 12).map(function (c) { return [c.name, c.character || (c.roles && c.roles[0] && c.roles[0].character) || "", c.profile_path || ""]; });
          d.genres = (r.genres || []).map(function (g) { return g.name; }).slice(0, 4);
          d.date = (tv ? r.first_air_date : r.release_date) || "";
          d.orig = (tv ? r.original_name : r.original_title) || "";
          d.studio = ((tv ? r.networks : r.production_companies) || []).slice(0, 2).map(function (x) { return x.name; }).join(", ");
          if (tv) d.nS = r.number_of_seasons || 0;
          if (tv) {
            d.crew = (r.created_by || []).slice(0, 2).map(function (c) { return c.name; }).join(", ");
            ((r.content_ratings && r.content_ratings.results) || []).forEach(function (x) { if (x.iso_3166_1 === "BR" && x.rating) d.cert = x.rating; });
            d.rt = (r.episode_run_time || [])[0] || 0;
          } else {
            d.crew = ((cred && cred.crew) || []).filter(function (c) { return c.job === "Director"; }).slice(0, 2).map(function (c) { return c.name; }).join(", ");
            ((r.release_dates && r.release_dates.results) || []).forEach(function (x) {
              if (x.iso_3166_1 === "BR") (x.release_dates || []).forEach(function (rd) { if (rd.certification && !d.cert) d.cert = rd.certification; });
            });
            d.rt = r.runtime || 0;
            if (r.belongs_to_collection) d.col = { id: r.belongs_to_collection.id, name: r.belongs_to_collection.name };
          }
          dbPut("tm", k, { ts: Date.now(), d: d });
          return d;
        }, function () { return null; });
      });
    }, function () { return null; });
  }
  function certChip(c) {
    var map = { L: "#1b9e3e", AL: "#1b9e3e", "10": "#1f7ae0", "12": "#e8b600", "14": "#e3741b", "16": "#d62d20", "18": "#111" };
    var bg = map[String(c).toUpperCase()] || "#555";
    return '<span class="mc cert" style="background:' + bg + '">' + esc(c) + "</span>";
  }
  function renderDetailExtra() {
    var d = D.det, el = $("dExtra");
    if (!d || (!d.cast.length && !d.crew && !D.next)) { el.innerHTML = ""; el.className = ""; return; }
    var h = "";
    if (d.cast.length) h += "<div><b>Elenco:</b> " + esc(d.cast.join(", ")) + "</div>";
    if (D.next && D.next.d) h += '<div class="nx"><b>Próximo episódio:</b> T' + D.next.s + " E" + D.next.e + " · " + esc(dayLabel(D.next.d)) + (D.next.t ? " · " + esc(D.next.t) : "") + "</div>";
    if (d.crew) h += "<div><b>" + (D.it.type === "series" ? "Criação" : "Direção") + ":</b> " + esc(d.crew) + "</div>";
    el.innerHTML = h; el.className = "show";
  }
  function detailMetaExt() {
    var it = D.it, d = D.det, p = [];
    if (d && d.cert) p.push(certChip(d.cert));
    if (it.type === "series" && D.seasons.length) p.push('<span class="mc">' + D.seasons.length + (D.seasons.length > 1 ? " temporadas" : " temporada") + "</span>");
    else if (d && d.rt) p.push('<span class="mc">' + (d.rt >= 60 ? Math.floor(d.rt / 60) + "h " + pad2(d.rt % 60) + "min" : d.rt + " min") + "</span>");
    return p.join("");
  }
  function renderDetailBtns() {
    var it = D.it, b = [];
    if (it.type === "movie") {
      var p = getProg(it.url), f = p && p.d ? p.t / p.d : 0;
      if (f > 0.02 && f < 0.92) {
        b.push({ label: "Continuar", small: fmtTime(p.t), icon: ICO.play, act: function () { playVod(it, it.url, it.name, p.t, null, "detail"); } });
        b.push({ label: "Do início", icon: ICO.restart, sub: true, act: function () { playVod(it, it.url, it.name, 0, null, "detail"); } });
      } else b.push({ label: "Assistir", icon: ICO.play, act: function () { playVod(it, it.url, it.name, 0, null, "detail"); } });
    } else if (D.loading) {
      b.push({ label: "Carregando…", icon: ICO.play });
    } else {
      var nx = nextEpisode(it);
      if (nx) b.push({ label: nx.resume ? "Continuar" : "Assistir", small: "T" + nx.ep.season + " E" + nx.ep.episode, icon: ICO.play,
        act: function () { playEpisode(it, nx.ep, nx.resume ? nx.t : 0, "detail"); } });
      else b.push({ label: "Tentar de novo", icon: ICO.restart, act: function () { detailEps(it); } });
    }
    var rv = RATE[it.key] ? RATE[it.key].v : 0;
    var fav = isFav(it);
    b.push({ label: fav ? "Na Minha Lista" : "Minha Lista", icon: fav ? ICO.check : ICO.plus, sub: true, act: function () { toggleFav(it); } });
    b.push({ label: "", icon: ICO.up, sub: true, cls: "ico" + (rv > 0 ? " up" : ""), act: function () { rateItem(it, 1); } });
    b.push({ label: "", icon: ICO.down, sub: true, cls: "ico" + (rv < 0 ? " down" : ""), act: function () { rateItem(it, -1); } });
    if (D.trailer) { var tk = D.trailer; b.push({ label: "Trailer", icon: ICO.film, sub: true, act: function () { previewStop(); noteInterest(D.it, "trailer"); launchYouTube(tk); } }); }
    if (contHas(recEntry(it.key))) b.push({ label: "Tirar de Continuar", icon: ICO.x, sub: true, act: function () { contDrop(it); toast("Tirado de Continuar assistindo"); renderDetailBtns(); } });
    if (BAD[it.key] && BAD[it.key].n >= 2) b.push({ label: "Mostrar de novo", icon: ICO.restart, sub: true, act: function () { clearBad(it); toast("Voltou para a lista"); renderDetailBtns(); } });
    D.btns = b;
    if (D.btn >= b.length) D.btn = b.length - 1;
    var h = "";
    b.forEach(function (x, i) {
      var cls = "btn" + (x.sub ? " sub" : "") + (x.cls ? " " + x.cls : "") + (D.zone === "btn" && i === D.btn ? " focus" : (D.zone !== "btn" && i === 0 ? " on" : ""));
      h += '<div data-db="' + i + '" class="' + cls + '">' + x.icon + esc(x.label) + (x.small ? "<small>" + esc(x.small) + "</small>" : "") + "</div>";
    });
    $("dBtns").innerHTML = h;
  }
  function renderDetailLower(rebuild) {
    var sh = "", many = manySeasons();
    if (D.tab === "eps" && D.mode === "eps" && D.seasons.length > 1) {
      if (many) {
        sh = '<div data-ds="-1" class="pill sbtn' + (D.zone === "season" ? " focus" : " sel") + '">Temporada ' + esc(D.seasons[D.sIdx]) + ' &#9662;<small>de ' + D.seasons.length + "</small></div>";
        if (D.zone === "season") sh += '<div class="sHint"><b>&#9664;</b><b>&#9654;</b><i>troca 1 a 1</i><b>CH+</b><b>CH&#8722;</b><i>pula de 5 em 5</i><b>OK</b><i>ver todas</i></div>';
      } else sh = seasonPills();
    }
    $("dSeasons").innerHTML = sh;
    if (sh && !many) fitSeasonPills();
    // abas
    var tl = detailTabs(), th = "", n = D.list.length, sub = "";
    tl.forEach(function (x, i) { th += '<span data-dt="' + i + '" class="dTab' + (x[0] === D.tab ? " on" : "") + (D.zone === "tabs" && x[0] === D.tab ? " focus" : "") + '">' + esc(x[1]) + "</span>"; });
    if (D.tab === "eps") sub = D.loading ? "carregando…" : D.epErr ? D.epErr : (D.seasons.length ? "Temporada " + D.seasons[D.sIdx] + " · " : "") + n + (n === 1 ? " episódio" : " episódios");
    else if (D.tab === "sim") {
      var st = D.simTitle || "";
      sub = st.indexOf("Saga") === 0 ? st.replace(/^Saga · /, "") + " · " + n + " filmes no seu catálogo"
        : D.simBusy || D.simList === null ? "procurando…" : n ? n + " títulos no seu catálogo" : "nenhum título parecido no seu catálogo";
    }
    $("dRowTitle").innerHTML = '<div class="dTabs">' + th + "</div>" + (sub ? "<em>" + esc(sub) + "</em>" : "");
    var info = D.tab === "info";
    $("dTrackVp").style.display = info ? "none" : "";
    $("dInfoTab").style.display = info ? "block" : "none";
    if (info) { renderInfoTab(); return; }
    renderDetailTrack(rebuild);
  }
  function renderDetailTrack(rebuild) {
    var tr = $("dTrack"), L = DL[D.mode];
    if (rebuild) { tr.innerHTML = ""; D.cards = {}; }
    if (!L || !D.list.length) return;
    var n = D.list.length, col = Math.min(D.col, n - 1), sc = Math.max(0, Math.min(col, n - L.vis));
    var first = Math.max(0, sc - 1), last = Math.min(n - 1, sc + L.vis + 1);
    for (var c in D.cards) if (D.cards.hasOwnProperty(c)) { var ci = +c; if (ci < first || ci > last) { tr.removeChild(D.cards[c]); delete D.cards[c]; } }
    for (var j = first; j <= last; j++) {
      var el = D.cards[j];
      if (!el) {
        el = D.cards[j] = document.createElement("div");
        el.setAttribute("data-dc", j);
        el.style.left = j * L.step + "px";
        el._base = "card " + L.cls;
        el.innerHTML = D.mode === "eps" ? epInner(D.list[j]) : cardInner(D.list[j], { layout: "poster" });
        tr.appendChild(el);
      }
      var cls = el._base + (j < sc ? " past" : "") + (D.zone === "track" && j === col ? " focus" : "");
      if (el.className !== cls) el.className = cls;
    }
    tx(tr, -sc * L.step, 0);
  }
  function epInner(ep) {
    var s = D.it, pr = getProg(ep.url), f = pr && pr.d ? pr.t / pr.d : 0;
    var img = ep.img || s.backdropSm || s.backdrop || "";
    var sub = f > 0.02 && f < 0.92 ? fmtLeft(pr.d - pr.t) : ep.dur ? Math.round(ep.dur / 60) + " min" : "Temporada " + ep.season;
    var h = '<div class="ph"><span>Episódio ' + ep.episode + "</span></div>" + (img ? '<img decoding="async" class="cimg" src="' + esc(img) + '">' : "");
    h += '<div class="wgrad"></div><div class="wtxt"><div class="wtitle"><b>' + ep.episode + "</b>" + esc(epTitle(s, ep)) + '</div><div class="wsub">' + esc(sub) + "</div></div>";
    if (f > 0.92) h += '<div class="done">' + ICO.check.replace("<svg", '<svg width="22" height="22" style="fill:#46d369;margin-top:-3px"') + "</div>";
    else if (f > 0.02) h += progBar(f);
    return h;
  }
  function detailKey(k) {
    if (SG.open) { sgKey(k); return; }
    if (isBack(k)) { if (D.stack.length) openDetail(D.stack.pop(), false); else showHome(); return; }
    var hasSeasons = D.tab === "eps" && D.mode === "eps" && D.seasons.length > 1, rebuild = false;
    if (k === KEY.YELLOW) { toggleFav(D.it); return; }
    if (D.zone === "btn") {
      if (k === KEY.LEFT && D.btn > 0) D.btn--;
      else if (k === KEY.RIGHT && D.btn < D.btns.length - 1) D.btn++;
      else if (k === KEY.DOWN) D.zone = "tabs";
      else if (k === KEY.OK) { var b = D.btns[D.btn]; if (b && b.act) b.act(); return; }
    } else if (D.zone === "tabs") {
      var tl = detailTabs(), ti = 0;
      tl.forEach(function (x, i) { if (x[0] === D.tab) ti = i; });
      if (k === KEY.LEFT && ti > 0) { setTab(tl[ti - 1][0]); rebuild = true; }
      else if (k === KEY.RIGHT && ti < tl.length - 1) { setTab(tl[ti + 1][0]); rebuild = true; }
      else if (k === KEY.UP) D.zone = "btn";
      else if (k === KEY.DOWN || k === KEY.OK) {
        hasSeasons = D.tab === "eps" && D.seasons.length > 1;
        if (hasSeasons) { D.zone = "season"; D.sFocus = D.sIdx; } else if (D.list.length) D.zone = "track";
      }
    } else if (D.zone === "season") {
      var step = k === KEY.RIGHT ? 1 : k === KEY.LEFT ? -1 : manySeasons() && isChUp(k) ? 5 : manySeasons() && isChDn(k) ? -5 : 0;
      if (step) {
        var ni = Math.max(0, Math.min(D.seasons.length - 1, D.sFocus + step));
        if (ni !== D.sFocus) { D.sFocus = D.sIdx = ni; selectSeason(); rebuild = true; }
      }
      else if (k === KEY.OK && manySeasons()) { openSeasonGrid(); return; }
      else if (k === KEY.UP) D.zone = "tabs";
      else if ((k === KEY.DOWN || k === KEY.OK) && D.list.length) D.zone = "track";
    } else {
      if (k === KEY.LEFT && D.col > 0) D.col--;
      else if (k === KEY.RIGHT && D.col < D.list.length - 1) D.col++;
      else if (k === KEY.UP) { D.zone = hasSeasons ? "season" : "tabs"; D.sFocus = D.sIdx; }
      else if (k === KEY.OK) {
        var x = D.list[D.col];
        if (D.mode === "eps") { var pr = getProg(x.url); playEpisode(D.it, x, pr && pr.d && pr.t / pr.d < 0.92 ? pr.t : 0, "detail"); }
        else openDetail(x, true);
        return;
      }
    }
    renderDetailBtns(); renderDetailLower(rebuild);
  }
  function refreshDetail() { D.done = null; renderDetailInfo(); renderDetailBtns(); renderDetailLower(true); }

  /* ---------------------------------------------------------
     EPG (Xtream get_short_epg) — só do canal em foco
     --------------------------------------------------------- */
  var EPG = {}, EPG_N = 0;
  function loadEpg(it, cb) {
    if (!hasXtream() || it.sid == null) { cb(it, []); return; }
    var c = EPG[it.sid];
    if (c && Date.now() - c.ts < 180000) { cb(it, c.list); return; }
    if (EPG_N > 300) { EPG = {}; EPG_N = 0; }
    xtApi({ action: "get_short_epg", stream_id: it.sid, limit: 3 }).then(function (r) {
      var now = Date.now();
      var list = ((r && r.epg_listings) || []).map(function (e) {
        return { title: b64(e.title), start: parseInt(e.start_timestamp, 10) * 1000, end: parseInt(e.stop_timestamp, 10) * 1000 };
      }).filter(function (e) { return e.title && isFinite(e.end) && e.end > now; });
      EPG[it.sid] = { ts: now, list: list }; EPG_N++; cb(it, list);
    }, function () { EPG[it.sid] = { ts: Date.now(), list: [] }; EPG_N++; cb(it, []); });
  }
  function epgSplit(list) {
    var now = Date.now(), cur = null, nxt = null;
    for (var i = 0; i < list.length; i++) {
      if (!cur && list[i].start <= now && list[i].end > now) cur = list[i];
      else if (cur && !nxt) nxt = list[i];
    }
    if (!cur && list.length) nxt = list[0];
    return { cur: cur, nxt: nxt };
  }
  function epgInfoHTML(list) {
    var e = epgSplit(list || []), h = "";
    if (e.cur) h += '<div class="epg">Agora: ' + esc(e.cur.title) + "<span>" + hhmm(new Date(e.cur.start)) + " – " + hhmm(new Date(e.cur.end)) + "</span></div>";
    if (e.nxt) h += '<div class="epgNext">A seguir: ' + esc(e.nxt.title) + " · " + hhmm(new Date(e.nxt.start)) + "</div>";
    return h || "Aperte OK para assistir ao vivo.";
  }

  /* ---------------------------------------------------------
     PLAYER
     --------------------------------------------------------- */
  var video = window.FlixVideo ? window.FlixVideo($("video")) : $("video");   // Samsung: <video> + reserva AVPlay
  var P = { mode: "", it: null, url: "", ep: null, start: 0, from: "home", seekT: null, seekTimer: null, osdT: null, saveT: null,
    numBuf: "", numT: null, cl: false, clG: 0, clI: 0, groups: [], zap: [] };

  function help(items) {
    return items.map(function (x) { return '<span class="k' + (x[2] ? " " + x[2] : "") + '">' + x[0] + "</span>" + x[1]; }).join('<span class="sep"></span>');
  }
  function setCenter(c) { $("osdCenter").className = c || ""; }
  function pmsg(h) { $("playerMsg").innerHTML = h; }
  function startVideo(url) { pmsg(""); setCenter("spin"); statStart(); rcStart(); loadVideo(url); }
  function loadVideo(url) {
    if (!pxFresh()) {                                       // site: renova o tíquete da ponte antes de tocar
      pxReady().then(function () { if (P.url === url || (P.it && P.it.url === url)) loadVideo(url); },
        function (e) { RC.dead = true; setCenter(""); pmsg(esc(e.message || String(e))); });
      return;
    }
    video.src = px(url); video.load();
    var pp = video.play(); if (pp && pp.catch) pp.catch(function () {});
  }
  /* ---- vídeo que cai, trava ou não abre: tenta de novo sozinho, do ponto onde estava; só depois avisa ----
     last = onde o vídeo está · mv = quando andou pela última vez · n = tentativas seguidas · dead = desistiu e avisou */
  var RC = { n: 0, t: null }, RC_W = [1000, 3000, 7000];
  function rcStart() {
    var now = Date.now(); clearTimeout(RC.t);
    RC = { n: 0, t: null, on: false, dead: false, re: false, last: P.mode === "vod" ? P.start || 0 : 0, moves: 0, at: now, mv: now, ok: 0, seek: now, to: 0, end: -1, buf: 0, fim: false };
  }
  function vset(t) { RC.seek = RC.mv = Date.now(); RC.last = RC.to = t; RC.fim = false; try { video.currentTime = t; } catch (e) {} }
  // onde o vídeo está de verdade: quando a conexão cai, há TV que pula para o fim como se ele tivesse terminado
  // (só vale como fim se a própria pessoa avançou até lá)
  function posNow() {
    var t = video.currentTime || 0, d = video.duration;
    if (RC.fim && d && isFinite(d)) return d;
    return d && isFinite(d) && t >= d - 1.5 && t - RC.last > 30 && !(RC.to > d - 60 && Date.now() - RC.seek < 8000) ? RC.last : t;
  }
  function rcOpen() {
    RC.on = RC.dead = RC.fim = false; RC.re = true; RC.at = RC.mv = RC.seek = Date.now();
    if (P.mode === "vod") P.start = RC.last > 5 ? RC.last : 0;
    setCenter("spin"); loadVideo(P.url);
  }
  function rcAgain() { clearTimeout(RC.t); RC.t = null; RC.n = 0; pmsg(""); rcOpen(); }
  function rcFail() {
    if (!P.mode || RC.t || RC.dead) return;
    saveProg();
    if (window.MaikTV && P.mode === "live" && RC.n < 2) RC.n = 2;      // no Android TV o player já tentou 3 vezes o canal
    if (navigator.onLine === false || RC.n >= RC_W.length) { rcGiveUp(); return; }
    RC.on = false; if (P.nuShown) hideNextUp(); if (P.ppShown) hidePostPlay();
    setCenter("spin"); pmsg("Reconectando…");
    RC.t = setTimeout(function () { RC.t = null; if (P.mode) rcOpen(); }, RC_W[RC.n++]);
  }
  function rcGiveUp() {
    var c = video.error ? video.error.code : 0, it = P.it, url = P.url, lv = P.mode === "live";
    var tail = "<br><br><small>OK tenta de novo" + (lv ? " · CH ± troca de canal" : "") + " · Voltar sai</small>";
    RC.dead = true; setCenter(""); pmsg((lv ? "Este canal não abriu agora." : "Não consegui abrir este vídeo.") + tail);
    whyNot(true).then(function (m) {
      if (!RC.dead || P.url !== url) return;
      if (m) pmsg(esc(m) + tail);
      else if (c === 3 || c === 4) markBad(it);                       // a lista está em dia e o servidor responde: o problema é este título
    });
  }
  setInterval(function () {                                 // o vídeo começou? está andando?
    if (screen !== "player" || !P.mode || RC.t || RC.dead || document.hidden) return;
    var now = Date.now(), b = 0;
    try { if (video.buffered && video.buffered.length) b = video.buffered.end(video.buffered.length - 1); } catch (e) {}
    if (b > RC.buf + .3) RC.mv = now;                       // devagar, mas chegando
    RC.buf = b;
    if (video.paused || DLG.open || P.seekT != null) { RC.mv = now; return; }
    if (!RC.on) {
      if (now - RC.mv > 40000) rcFail();
      else if (now - RC.at > 10000 && !RC.n && !$("playerMsg").innerHTML) pmsg("<small>O servidor está demorando para responder…</small>");
    } else if (RC.moves > 3 && now - RC.mv > 30000) rcFail();         // só vale onde o tempo já andou: nem toda TV conta o tempo dos canais
  }, 2000);
  window.addEventListener("online", function () { setTimeout(function () { if (screen === "player" && RC.dead) rcAgain(); }, 2000); });
  function liveHelp() {
    $("osdHelp").innerHTML = help([["OK", "Lista de canais"], ["CH ±", "Trocar canal"], ["0–9", "Número"], ["&nbsp;", isFav(P.it) ? "Desfavoritar" : "Favoritar", "y"], ["Voltar", "Sair"]]);
  }
  function playLive(it, from, list) {
    if (screen !== "player") P.from = from || screen;
    saveProg(); clearInterval(P.saveT);
    P.mode = "live"; P.it = it; P.url = it.url; P.ep = null; P.seekT = null;
    if (list && list.indexOf(it) >= 0) P.zap = list;
    else if (P.zap.indexOf(it) < 0) P.zap = memItems("live", it.cat) || [it];
    $("player").classList.add("live"); P.oz = "bar";
    $("osdBadge").textContent = "AO VIVO"; $("osdBadge").className = "";
    $("osdTitle").textContent = (it.num ? it.num + "  ·  " : "") + it.name;
    $("osdSub").textContent = it.group || "";
    $("osdEpg").innerHTML = "";
    liveHelp();
    show("player"); startVideo(it.url); showOsd(); donateArm();
    loadEpg(it, renderOsdEpg);
    RECENT_LIVE = [snap(it)].concat(RECENT_LIVE.filter(function (s) { return unsnapKey(s) !== it.key; })).slice(0, 15);
    pstore("recentLive2", RECENT_LIVE); pagesDirty = true;
  }
  function unsnapKey(s) { return s.t + ":" + (s.o.i != null ? s.o.i : s.o.u); }
  function renderOsdEpg(it, list) {
    if (P.it !== it) return;
    var e = epgSplit(list), h = "";
    if (e.cur) h += '<span class="lbl">Agora</span><b>' + esc(e.cur.title) + '</b><span class="tm">' + hhmm(new Date(e.cur.start)) + " – " + hhmm(new Date(e.cur.end)) + "</span>";
    if (e.nxt) h += (h ? "<br>" : "") + '<span class="lbl">A seguir</span>' + esc(e.nxt.title) + '<span class="tm">' + hhmm(new Date(e.nxt.start)) + "</span>";
    $("osdEpg").innerHTML = h;
  }
  function playVod(it, url, title, startAt, ep, from, sub) {
    if (screen !== "player") P.from = from || screen;
    else saveProg();
    P.mode = "vod"; P.it = it; P.url = url; P.ep = ep || null; P.start = startAt || 0; P.seekT = null; P.was = getProg(url); P.t0 = null;
    P.vodStart = Date.now(); P.segs = null; hideSkip(); P.finDone = false;
    hideNextUp(); hidePostPlay(); P.nuDismissed = false; P.ppDismissed = false; P.recs = null; P.recsReq = false; P.tidbAt = null;
    subsOff(); closeSubPanel(); SP.list = null; if (SUB.series !== it.key) SUB.off = 0; SUB.series = it.key;
    $("player").classList.remove("live");
    $("osdBadge").textContent = ""; $("osdBadge").className = "gray";
    $("osdTitle").textContent = title;
    if (ep) $("osdSub").innerHTML = "<em>T" + ep.season + ":E" + ep.episode + "</em>“" + esc(epTitle(it, ep)) + "”";
    else $("osdSub").textContent = sub || (it.year ? it.year + "  ·  " : "") + (genreNames(it) || it.group || "");
    $("osdEpg").innerHTML = "";
    $("osdFill").style.width = "0"; $("osdBuf").style.width = "0"; $("osdRemain").textContent = ""; $("osdCur").textContent = ""; $("osdEnd").textContent = "";
    $("osdHelp").innerHTML = "";
    P.oz = "bar"; P.ob = 0; P.oc = 0; renderOsdCtl();
    show("player"); startVideo(url); showOsd(); donateArm();
    clearInterval(P.saveT); P.saveT = setInterval(saveProg, 5000);
  }
  /* ---------- apoio por Pix (15 s) que vira o anúncio do Maik Ads (15 s): no começo e depois a cada 20 min assistindo (CFG.donate / CFG.ads) ---------- */
  var DN = { every: 20 * 60000, hold: 15000, on: false, live: false, key: "", t1: null, ts: [], fr: null, last: 0 };
  function dnAscii(t, n) {
    var a = "ÁÀÂÃÄáàâãäÉÈÊËéèêëÍÌÎÏíìîïÓÒÔÕÖóòôõöÚÙÛÜúùûüÇçÑñ", b = "AAAAAaaaaaEEEEeeeeIIIIiiiiOOOOOoooooUUUUuuuuCcNn", o = "", i, k;
    t = String(t || "");
    for (i = 0; i < t.length; i++) { k = a.indexOf(t.charAt(i)); o += k >= 0 ? b.charAt(k) : t.charAt(i); }
    return o.replace(/[^A-Za-z0-9 .\-]/g, "").substring(0, n);
  }
  function pixCode(key, name, city) {                     // BR Code estático do Pix (sem valor: quem paga escolhe)
    function f(id, v) { v = String(v); return id + (v.length < 10 ? "0" : "") + v.length + v; }
    var p = f("00", "01") + f("01", "11") + f("26", f("00", "BR.GOV.BCB.PIX") + f("01", key)) + f("52", "0000") + f("53", "986") + f("58", "BR") +
      f("59", dnAscii(name, 25).toUpperCase() || "MAIKPLAYER") + f("60", dnAscii(city, 15).toUpperCase() || "BRASIL") + f("62", f("05", "***")) + "6304";
    var crc = 0xFFFF, i, j;
    for (i = 0; i < p.length; i++) {
      crc ^= p.charCodeAt(i) << 8;
      for (j = 0; j < 8; j++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
    }
    return p + ("000" + crc.toString(16).toUpperCase()).slice(-4);
  }
  function donateCfg() {
    var d = CFG.donate;
    if (!d || !(d.pix || d.url) || PROF.kids || (STORE && !d.store)) return null;   // loja LG: só com donate.store:true
    return d;
  }
  // anúncio: o do config.js; se o arquivo no GitHub tiver outro, vale o de lá (troca de anunciante sem atualizar o app)
  function adClean(a) {
    function t(v, n) { return String(v == null ? "" : v).replace(/[\u0000-\u001f<>]/g, " ").substring(0, n); }
    if (!a || typeof a !== "object" || !/^https:\/\/[^\s"'<>]{4,190}$/.test(String(a.link || ""))) return null;
    return { title: t(a.title, 34), text: t(a.text, 32), strong: t(a.strong, 30), link: String(a.link) };
  }
  function adCfg() {
    var a = CFG.ads, r = store("ad1");
    if (!a) return null;
    if (r && r.off) return null;
    return adClean(r) || adClean(a);
  }
  function adLoad() {                                      // busca o anúncio atual (só texto e link https)
    var a = CFG.ads;
    if (!a || !a.url || STORE) return;
    try {
      var x = new XMLHttpRequest();
      x.open("GET", a.url + "?t=" + Math.floor(Date.now() / 600000)); x.timeout = 15000;
      x.onload = function () {
        if (x.status !== 200 || x.responseText.length > 4000) return;
        try { var j = JSON.parse(x.responseText); if (j && j.off === true) store("ad1", { off: true }); else if (adClean(j)) store("ad1", adClean(j)); } catch (e) {}
      };
      x.send();
    } catch (e) {}
  }
  // QR com os pontos suavizados e os 3 cantos retos (os cantos arredondados atrapalham a leitura) + contorno do tempo
  function dnQrSvg(text, color, id) {
    var M = FlixQR.matrix(text, true), n = M.length, S = 284, u = S / n, o = (322 - S) / 2, d = "", r, c;
    function on(a, b) { return a >= 0 && b >= 0 && a < n && b < n && M[a][b]; }
    function fin(a, b) { return (a < 7 && b < 7) || (a < 7 && b >= n - 7) || (a >= n - 7 && b < 7); }
    function f(v) { return Math.round(v * 100) / 100; }
    for (r = 0; r < n; r++) for (c = 0; c < n; c++) if (on(r, c)) {
      var U = on(r - 1, c), D = on(r + 1, c), L = on(r, c - 1), R = on(r, c + 1), q = fin(r, c) ? 0 : u * .42, e = .15;
      var a1 = U || L ? 0 : q, a2 = U || R ? 0 : q, a3 = D || R ? 0 : q, a4 = D || L ? 0 : q;
      var x = o + c * u, y = o + r * u, X = x + u + (R ? e : 0), Y = y + u + (D ? e : 0);
      d += "M" + f(x + a1) + " " + f(y) + "H" + f(X - a2) + "Q" + f(X) + " " + f(y) + " " + f(X) + " " + f(y + a2) + "V" + f(Y - a3) + "Q" + f(X) + " " + f(Y) + " " + f(X - a3) + " " + f(Y) +
        "H" + f(x + a4) + "Q" + f(x) + " " + f(Y) + " " + f(x) + " " + f(Y - a4) + "V" + f(y + a1) + "Q" + f(x) + " " + f(y) + " " + f(x + a1) + " " + f(y) + "Z";
    }
    var ring = 'x="3" y="3" width="316" height="316" rx="35" fill="none" stroke-width="4"';
    return '<svg viewBox="0 0 322 322"><rect x="8" y="8" width="306" height="306" rx="28" fill="#fff"/><path fill="#0b0b10" d="' + d + '"/>' +
      '<rect ' + ring + ' stroke="rgba(255,255,255,.14)"/><rect id="' + id + '" ' + ring + ' stroke="' + color + '" stroke-linecap="round"/></svg>';
  }
  function donateArm() {                                   // ao abrir filme/episódio ou canal ao vivo
    var live = P.mode === "live";
    if (live && DN.live && DN.on) return;                  // trocando de canal com o card na tela: deixa terminar
    DN.live = live;
    donateHide();
  }
  function donatePlaying() { if (!DN.on && !DN.t1) donatePlan(2500); }
  function donatePlan(min) {                               // marca a próxima vez: 20 min depois da última, não importa o título ou canal
    clearTimeout(DN.t1); DN.t1 = null;
    if (!donateCfg() || (P.mode !== "vod" && P.mode !== "live")) return;
    if (!DN.img) { DN.img = new Image(); DN.img.src = "img/dnpaw.png"; }
    var last = DN.last || +store("dnLast") || 0, now = Date.now();
    if (last > now) last = 0;                              // relógio da TV mudou
    DN.t1 = setTimeout(donateShow, Math.max(min, last ? last + DN.every - now : 0));
  }
  function dnFrames(a, b) {                                // anda os quadros da patinha (folha de 9 colunas)
    var t0 = Date.now(), el = $("dnPaw");
    clearInterval(DN.fr);
    function set() {
      var k = Math.min(b, a + Math.floor((Date.now() - t0) * .03));
      el.style.backgroundPosition = (-205 * (k % 9)) + "px " + (-175 * Math.floor(k / 9)) + "px";
      if (k >= b) clearInterval(DN.fr);
    }
    set(); DN.fr = setInterval(set, 33);
  }
  function dnRing(id) { var e = $(id); if (e) { e.setAttribute("class", "dnRun"); } }
  function donateShow() {
    DN.t1 = null;
    var d = donateCfg(), box = $("donate"), ad = adCfg();
    if (!d || (P.mode !== "vod" && P.mode !== "live")) return;
    var left = P.mode === "vod" && video.duration && isFinite(video.duration) ? video.duration - video.currentTime : 1e9;
    if (screen !== "player" || P.nuShown || P.ppShown || P.cl || SP.open || video.paused || left < 60) { DN.t1 = setTimeout(donateShow, 15000); return; }   // hora ruim: tenta de novo
    DN.last = Date.now(); store("dnLast", DN.last); DN.on = true;
    $("dnQr").innerHTML = dnQrSvg(d.url || pixCode(d.pix, d.name, d.city), "#ff1f2b", "dnR1");
    if (ad) {
      $("adQr").innerHTML = dnQrSvg(ad.link, "#10e8a0", "dnR2");
      $("adTitle").textContent = ad.title;
      $("adText").style.fontSize = Math.max(ad.text.length, ad.strong.length) > 25 ? "22px" : "";
      $("adText").innerHTML = esc(ad.text) + "<br><b>" + esc(ad.strong) + "</b>";
    }
    function at(ms, f) { DN.ts.push(setTimeout(f, ms)); }
    var H = DN.hold, end = ad ? H * 2 : H;
    box.className = "on"; dnFrames(0, 44);
    at(900, function () { box.className = "on open"; });
    at(1700, function () { dnRing("dnR1"); });
    if (ad) {
      at(H, function () { box.className = "on open ads"; dnFrames(45, 70); });
      at(H + 1300, function () { dnRing("dnR2"); });
    }
    at(end, function () { box.className += " close"; });
    at(end + 700, function () { donateHide(); donatePlan(DN.every); });
  }
  function donateHide() {
    clearTimeout(DN.t1); DN.t1 = null; clearInterval(DN.fr);
    for (var i = 0; i < DN.ts.length; i++) clearTimeout(DN.ts[i]);
    DN.ts = []; DN.on = false;
    var box = $("donate");
    if (box) box.className = "";
  }
  function playEpisode(s, ep, startAt, from) {
    playVod(s, ep.url, s.name, startAt, ep, from, "T" + ep.season + " E" + ep.episode + "  ·  " + epTitle(s, ep));
  }
  function saveProg() {
    var d = video.duration, t = posNow();
    if (P.mode !== "vod" || !P.url || !P.it || !d || !isFinite(d) || t < 5) return;
    if (P.t0 == null) P.t0 = t;
    // servidor que não sabe pular abre do zero: o ponto antigo só é trocado depois de 1 minuto assistindo
    if (P.was && P.was.t > t + 60 && t < 120 && t - P.t0 < 60) return;
    var old = recEntry(P.it.key), now = Math.max(Date.now(), ((old && old.ts) || 0) + 1);      // relógio atrasado não perde para o do celular
    setProg(P.url, { t: t, d: d, ts: now });
    if (!P.finDone && t / d > 0.9) { P.finDone = true; statFinished(!P.ep); }
    RECENT = RECENT.filter(function (e) { return e && e.k !== P.it.key; });
    RECENT.unshift({ k: P.it.key, u: P.url, l: P.ep ? "T" + P.ep.season + " E" + P.ep.episode : "", ts: now, s: snap(P.it) });
    RECENT = RECENT.slice(0, REC_MAX);
    pstore("recent3", RECENT);
    pagesDirty = true;
  }
  function stopPlayer() {
    statStop();
    saveProg();
    subsOff(); closeSubPanel();
    hideNextUp(); hidePostPlay();
    scheduleRecs(8000);
    clearInterval(P.saveT); clearTimeout(P.seekTimer); clearTimeout(P.osdT); clearTimeout(RC.t); RC.t = null; RC.dead = false;
    donateHide(); closeChanList();
    video.pause(); video.removeAttribute("src"); video.load();
    setCenter(""); pmsg(""); $("seekBubble").className = "";
    var wasVod = P.mode === "vod";
    P.mode = "";
    if (P.from === "detail" && D.it && wasVod) { show("detail"); refreshDetail(); }
    else showHome();
    if (AC && AC.on && Object.keys(AC.dirty).length) syncSoon(3000);       // parou de assistir: o celular já pode ver o ponto novo
  }
  function showOsd() {
    if (P.nuShown || P.ppShown) return;
    $("osd").className = P.seekT != null ? "seeking" : "";
    updateBar();
    clearTimeout(P.osdT);
    P.osdT = setTimeout(hideOsd, P.mode === "live" ? 5000 : (P.oz && P.oz !== "bar") ? 7000 : 4500);
  }
  function hideOsd() {
    if (P.mode === "vod" && (video.paused || P.seekT != null)) return;
    $("osd").className = "hide";
    if (P.oz !== "bar") { P.oz = "bar"; renderOsdCtl(); }
  }
  /* ---------- controles do player (botões do topo, play/pause, pílulas) ---------- */
  var OSD_BAR_X = 342, OSD_BAR_W = 1338;                 // posição da barra na tela (para o balão do avanço)
  var OSD_IC = {
    back: '<path d="M20 12H5M11 5l-7 7 7 7"/>',
    restart: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4 4.5V9h4.5"/>',
    next: '<path d="M5 5.5l10 6.5-10 6.5z" fill="currentColor" stroke="none"/><path d="M19 5.5v13"/>',
    play: '<path d="M7.5 4.8v14.4L19.5 12z" fill="currentColor" stroke="none"/>',
    pause: '<rect x="6" y="4.5" width="4.2" height="15" rx="1.2" fill="currentColor" stroke="none"/><rect x="13.8" y="4.5" width="4.2" height="15" rx="1.2" fill="currentColor" stroke="none"/>',
    subs: '<rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M6.5 12.5h3M12 12.5h5.5M6.5 15.5h7M15.5 15.5h2"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    flag: '<path d="M5.5 21V4M5.5 4.5h12l-2.5 4 2.5 4h-12"/>'
  };
  function osdSvg(n) { return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">' + OSD_IC[n] + "</svg>"; }
  function osdTopBtns() {
    var l = [{ a: "back", ic: "back", lb: "Voltar" }, { a: "restart", ic: "restart", lb: "Assistir do início" }];
    if (nextEpOf()) l.push({ a: "next", ic: "next", lb: "Próximo episódio" });
    return l;
  }
  function osdChips() {
    return [
      { a: "subs", ic: "subs", lb: SUB.fileId ? "Legendas · " + (SUB.label || "Ativadas") : "Legendas", on: !!SUB.fileId },
      { a: "credits", ic: "flag", lb: "Créditos começam aqui" }
    ];
  }
  function updatePP() { var b = $("osdPP"); if (b) b.innerHTML = osdSvg(video.paused ? "play" : "pause"); }
  function renderOsdCtl() {
    if (P.mode !== "vod") { $("osdBtns").innerHTML = ""; $("osdChips").innerHTML = ""; $("osdBtnLbl").textContent = ""; return; }
    var tb = osdTopBtns(), ch = osdChips(), z = P.oz || "bar";
    if (P.ob >= tb.length) P.ob = tb.length - 1;
    if (P.oc >= ch.length) P.oc = ch.length - 1;
    $("osdBtns").innerHTML = tb.map(function (b, i) { return '<div data-ob="' + i + '" class="ob' + (z === "top" && i === P.ob ? " focus" : "") + '">' + osdSvg(b.ic) + "</div>"; }).join("");
    $("osdBtnLbl").textContent = z === "top" ? tb[P.ob].lb : "";
    $("osdChips").innerHTML = ch.map(function (c, i) {
      return '<div data-oc="' + i + '" class="oc' + (c.on ? " on" : "") + (z === "chips" && i === P.oc ? " focus" : "") + '">' + osdSvg(c.ic) + esc(c.lb) + "</div>";
    }).join("");
    $("osdPP").className = z === "bar" ? "focus" : "";
    $("osdBottom").className = "z-" + z;
    updatePP();
  }
  function osdAct(a) {
    if (a === "back") { learnFromSkip(); stopPlayer(); return; }
    if (a === "restart") { P.seekT = null; vset(0); P.oz = "bar"; renderOsdCtl(); showOsd(); return; }
    if (a === "next") { learnFromSkip(); stepEpisode(1); return; }
    if (a === "subs") { openSubPanel(); return; }
    if (a === "credits") { markCredits(); renderOsdCtl(); showOsd(); return; }
  }
  function osdZoneKey(k) {
    var top = P.oz === "top", n = top ? osdTopBtns().length : osdChips().length;
    if (k === KEY.LEFT) { if (top) P.ob = Math.max(0, P.ob - 1); else P.oc = Math.max(0, P.oc - 1); }
    else if (k === KEY.RIGHT) { if (top) P.ob = Math.min(n - 1, P.ob + 1); else P.oc = Math.min(n - 1, P.oc + 1); }
    else if (k === KEY.OK) { var l = top ? osdTopBtns() : osdChips(), x = l[top ? P.ob : P.oc]; if (x) osdAct(x.a); return; }
    else if ((top && k === KEY.DOWN) || (!top && k === KEY.UP)) P.oz = "bar";
    renderOsdCtl(); showOsd();
  }
  function updateBar() {
    if (P.mode !== "vod") return;
    var d = video.duration, ok = d && isFinite(d), t = P.seekT != null ? P.seekT : (video.currentTime || 0);
    $("osdFill").style.width = (ok ? t / d * 100 : 0) + "%";
    $("osdCur").textContent = fmtTime(t);
    $("osdRemain").textContent = ok ? "−" + fmtTime(Math.max(0, d - t)) : "";   // quanto falta
    $("osdEnd").textContent = ok ? "Termina às " + hhmm(new Date(Date.now() + (d - t) * 1000)) : "";
    try { if (ok && video.buffered.length) $("osdBuf").style.width = (video.buffered.end(video.buffered.length - 1) / d * 100) + "%"; } catch (e) {}
  }
  // avanço acumulado: vários toques viram UM só seek (menos rebuffer no IPTV)
  function seekBy(delta) {
    var d = video.duration;
    if (P.mode !== "vod" || !d || !isFinite(d)) return;
    var base = P.seekT != null ? P.seekT : video.currentTime;
    P.seekT = Math.max(0, Math.min(d - 2, base + delta));
    var diff = P.seekT - video.currentTime, sb = $("seekBubble");
    sb.innerHTML = "<em>" + (diff >= 0 ? "+" : "−") + fmtTime(Math.abs(diff)) + "</em>" + fmtTime(P.seekT);
    sb.style.left = (OSD_BAR_X + OSD_BAR_W * P.seekT / d) + "px";
    sb.className = "show";
    $("osd").className = "seeking"; updateBar();
    clearTimeout(P.osdT); clearTimeout(P.seekTimer);
    P.seekTimer = setTimeout(function () {
      vset(P.seekT);
      P.seekT = null; sb.className = ""; showOsd();
    }, 750);
  }
  function togglePause() { if (RC.dead) { rcAgain(); return; } if (video.paused) video.play(); else video.pause(); showOsd(); }
  function zap(dir) {
    var l = P.zap, i = l.indexOf(P.it);
    if (i < 0 || l.length < 2) return;
    playLive(l[(i + dir + l.length) % l.length]);
  }
  function stepEpisode(dir) {
    var eps = P.it && P.it.episodes, i = epIndex(eps, P.ep);
    if (i < 0 || !eps[i + dir]) { toast(dir > 0 ? "Este é o último episódio" : "Este é o primeiro episódio"); return; }
    saveProg(); playEpisode(P.it, eps[i + dir], 0);
  }
  function numKey(d) {
    P.numBuf += d;
    var co = $("chanOsd"); co.textContent = P.numBuf; co.className = "show";
    clearTimeout(P.numT);
    P.numT = setTimeout(function () {
      var n = parseInt(P.numBuf, 10);
      P.numBuf = ""; co.className = "";
      findChannelNum(n, function (hit, list) { if (hit) playLive(hit, null, list); else toast("Canal " + n + " não encontrado"); });
    }, 1800);
  }
  // procura o número primeiro no que está em memória, depois no cache (categoria por categoria)
  function findChannelNum(n, cb) {
    var cats = CAT.cats.live || [], i = 0;
    for (var k in MEM) if (MEM.hasOwnProperty(k) && k.indexOf("live:") === 0 && catOk("live", k.slice(5))) {
      var m = MEM[k].items;
      for (var a = 0; a < m.length; a++) if (parseInt(m[a].num, 10) === n) return cb(m[a], m);
    }
    (function next() {
      if (i >= cats.length) return cb(null);
      var c = cats[i++];
      if (!catOk("live", c.id)) { setTimeout(next, 0); return; }
      dbGet("cat", ck("live", c.id)).then(function (rec) {
        if (rec && rec.j) {
          var arr; try { arr = JSON.parse(rec.j); } catch (e) { arr = []; }
          for (var b = 0; b < arr.length; b++) if (parseInt(arr[b].h, 10) === n) { var items = putMem("live", c.id, arr); return cb(items[b], items); }
        }
        setTimeout(next, 0);
      });
    })();
  }

  // ---- lista de canais sobre o vídeo ----
  function openChanList() {
    var fav = Object.keys(FAV).map(function (k) { return FAV[k].s && FAV[k].s.t === "live" ? unsnap(FAV[k].s) : null; }).filter(Boolean);
    P.groups = (fav.length ? [{ title: "★ Favoritos", items: fav }] : []).concat((CAT.cats.live || []).filter(function (c) { return c.n !== 0 && catOk("live", c.id); }).map(function (c) { return { title: c.name, cat: c.id }; }));
    if (!P.groups.length) return;
    P.clG = 0; P.clI = 0;
    for (var g = 0; g < P.groups.length; g++) {
      var gr = P.groups[g];
      if (gr.cat != null && String(gr.cat) === String(P.it.cat)) {
        P.clG = g; var its = memItems("live", gr.cat) || [];
        for (var i = 0; i < its.length; i++) if (its[i].key === P.it.key) { P.clI = i; break; }
        break;
      }
    }
    P.cl = true; renderChanList(); donateHide();
    $("chanList").className = "show"; $("osd").className = "hide";
  }
  function closeChanList() { P.cl = false; $("chanList").className = ""; }
  function groupItems(g) { return g.items || memItems("live", g.cat); }
  function renderChanList() {
    var g = P.groups[P.clG], items = groupItems(g);
    var multi = P.groups.length > 1;
    if (!items) {
      $("clHead").innerHTML = (multi ? "◀ " : "") + esc(g.title) + (multi ? " ▶" : "") + "<small>Carregando…</small>";
      $("clItems").innerHTML = "";
      var want = P.clG;
      if (g.fail) { $("clHead").innerHTML = (multi ? "◀ " : "") + esc(g.title) + (multi ? " ▶" : "") + "<small>Não carregou agora · OK tenta de novo</small>"; return; }
      loadCat("live", g.cat).then(function () { if (P.cl && P.clG === want) renderChanList(); }, function () { g.fail = 1; if (P.cl && P.clG === want) renderChanList(); });
      return;
    }
    var n = items.length;
    if (P.clI >= n) P.clI = Math.max(0, n - 1);
    $("clHead").innerHTML = (multi ? "◀ " : "") + esc(g.title) + (multi ? " ▶" : "") + "<small>" + n + (n === 1 ? " canal" : " canais") + " · grupo " + (P.clG + 1) + " de " + P.groups.length + "</small>";
    var from = Math.max(0, P.clI - 5), to = Math.min(n - 1, P.clI + 9), h = "";
    for (var i = from; i <= to; i++) {
      var c = items[i];
      h += '<div data-cl="' + i + '" class="cli' + (i === P.clI ? " focus" : "") + (c.key === P.it.key ? " playing" : "") + '" style="top:' + i * 92 + 'px">' +
        '<div class="cl-num">' + esc(c.num || "") + '</div><div class="cl-logo"><span data-alt="">' + (c.logo ? '<img src="' + esc(c.logo) + '">' : "") + "</span></div>" +
        '<div class="cl-name">' + esc(c.name) + "</div></div>";
    }
    $("clItems").innerHTML = h;
    tx($("clItems"), 0, -Math.max(0, P.clI - 4) * 92);
  }
  function chanListKey(k) {
    var g = P.groups[P.clG], items = groupItems(g) || [], n = items.length;
    if (k === KEY.UP && n) P.clI = (P.clI - 1 + n) % n;
    else if (k === KEY.DOWN && n) P.clI = (P.clI + 1) % n;
    else if (k === KEY.LEFT || k === KEY.RIGHT) { P.clG = (P.clG + (k === KEY.RIGHT ? 1 : -1) + P.groups.length) % P.groups.length; P.clI = 0; }
    else if (k === KEY.OK && !n) g.fail = 0;
    else if (k === KEY.OK && n) { var c = items[P.clI]; closeChanList(); if (c.key !== P.it.key) playLive(c, null, items); else showOsd(); return; }
    else if (isBack(k)) { closeChanList(); showOsd(); return; }
    renderChanList();
  }

  /* ---------------------------------------------------------
     LEGENDAS — OpenSubtitles (REST v1)
     Busca pelo ID do TMDB (filme) ou série + temporada + episódio.
     A legenda é desenhada pelo próprio app (funciona em qualquer webOS),
     fica salva no cache e a escolha é lembrada por série.
     --------------------------------------------------------- */
  var OS = CFG.openSubtitles || {};
  var OS_API = "https://api.opensubtitles.com/api/v1";
  var SUB_LANGS = CFG.subtitleLangs || "pt-br,pt-pt,en";
  var LANG_NAME = { "pt-br": "Português (BR)", "pt-pt": "Português (PT)", "pt": "Português", en: "Inglês", es: "Espanhol", fr: "Francês", it: "Italiano", de: "Alemão", ja: "Japonês" };
  var SUB = { cues: null, off: 0, timer: null, cur: -1, label: "", fileId: null, series: null };
  var SP = { open: false, list: null, idx: 0, loading: false, err: "", forUrl: null };
  function hasOS() { return OS.apiKey && !/^\s*$/.test(OS.apiKey); }
  function langName(l) { return LANG_NAME[l] || String(l || "").toUpperCase(); }
  function osToken() { var t = store("osTok"); return t && Date.now() - t.ts < 20 * 3600000 ? t.v : null; }
  function osReq(method, path, body) {
    return new Promise(function (res, rej) {
      var x = new XMLHttpRequest();
      x.open(method, OS_API + path, true);
      x.timeout = 20000;
      x.setRequestHeader("Api-Key", OS.apiKey);
      x.setRequestHeader("Accept", "application/json");
      try { x.setRequestHeader("X-User-Agent", "FlixTV v1.3"); } catch (e) {}
      if (body) x.setRequestHeader("Content-Type", "application/json");
      var tok = osToken(); if (tok && path !== "/login") x.setRequestHeader("Authorization", "Bearer " + tok);
      x.onload = function () {
        var j = null; try { j = JSON.parse(x.responseText); } catch (e) {}
        if (x.status >= 200 && x.status < 300) res(j); else rej({ status: x.status, body: j });
      };
      x.onerror = x.ontimeout = function () { rej({ status: 0 }); };
      x.send(body ? JSON.stringify(body) : null);
    });
  }
  function osLogin() {                                     // opcional: login aumenta o limite diário de downloads
    if (!OS.username || !OS.password || osToken()) return Promise.resolve();
    return osReq("POST", "/login", { username: OS.username, password: OS.password })
      .then(function (r) { if (r && r.token) store("osTok", { v: r.token, ts: Date.now() }); }, function () {});
  }
  function subSearch(it, ep) {
    var key = "subs:" + it.key + (ep ? ":" + ep.season + ":" + ep.episode : "");
    return dbGet("tm", key).then(function (c) {
      if (c && Date.now() - c.ts < 86400000) return c.l;
      return tmIdOf(it).then(null, function () { return null; }).then(function (id) {
        var q = "?languages=" + encodeURIComponent(SUB_LANGS) + "&order_by=download_count";
        if (id) q += ep ? "&parent_tmdb_id=" + id + "&season_number=" + ep.season + "&episode_number=" + ep.episode : "&tmdb_id=" + id;
        else q += "&query=" + encodeURIComponent(cleanQuery(it.oname)) + (ep ? "&season_number=" + ep.season + "&episode_number=" + ep.episode : "");
        return osReq("GET", "/subtitles" + q);
      }).then(function (r) {
        var pref = SUB_LANGS.split(",");
        var l = ((r && r.data) || []).map(function (d) {
          var a = d.attributes || {}, f = (a.files || [])[0] || {};
          return { id: f.file_id, lang: a.language, rel: a.release || f.file_name || "", dl: a.download_count || 0, hi: !!a.hearing_impaired };
        }).filter(function (x) { return x.id; });
        l.sort(function (a, b) {
          var pa = pref.indexOf(a.lang), pb = pref.indexOf(b.lang);
          return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb) || b.dl - a.dl;
        });
        l = l.slice(0, 20);
        dbPut("tm", key, { ts: Date.now(), l: l });
        return l;
      });
    });
  }
  function subFetch(fileId) {
    var key = "subf:" + fileId;
    return dbGet("tm", key).then(function (c) {
      if (c && c.t) return c.t;                              // já baixada antes: não gasta o limite diário
      return osLogin().then(function () { return osReq("POST", "/download", { file_id: fileId, sub_format: "srt" }); }).then(function (r) {
        if (!r || !r.link) throw { status: 0 };
        return new Promise(function (res, rej) {
          var x = new XMLHttpRequest();
          x.open("GET", r.link, true); x.timeout = 20000;
          x.onload = function () { if (x.status < 300) res(x.responseText); else rej({ status: x.status }); };
          x.onerror = x.ontimeout = function () { rej({ status: 0 }); };
          x.send();
        });
      }).then(function (t) { dbPut("tm", key, { t: t }); return t; });
    });
  }
  function parseTime(s) {
    var m = String(s).match(/(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/);
    if (!m) return NaN;
    return parseInt(m[1] || 0, 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10) + parseInt((m[4] + "00").slice(0, 3), 10) / 1000;
  }
  function parseSubs(text) {                               // SRT e WebVTT
    var blocks = String(text).replace(/^﻿/, "").replace(/\r/g, "").split(/\n\s*\n/), cues = [];
    blocks.forEach(function (b) {
      var lines = b.split("\n"), i = 0;
      while (i < lines.length && lines[i].indexOf("-->") < 0) i++;
      if (i >= lines.length) return;
      var tt = lines[i].split("-->"), st = parseTime(tt[0]), en = parseTime(tt[1]);
      if (!isFinite(st) || !isFinite(en)) return;
      var txt = lines.slice(i + 1).join("\n").replace(/\{\\[^}]*\}/g, "").replace(/<(?!\/?(i|b|u)>)[^>]*>/gi, "").trim();
      if (!txt) return;
      cues.push({ s: st, e: en, h: esc(txt).replace(/&lt;(\/?)(i|b|u)&gt;/gi, "<$1$2>").replace(/\n/g, "<br>") });
    });
    cues.sort(function (a, b) { return a.s - b.s; });
    return cues;
  }
  function subsOn(cues, label) {
    SUB.cues = cues; SUB.label = label; SUB.cur = -1;
    clearInterval(SUB.timer); SUB.timer = setInterval(subTick, 120);
  }
  function subsOff() { SUB.cues = null; SUB.fileId = null; clearInterval(SUB.timer); var el = $("subs"); if (el) el.innerHTML = ""; }
  function subTick() {
    if (!SUB.cues || P.mode !== "vod") return;
    var t = video.currentTime - SUB.off, c = SUB.cues, lo = 0, hi = c.length - 1, idx = -1;
    while (lo <= hi) { var mid = (lo + hi) >> 1; if (c[mid].s <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
    if (idx >= 0 && t > c[idx].e) idx = -1;
    if (idx !== SUB.cur) { SUB.cur = idx; $("subs").innerHTML = idx >= 0 ? "<span>" + c[idx].h + "</span>" : ""; }
  }
  function subPrefs() { return pstore("subPref") || {}; }
  function setSubPref(lang) {
    if (!P.ep || !P.it) return;                            // lembra a escolha por série
    var m = subPrefs();
    if (lang) m[P.it.key] = lang; else delete m[P.it.key];
    pstore("subPref", m);
  }
  function applySub(s, manual) {
    var url0 = P.url;
    if (manual) toast("Carregando legenda…");
    subFetch(s.id).then(function (t) {
      if (P.url !== url0) return;
      var cues = parseSubs(t);
      if (!cues.length) { toast("Legenda vazia ou inválida"); return; }
      subsOn(cues, langName(s.lang)); SUB.fileId = s.id;
      if (manual) setSubPref(s.lang);
      toast("Legenda: " + langName(s.lang));
    }, function (e) {
      if (P.url !== url0) return;
      toast(e && (e.status === 406 || e.status === 429) ? "Limite diário de legendas do OpenSubtitles atingido" : "Não foi possível baixar a legenda");
    });
  }
  function autoSubs() {                                    // série com legenda escolhida antes: liga sozinha
    if (!hasOS() || !P.ep || !P.it) return;
    var lang = subPrefs()[P.it.key], url0 = P.url;
    if (!lang) return;
    subSearch(P.it, P.ep).then(function (l) {
      if (P.url !== url0) return;
      SP.list = l; SP.forUrl = url0;
      var hit = null;
      for (var i = 0; i < l.length; i++) if (l[i].lang === lang) { hit = l[i]; break; }
      if (hit) applySub(hit, false);
    }, function () {});
  }
  function openSubPanel() {
    if (!hasOS()) { toast("Legendas: falta a chave do OpenSubtitles no config.js"); return; }
    SP.open = true; SP.idx = 0; SP.err = "";
    if (SP.forUrl !== P.url || !SP.list) { SP.list = null; SP.forUrl = P.url; loadSubList(); }
    else if (SUB.fileId) SP.list.forEach(function (s, i) { if (s.id === SUB.fileId) SP.idx = i + 1; });
    renderSubPanel();
    $("subPanel").className = "show"; $("osd").className = "hide";
  }
  function closeSubPanel() { SP.open = false; var el = $("subPanel"); if (el) el.className = ""; if (P.mode === "vod" && typeof renderOsdCtl === "function") renderOsdCtl(); }
  function loadSubList() {
    var url0 = P.url;
    SP.loading = true;
    subSearch(P.it, P.ep).then(function (l) {
      if (P.url !== url0) return;
      SP.list = l; SP.loading = false; if (SP.open) renderSubPanel();
    }, function (e) {
      if (P.url !== url0) return;
      SP.loading = false; SP.list = [];
      SP.err = e && (e.status === 401 || e.status === 403) ? "Chave do OpenSubtitles inválida" : "Não foi possível buscar legendas agora";
      if (SP.open) renderSubPanel();
    });
  }
  function renderSubPanel() {
    var sync = SUB.cues ? esc(SUB.label) + " · sincronia " + (SUB.off > 0 ? "+" : "") + SUB.off.toFixed(1) + " s  (◀ ▶ ajusta)" : "Escolha uma legenda";
    var h = "", items = [{ t: "Desligada", s: "", id: null }];
    (SP.list || []).forEach(function (x) {
      items.push({ t: langName(x.lang) + (x.hi ? "  ·  CC" : ""), s: x.rel + "  ·  " + fmtN(x.dl) + " downloads", id: x.id });
    });
    var from = Math.max(0, SP.idx - 4), to = Math.min(items.length - 1, from + 9);
    for (var i = from; i <= to; i++) {
      var on = items[i].id === SUB.fileId || (i === 0 && !SUB.cues);
      h += '<div data-sp="' + i + '" class="spi' + (i === SP.idx ? " focus" : "") + (on ? " on" : "") + '"><div class="spT">' + (on ? "✓ " : "") + esc(items[i].t) + '</div><div class="spS">' + esc(items[i].s) + "</div></div>";
    }
    if (SP.loading) h += '<div class="spMsg">Buscando legendas…</div>';
    else if (SP.err) h += '<div class="spMsg">' + esc(SP.err) + "</div>";
    else if (SP.list && !SP.list.length) h += '<div class="spMsg">Nenhuma legenda encontrada para este título.</div>';
    $("spHead").innerHTML = "Legendas<small>" + sync + "</small>";
    $("spItems").innerHTML = h;
  }
  function subPanelKey(k) {
    var n = 1 + (SP.list ? SP.list.length : 0);
    if (k === KEY.UP) SP.idx = Math.max(0, SP.idx - 1);
    else if (k === KEY.DOWN) SP.idx = Math.min(n - 1, SP.idx + 1);
    else if (k === KEY.LEFT || k === KEY.RIGHT) {
      if (SUB.cues) { SUB.off = Math.round((SUB.off + (k === KEY.RIGHT ? 0.5 : -0.5)) * 10) / 10; SUB.cur = -1; subTick(); }
    }
    else if (k === KEY.OK) {
      if (SP.idx === 0) { subsOff(); setSubPref(null); toast("Legendas desligadas"); }
      else if (SP.list && SP.list[SP.idx - 1]) applySub(SP.list[SP.idx - 1], true);
      closeSubPanel(); return;
    }
    else if (isBack(k) || k === KEY.BLUE) { closeSubPanel(); return; }
    renderSubPanel();
  }

  /* ---------- créditos: "Próximo episódio" e "Talvez você goste" ---------- */
  /* Onde começam os créditos? Ordem de confiança:
       1) marcado por você (botão VERDE) nesta temporada/filme
       2) TheIntroDB (base comunitária, pelo ID do TMDB)
       3) aprendido automaticamente (quando você pula/sai perto do fim)
       4) estimativa proporcional à duração (funciona em episódios curtos) */
  var CRED = store("credits") || {};                       // chave -> {m:[seg. antes do fim], a:[...]}
  function credKeys() {
    if (!P.it) return [];
    if (P.ep) return [P.it.key + ":s" + P.ep.season, P.it.key];  // temporada, depois a série toda
    return [P.it.key];
  }
  function median(l) { var a = l.slice().sort(function (x, y) { return x - y; }); return a[Math.floor(a.length / 2)]; }
  function learned(kind) {
    var ks = credKeys();
    for (var i = 0; i < ks.length; i++) { var c = CRED[ks[i]]; if (c && c[kind] && c[kind].length) return median(c[kind]); }
    return null;
  }
  function learnCredits(kind, offset) {
    if (!(offset > 2)) return;
    credKeys().forEach(function (k) {
      var c = CRED[k] || (CRED[k] = {});
      var l = c[kind] || (c[kind] = []);
      l.push(Math.round(offset)); if (l.length > 5) l.shift();
      c.ts = Date.now();
    });
    var keys = Object.keys(CRED);
    if (keys.length > 400) keys.sort(function (a, b) { return (CRED[a].ts || 0) - (CRED[b].ts || 0); }).slice(0, keys.length - 300).forEach(function (k) { delete CRED[k]; });
    store("credits", CRED);
  }
  function estimateOffset(d) {
    // episódio de 5 min ≈ 15 s antes do fim; 22 min ≈ 66 s; 45 min ≈ 2 min. Filme: 2,5 a 7 min.
    return P.ep ? Math.min(120, Math.max(8, d * 0.05)) : Math.min(420, Math.max(60, d * 0.05));
  }
  // botão "Pular abertura / resumo" enquanto o trecho está passando
  function checkSkip() {
    if (P.mode !== "vod" || !P.segs || !P.segs.length || P.seekT != null) { if (P.skip) hideSkip(); return; }
    var t = video.currentTime, seg = null;
    for (var i = 0; i < P.segs.length; i++) { var g = P.segs[i]; if (t >= g.s && t < g.e - 2 && g.e - g.s > 8) { seg = g; break; } }
    if (seg && seg !== P.skip && !seg.done) { P.skip = seg; $("skipBtn").innerHTML = '<div class="btn on" data-sk2="0">' + ICO.next + esc(seg.label) + "</div>"; $("skipBtn").className = "show"; }
    else if (!seg && P.skip) hideSkip();
  }
  function hideSkip() { P.skip = null; var el = $("skipBtn"); if (el) el.className = ""; }
  function doSkip() {
    var seg = P.skip; if (!seg) return;
    seg.done = true; hideSkip();
    vset(seg.e);
    showOsd();
  }
  function creditsAt(d) {
    var m = learned("m");
    if (m != null && m < d * 0.5) { P.credSrc = "marcado"; return d - m; }
    if (P.tidbAt != null) { P.credSrc = "TheIntroDB"; return P.tidbAt; }
    var a = learned("a");
    if (a != null && a < d * 0.4) { P.credSrc = "aprendido"; return d - a; }
    P.credSrc = "estimado";
    return d - estimateOffset(d);
  }
  function markCredits() {
    var d = video.duration, t = video.currentTime;
    if (P.mode !== "vod" || !d || !isFinite(d) || t < d * 0.5) { toast("Use o botão verde quando os créditos começarem"); return; }
    learnCredits("m", d - t);
    P.nuDismissed = false; P.ppDismissed = false;
    toast(P.ep ? "Créditos marcados para a temporada " + P.ep.season : "Créditos marcados");
    checkCredits();
  }
  // sinal fraco: você saiu ou pulou para o próximo episódio no fim, antes do botão aparecer
  function learnFromSkip() {
    var d = video.duration, t = posNow();
    if (P.mode !== "vod" || !d || !isFinite(d) || P.nuShown || P.ppShown) return;
    if (t > d * 0.8 && d - t > 3) learnCredits("a", d - t);
  }

  // ---- TheIntroDB ----
  var TIDB = "https://api.theintrodb.org/v4/media";
  function tidbExtract(r) {
    // procura o objeto que contém "credits" (o formato da resposta pode variar entre versões)
    function find(o, depth) {
      if (!o || typeof o !== "object" || depth > 5) return null;
      if ((o.credits && o.credits.length) || (o.intro && o.intro.length) || (o.recap && o.recap.length)) return o;
      for (var k in o) if (o.hasOwnProperty(k)) { var f = find(o[k], depth + 1); if (f) return f; }
      return null;
    }
    var o = find(r, 0);
    if (!o) return null;
    function ranges(l) {
      return (l || []).filter(function (x) { return x.end_ms != null; }).map(function (x) { return [x.start_ms || 0, x.end_ms]; });
    }
    var starts = (o.credits || []).map(function (c) { return c.start_ms; }).filter(function (x) { return x != null; });
    var intro = ranges(o.intro), recap = ranges(o.recap);
    if (!starts.length && !intro.length && !recap.length) return null;
    return { s: starts, i: intro, r: recap, g: o.groupDurationMs || o.group_duration_ms || o.duration_ms || 0 };
  }
  function tidbAtFor(rec, d) {
    if (!rec || !rec.s) return null;
    var g = rec.g ? rec.g / 1000 : 0, best = null;
    rec.s.forEach(function (ms) {
      var st = ms / 1000;
      var at = g && Math.abs(g - d) > 20 ? d - (g - st) : st;   // versão com duração diferente: conta a partir do fim
      if (at >= d * 0.5 && at < d - 2 && (best == null || at < best)) best = at;
    });
    return best;
  }
  function loadTidb() {
    var it = P.it, ep = P.ep, d = video.duration, url0 = P.url;
    if (!it || !d || !isFinite(d) || it.type === "live") return;
    tmIdOf(it).then(function (id) {
      if (!id || P.url !== url0) return;
      var key = "tidb2:" + (ep ? "tv:" + id + ":" + ep.season + ":" + ep.episode : "mv:" + id + ":" + Math.round(d / 60));
      return dbGet("tm", key).then(function (c) {
        if (c && Date.now() - c.ts < (c.r ? 14 : 3) * 86400000) return c.r;
        var q = "?tmdb_id=" + id + (ep ? "&season=" + ep.season + "&episode=" + ep.episode : "") + "&duration_ms=" + Math.round(d * 1000) + "&details=true";
        return http(TIDB + q).then(tidbExtract, function (e) {
          if (/HTTP 404/.test(e.message)) return null;
          return http(TIDB.replace("/v4/", "/v3/") + q).then(tidbExtract, function () { return undefined; });
        }).then(function (r) {
          if (r !== undefined) dbPut("tm", key, { ts: Date.now(), r: r });
          return r;
        });
      }).then(function (r) {
        if (P.url !== url0 || !r) return;
        P.tidbAt = tidbAtFor(r, video.duration || d);
        P.segs = [];
        (r.i || []).forEach(function (x) { P.segs.push({ s: x[0] / 1000, e: x[1] / 1000, label: "Pular abertura" }); });
        (r.r || []).forEach(function (x) { P.segs.push({ s: x[0] / 1000, e: x[1] / 1000, label: "Pular resumo" }); });
        checkCredits();
      });
    }).then(null, function () {});
  }
  function nextEpOf() {
    var eps = P.it && P.it.episodes, i = epIndex(eps, P.ep);
    return i >= 0 && i + 1 < eps.length ? eps[i + 1] : null;
  }
  function checkCredits() {
    if (P.mode !== "vod" || P.seekT != null) return;
    var d = video.duration, t = posNow();
    if (!d || !isFinite(d) || d < 90 || RC.t) return;        // ignora só clipes muito curtos
    var nx = P.ep ? nextEpOf() : null;
    if (!nx && !P.recsReq && t > d * 0.6 && d >= 600) {                 // pré-carrega sugestões no meio do filme
      P.recsReq = true;
      recsFor(P.it, 12).then(function (l) { P.recs = l; }, function () { P.recs = []; });
    }
    var cp = creditsAt(d);
    if (t >= cp) {
      if (nx) { if (!P.nuShown && !P.nuDismissed) showNextUp(); }
      else if (!P.ppShown && !P.ppDismissed && P.recs && P.recs.length) showPostPlay(false);
    } else if (t < cp - 20) {
      if (P.nuShown) hideNextUp();
      if (P.ppShown && !P.ppEnded) hidePostPlay();
      P.nuDismissed = false; P.ppDismissed = false;
    }
  }
  function showNextUp() {
    var nx = nextEpOf(); if (!nx) return;
    var s = P.it, img = nx.img || s.backdropSm || s.backdrop || s.logo || "";
    P.nuShown = true; P.nuFocus = 0; P.nuCount = 10;
    $("nuThumb").innerHTML = img ? '<img src="' + esc(img) + '">' : "";
    $("nuTitle").textContent = "T" + nx.season + " E" + nx.episode + "  ·  " + epTitle(s, nx);
    renderNextUp();
    $("nextUp").className = "show"; $("osd").className = "hide";
    clearInterval(P.nuTimer);
    P.nuTimer = setInterval(function () {
      if (video.paused) return;
      P.nuCount--;
      if (P.nuCount <= 0) autoAdvance(); else renderNextUp();
    }, 1000);
  }
  function renderNextUp() {
    $("nuBtns").innerHTML = '<div data-nu="0" class="btn' + (P.nuFocus === 0 ? " focus" : "") + '">' + ICO.play + "Próximo episódio<small>" + P.nuCount + "s</small></div>" +
      '<div data-nu="1" class="btn sub' + (P.nuFocus === 1 ? " focus" : "") + '">Assistir créditos</div>';
  }
  function hideNextUp() { P.nuShown = false; clearInterval(P.nuTimer); var el = $("nextUp"); if (el) el.className = ""; }
  // próximo episódio automático: depois de 3 seguidos sem tocar no controle, pergunta
  function autoAdvance() {
    var nx = nextEpOf(); if (!nx) return;
    P.chain = lastKey < P.vodStart ? (P.chain || 1) + 1 : 1;
    if (P.chain >= 3) {
      hideNextUp(); saveProg(); video.pause(); setCenter("");
      var s = P.it;
      dialog("Você ainda está assistindo " + s.name + "?", [
        { label: "Continuar assistindo", act: function () { P.chain = 0; playEpisode(s, nx, 0); } },
        { label: "Sair", act: function () { P.chain = 0; stopPlayer(); } }
      ]);
      return;
    }
    playNextEp();
  }
  function playNextEp() {
    var nx = nextEpOf(); hideNextUp();
    if (nx) { saveProg(); playEpisode(P.it, nx, 0); }
  }
  function nextUpKey(k) {
    if (k === KEY.LEFT || k === KEY.RIGHT) { P.nuFocus = k === KEY.RIGHT ? 1 : 0; renderNextUp(); return true; }
    if (k === KEY.OK) { if (P.nuFocus === 0) playNextEp(); else { P.nuDismissed = true; hideNextUp(); } return true; }
    if (isBack(k)) { P.nuDismissed = true; hideNextUp(); return true; }
    if (isChUp(k)) { playNextEp(); return true; }
    return false;
  }
  function showPostPlay(ended) {
    var l = P.recs || [];
    if (!l.length) return false;
    P.ppShown = true; P.ppEnded = !!ended; P.ppFocus = 0;
    $("ppKick").textContent = ended ? "Fim" : "Talvez você goste";
    $("ppTitle").textContent = "Porque você assistiu " + P.it.name;
    var h = "";
    l.forEach(function (it, i) { h += '<div data-pp="' + i + '" class="card poster pp" style="left:' + i * 224 + 'px">' + cardInner(it, { layout: "poster" }) + "</div>"; });
    $("ppRow").innerHTML = h;
    renderPostPlay();
    $("postPlay").className = "show"; $("osd").className = "hide";
    if (ended) $("player").classList.add("ppEnded");
    return true;
  }
  function renderPostPlay() {
    $("ppBtn").innerHTML = '<div data-pp="-1" class="btn sub' + (P.ppFocus === -1 ? " focus" : "") + '">' + (P.ppEnded ? "Sair" : "Assistir créditos") + "</div>";
    var cards = $("ppRow").children, sc = Math.max(0, Math.min(P.ppFocus, cards.length - 7));
    for (var i = 0; i < cards.length; i++) cards[i].className = "card poster pp" + (i < sc ? " past" : "") + (i === P.ppFocus ? " focus" : "");
    tx($("ppRow"), -sc * 224, 0);
  }
  function hidePostPlay() {
    P.ppShown = false; P.ppEnded = false;
    var el = $("postPlay"); if (el) el.className = "";
    $("player").classList.remove("ppEnded");
  }
  function postPlayKey(k) {
    var n = (P.recs || []).length;
    if (k === KEY.LEFT) { if (P.ppFocus > -1) P.ppFocus--; }
    else if (k === KEY.RIGHT) { if (P.ppFocus < n - 1) P.ppFocus++; }
    else if (k === KEY.UP) P.ppFocus = -1;
    else if (k === KEY.DOWN) { if (P.ppFocus < 0) P.ppFocus = 0; }
    else if (k === KEY.OK) {
      if (P.ppFocus < 0) { if (P.ppEnded) stopPlayer(); else { P.ppDismissed = true; hidePostPlay(); } return true; }
      var it = P.recs[P.ppFocus];
      stopPlayer(); openDetail(it, true);
      return true;
    }
    else if (isBack(k)) { if (P.ppEnded) stopPlayer(); else { P.ppDismissed = true; hidePostPlay(); } return true; }
    else return false;
    renderPostPlay();
    return true;
  }

  function playerKey(k) {
    if (P.cl) return chanListKey(k);
    if (SP.open) return subPanelKey(k);
    if (RC.dead && k === KEY.OK) { rcAgain(); return; }
    if (P.skip && k === KEY.OK && (P.oz || "bar") === "bar") { doSkip(); return; }
    if (P.nuShown && nextUpKey(k)) return;
    if (P.ppShown && postPlayKey(k)) return;
    if (k >= 48 && k <= 57 && P.mode === "live") return numKey(String(k - 48));
    if (isBack(k) || k === KEY.STOP) { learnFromSkip(); return stopPlayer(); }
    if (P.mode === "live") {
      if (k === KEY.OK || k === KEY.LEFT || k === KEY.RIGHT) openChanList();
      else if (isChUp(k) || k === KEY.UP) zap(1);
      else if (isChDn(k) || k === KEY.DOWN) zap(-1);
      else if (k === KEY.YELLOW) { toggleFav(P.it); liveHelp(); showOsd(); }
      else showOsd();
      return;
    }
    var hidden = $("osd").className === "hide";
    if (hidden && P.oz !== "bar") { P.oz = "bar"; renderOsdCtl(); }
    if (k === KEY.PLAYPAUSE) togglePause();
    else if (k === KEY.PLAY) { video.play(); showOsd(); }
    else if (k === KEY.PAUSE) { video.pause(); showOsd(); }
    else if (k === KEY.REW) seekBy(-10);
    else if (k === KEY.FF) seekBy(30);
    else if (isChUp(k) && P.ep) { learnFromSkip(); stepEpisode(1); }
    else if (isChDn(k) && P.ep) stepEpisode(-1);
    else if (k === KEY.BLUE) openSubPanel();
    else if (k === KEY.GREEN) { markCredits(); renderOsdCtl(); }
    else if (k === KEY.YELLOW) { toggleFav(P.it); renderOsdCtl(); showOsd(); }
    else if (P.oz === "top" || P.oz === "chips") osdZoneKey(k);
    else if (k === KEY.OK) togglePause();
    else if (k === KEY.LEFT) seekBy(-10);
    else if (k === KEY.RIGHT) seekBy(30);
    else if (k === KEY.UP) { P.oz = "top"; P.ob = nextEpOf() ? 2 : 0; renderOsdCtl(); showOsd(); }
    else if (k === KEY.DOWN) { P.oz = "chips"; P.oc = 0; renderOsdCtl(); showOsd(); }
    else showOsd();
  }

  video.addEventListener("loadedmetadata", function () {
    if (P.mode === "vod" && P.start > 0 && P.start < video.duration - 5) vset(P.start);
    P.start = 0;
    if (P.mode === "vod" && !RC.re) { loadTidb(); autoSubs(); }      // reconectando, a legenda escolhida continua a mesma
  });
  video.addEventListener("playing", function () { RC.on = true; RC.ok = RC.mv = Date.now(); pmsg(""); setCenter(""); showOsd(); if (P.it && BAD[P.it.key]) clearBad(P.it); donatePlaying(); });
  video.addEventListener("waiting", function () { setCenter("spin"); });
  video.addEventListener("pause", function () { updatePP(); if (P.mode === "vod" && !video.ended && screen === "player") { setCenter("pause"); showOsd(); } });
  video.addEventListener("play", function () { updatePP(); if ($("osdCenter").className === "pause") setCenter(""); });
  video.addEventListener("timeupdate", function () {
    if (!RC.on || RC.t) return;                             // reabrindo: o zero de quem está carregando não vale como ponto
    var now = Date.now(), t = posNow();
    if (t !== RC.last) { RC.last = t; RC.moves++; RC.mv = now; }
    if (RC.n && now - RC.ok > 20000) RC.n = 0;              // andou bem: a próxima queda começa a contagem de novo
  });
  video.addEventListener("timeupdate", function () { if ($("osd").className !== "hide") updateBar(); checkCredits(); checkSkip(); });
  video.addEventListener("ended", function () {
    if (!P.mode) return;
    var d = video.duration, ok = d && isFinite(d);
    if (P.mode !== "vod" || !RC.moves) { rcFail(); return; }           // canal não termina, e o que nem andou também não
    // acabou bem antes do fim: foi a conexão que caiu. Se parar duas vezes no mesmo ponto, o arquivo termina ali mesmo
    if (ok && d - RC.last > Math.max(60, d * 0.04) && Math.abs(RC.last - RC.end) > 15) { RC.end = RC.last; rcFail(); return; }
    RC.fim = true; saveProg();
    if (nextEpOf()) { autoAdvance(); return; }
    if (P.recs && P.recs.length) { setCenter(""); showPostPlay(true); return; }   // fim do filme: sugestões
    stopPlayer();
  });
  video.addEventListener("error", function () { rcFail(); });

  /* ---------------------------------------------------------
     Imagens: fade-in ao carregar, fallback quando falha
     --------------------------------------------------------- */
  document.addEventListener("load", function (e) {
    var t = e.target; if (t && t.tagName === "IMG") t.className += " ok";
  }, true);
  document.addEventListener("error", function (e) {
    var t = e.target;
    if (!t || t.tagName !== "IMG") return;
    var p = t.parentNode, alt = p && p.getAttribute && p.getAttribute("data-alt");
    if (alt != null && p) p.textContent = alt; else t.style.display = "none";
  }, true);

  /* ---------------------------------------------------------
     Teclado / controle remoto
     --------------------------------------------------------- */
  var lastKey = Date.now(), lastCode = 0, lastTs = 0;      // conta a partir da abertura: o protetor de tela não entra antes da hora
  document.addEventListener("keydown", function (e) {
    if (INTRO) { introEnd(true); e.preventDefault(); return; }          // abertura: qualquer tecla pula
    var k = e.keyCode, now = Date.now();
    if (k >= 37 && k <= 40) {
      e.preventDefault();
      if (k === lastCode && now - lastTs < 85) return;          // segurar a tecla não engasga
    }
    if (k === KEY.OK || k === KEY.BKSP || k === KEY.PGUP || k === KEY.PGDN) e.preventDefault();
    lastCode = k; lastTs = now; lastKey = now;
    if (SV.on) { stopSaver(); return; }
    if (k >= 37 && k <= 40) ptrSetVis(false);
    // com o ponteiro na tela o OK vira "clique" (tratado no evento click)
    if (k === KEY.OK && PTR.vis && now - PTR.move < 4000) return;
    handleKey(k);
  });
  function handleKey(k) {
    if (DLG.open) return dlgKey(k);
    if (ACU.open) return acctKey(k);
    if (RT.open) return retroKey(k);
    if (screen === "profiles") return profKey(k);
    if (screen === "home") homeKey(k);
    else if (screen === "detail") detailKey(k);
    else if (screen === "player") playerKey(k);
    else if (screen === "loading") { if (k === KEY.OK) start(); else if (isBack(k)) exitApp(); }
  }
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) previewStop();
    if (document.hidden && screen === "player") { saveProg(); video.pause(); }
  });
  setInterval(function () { if (screen === "home") { $("clock").textContent = hhmm(new Date()); if (!Sync.running) idleStatus(); } }, 30000);

  /* ---------------------------------------------------------
     Limpeza do armazenamento antigo (v1.0 gravava 1 chave por filme)
     --------------------------------------------------------- */
  function cleanupLegacy() {
    try {
      if (store("legacyClean") === 2) return;
      var keys = [];
      for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (/^tm2?:/.test(k) || k === "recent" || k === "recent2" || k === "mylist") keys.push(k); }
      var j = 0;
      (function chunk() {
        var end = Math.min(keys.length, j + 300);
        for (; j < end; j++) try { localStorage.removeItem(keys[j]); } catch (e) {}
        if (j < keys.length) setTimeout(chunk, 50); else store("legacyClean", 2);
      })();
    } catch (e) {}
  }
  function pruneProgress() {                               // evita acumular milhares de chaves de progresso
    try {
      var keys = [], fica = {}, i, k;
      for (i = 0; i < localStorage.length; i++) { k = localStorage.key(i); if (/(^|\/)prog:/.test(k)) keys.push(k); }
      if (keys.length < 1500) return;
      for (i = 0; i < localStorage.length; i++) {             // o que está em "Continuar assistindo", em qualquer perfil, nunca sai
        k = localStorage.key(i);
        if (/(^|\/)recent3$/.test(k)) (store(k) || []).forEach(function (e) { if (e && e.u) fica[k.slice(0, -7) + "prog:" + e.u] = 1; });
      }
      keys.map(function (k) { var v = store(k); return { k: k, ts: v && v.ts || 0 }; })
        .sort(function (a, b) { return a.ts - b.ts; }).slice(0, keys.length - 1200)
        .forEach(function (x) {                                // só neste aparelho: apagar aqui não pode apagar na nuvem nem no celular
          if (!fica[x.k]) { localStorage.removeItem(x.k); if (AC) { delete AC.meta[x.k]; delete AC.dirty[x.k]; } }
        });
      if (AC) acSaveMeta();
    } catch (e) {}
  }

  /* ---------------------------------------------------------
     EM ALTA • SAGAS • GOSTEI • NOVOS EPISÓDIOS • LANÇAMENTOS
     --------------------------------------------------------- */
  var DOW = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
  function dayLabel(iso) {
    var m = String(iso || "").match(/(\d{4})-(\d{2})-(\d{2})/); if (!m) return "";
    var d = new Date(+m[1], +m[2] - 1, +m[3]), t = new Date(); t.setHours(0, 0, 0, 0);
    var diff = Math.round((d - t) / 86400000);
    if (diff === 0) return "Hoje"; if (diff === 1) return "Amanhã";
    return DOW[d.getDay()] + ", " + pad2(d.getDate()) + "/" + pad2(d.getMonth() + 1);
  }
  function tmConv(r) {
    return ((r && r.results) || r && r.parts || []).map(function (x) {
      return [normKey(x.title || x.name), normKey(x.original_title || x.original_name), parseInt(String(x.release_date || x.first_air_date || "").substring(0, 4), 10) || 0, x.release_date || ""];
    });
  }
  function withMap() { return new Promise(function (res) { buildMap(res); }); }
  // 1) Em alta esta semana: tendências do TMDB que EXISTEM no seu servidor (ordem do ranking)
  function computeTop() {
    if (!hasTmdb()) return Promise.resolve();
    return dbGet("kv", "top10").then(function (c) {
      if (c && Date.now() - c.ts < 12 * 3600000) { TOP = c; return; }
      var g = function (p) { return tmGet(p, {}).then(tmConv, function () { return []; }); };
      return Promise.all([g("/trending/movie/week"), g("/trending/tv/week"), g("/movie/popular"), g("/tv/popular")])
        .then(function (r) {
          return withMap().then(function () {
            var mv = matchRecs("movie", r[0].concat(r[2]), {}), tv = matchRecs("series", r[1].concat(r[3]), {}), out = [], seen = {};
            for (var i = 0; out.length < 12 && (i < mv.length || i < tv.length); i++) {
              [mv[i], tv[i]].forEach(function (x) { if (x && !seen[x.key] && out.length < 12) { seen[x.key] = 1; out.push(x); } });
            }
            out.forEach(ensureMeta);
            TOP = { ts: Date.now(), l: out.map(snap) };
            dbPut("kv", "top10", TOP);
            pagesDirty = true; scheduleRebuild();
          });
        });
    });
  }
  // 3) Sagas: partes da coleção do TMDB que estão no seu catálogo, em ordem de lançamento
  function sagaFor(col) {
    return colGet(col.id, true).then(function (c) {
      if (!c || !c.l) throw new Error("sem coleção");
      return c.l.map(function (p) { return [p.k, p.ok, p.y, p.d]; });
    }).then(function (l) {
      return withMap().then(function () {
        var items = [], seen = {};
        l.forEach(function (row) { var m = matchRecs("movie", [row], {}); if (m[0] && !seen[m[0].key]) { seen[m[0].key] = 1; items.push(m[0]); } });
        return { name: col.name.replace(/\s*[-:–]?\s*(Coleção|Collection)\s*$/i, ""), items: items };
      });
    }, function () { return null; });
  }
  // 4) Gostei / Não gostei
  function rateItem(it, v) {
    var was = RATE[it.key] && RATE[it.key].v;
    if (was === v) { delete RATE[it.key]; toast("Avaliação removida"); }
    else { RATE[it.key] = { v: v, ts: Date.now(), s: snap(it) }; toast(v > 0 ? "Você gostou · vamos sugerir parecidos" : "Entendido · não vamos sugerir parecidos"); }
    pstore("ratings", RATE);
    RECS.basis = ""; scheduleRecs(4000);
    if (RATE[it.key] && RATE[it.key].v > 0) noteInterest(it, "like"); else dropInterest(it.key);
    renderDetailBtns();
  }
  function followedSeries() {
    var out = [], seen = {};
    Object.keys(FAV).forEach(function (k) { var f = FAV[k]; if (f.s && f.s.t === "series" && !seen[k]) { seen[k] = 1; var x = unsnap(f.s); if (x) out.push(x); } });
    RECENT.forEach(function (e) { if (e.s && e.s.t === "series" && !seen[e.k] && out.length < 25) { seen[e.k] = 1; var x = unsnap(e.s); if (x) out.push(x); } });
    return out.slice(0, 25);
  }
  // 5) Novos episódios das séries que você acompanha
  function checkNewEps() {
    if (!hasXtream()) return Promise.resolve();
    var list = followedSeries().filter(function (s) { return s.seriesId != null; }), known = pstore("epKnown") || {}, i = 0, changed = false;
    return new Promise(function (res) {
      (function next() {
        if (i >= list.length) { pstore("epKnown", known); pstore("newEp", NEWEP); if (changed) { pagesDirty = true; scheduleRebuild(); } return res(); }
        if (screen === "player") { setTimeout(next, 5000); return; }
        var s = list[i++];
        loadEpisodes(s, null, true).then(function (eps) {
          var n = eps.length; if (!n) return;
          if (known[s.key] == null) known[s.key] = n;                      // 1ª vez: só registra
          else if (n > known[s.key] && NEWEP[s.key] !== n - known[s.key]) { NEWEP[s.key] = n - known[s.key]; changed = true; }
        }).then(function () { setTimeout(next, 700); }, function () { setTimeout(next, 700); });
      })();
    });
  }
  function ackNewEps(s) {                                    // abriu a série: os episódios novos foram "vistos"
    var known = pstore("epKnown") || {};
    known[s.key] = (s.episodes || []).length; pstore("epKnown", known);
    if (NEWEP[s.key]) { delete NEWEP[s.key]; pstore("newEp", NEWEP); pagesDirty = true; }
  }
  // 6) Calendário: próximo episódio (TMDB next_episode_to_air)
  function tmNext(it) {
    return tmIdOf(it).then(function (id) {
      if (!id) return null;
      var k = "nx:" + id;
      return dbGet("tm", k).then(function (c) {
        if (c && Date.now() - c.ts < 12 * 3600000) return c.n;
        return tmGet("/tv/" + id, {}).then(function (r) {
          var x = r && r.next_episode_to_air, n = x ? { d: x.air_date, s: x.season_number, e: x.episode_number, t: x.name || "" } : { d: "" };
          dbPut("tm", k, { ts: Date.now(), n: n });
          return n;
        }, function () { return null; });
      });
    }, function () { return null; });
  }
  function checkUpcoming() {
    var list = followedSeries(), out = [], i = 0, today = new Date().toISOString().substring(0, 10);
    return new Promise(function (res) {
      (function next() {
        if (i >= list.length) {
          out.sort(function (a, b) { return a.d < b.d ? -1 : 1; });
          UPC = out; pstore("upc", { ts: Date.now(), l: out }); pagesDirty = true; scheduleRebuild();
          return res();
        }
        var s = list[i++];
        tmNext(s).then(function (n) {
          if (n && n.d && n.d >= today) out.push({ s: snap(s), d: n.d, se: n.s, ep: n.e, t: n.t });
          setTimeout(next, 300);
        }, function () { setTimeout(next, 300); });
      })();
    });
  }
  // tarefas em segundo plano depois que o app abre (pausam durante o vídeo)
  var bgT = null;
  function scheduleBg(delay) {
    clearTimeout(bgT);
    bgT = setTimeout(function () {
      if (screen === "player" || Date.now() - lastKey < 3000) { scheduleBg(8000); return; }
      var ts = pstore("bgTs") || {}, now = Date.now();
      function ok() {}
      computeColl(false).then(null, ok).then(function () { return computeTop(); }).then(null, ok).then(function () {
        if (now - (ts.ne || 0) > 6 * 3600000) { ts.ne = now; pstore("bgTs", ts); return checkNewEps(); }
      }).then(null, ok).then(function () {
        if (hasTmdb() && now - (ts.up || 0) > 12 * 3600000) { ts.up = now; pstore("bgTs", ts); return checkUpcoming(); }
      }).then(null, ok).then(function () { scheduleBg(30 * 60000); });
    }, delay);
  }

  /* ---------------------------------------------------------
     COLEÇÕES — sagas de filmes, como nos streamings: cada fileira é uma
     coleção oficial do TMDB (todos os filmes da saga, em ordem de lançamento)
     com os filmes que EXISTEM no seu catálogo. O casamento é pelo id do TMDB
     que o servidor manda, pelo nome, ou pelo nome da saga + ano.
     Mais o Especial de Natal (nome do título ou da categoria).
     --------------------------------------------------------- */
  var NATAL = {
    cat: /\bnatal|christmas/,
    re: /\bnatal(in[oa]s?)?\b|christmas|\bxmas\b|\bgrinch\b|papai noel|santa claus|esqueceram de mim|home alone|polar express|expresso polar|\bklaus\b|um duende em nova york|simplesmente amor|love actually|o amor nao tira ferias|milagre na rua 34|miracle on 34th/
  };
  // n = nome da fileira · ids = coleções do TMDB · q = palavras que a coleção precisa ter (confere o id;
  // se falhar, procura a coleção por elas) · re = nome da saga no seu catálogo (casamento por nome + ano)
  var SAGAS = [
    // as 7 primeiras ficam sempre no topo, nesta ordem
    { n: "Vingadores", ids: [86311], q: ["avengers"], re: /vingadores|avengers/ },
    { n: "Homem-Aranha", ids: [556, 125574, 531241, 573436], q: ["spider man"], re: /homem[- ]?aranha|spider[- ]?man|aranhaverso|spider[- ]?verse/ },
    { n: "Harry Potter", ids: [1241], q: ["harry potter"], re: /harry potter/ },
    { n: "O Senhor dos Anéis", ids: [119], q: ["lord of the rings"], re: /senhor dos aneis|lord of the rings/ },
    { n: "O Hobbit", ids: [121938], q: ["hobbit"], re: /\bhobbit\b/ },
    { n: "Velozes e Furiosos", ids: [9485], q: ["fast furious"], re: /velozes|furiosos|fast (and|&|e) (the )?furious|\bfast (five|x)\b|\bfurious [0-9]|hobbs/ },
    { n: "As Crônicas de Nárnia", ids: [420], q: ["narnia"], re: /narnia/ },
    // as outras: as mais completas no seu catálogo aparecem primeiro
    { n: "Star Wars", ids: [10], q: ["star wars"], re: /star wars|guerra nas estrelas/ },
    { n: "Animais Fantásticos", ids: [435259], q: ["fantastic beasts"], re: /animais fantasticos|fantastic beasts/ },
    { n: "Jurassic Park e Jurassic World", ids: [328], q: ["jurassic"], re: /jurassic|parque dos dinossauros/ },
    { n: "Missão: Impossível", ids: [87359], q: ["mission impossible"], re: /missao[: -]+impossivel|mission[: -]+impossible/ },
    { n: "007 · James Bond", ids: [645], q: ["james bond", "007"], re: /\b007\b|james bond/ },
    { n: "Piratas do Caribe", ids: [295], q: ["pirates of the caribbean"], re: /piratas do caribe|pirates of the caribbean/ },
    { n: "Jogos Vorazes", ids: [131635], q: ["hunger games"], re: /jogos vorazes|hunger games/ },
    { n: "Crepúsculo", ids: [33514], q: ["twilight"], re: /crepusculo|twilight/ },
    { n: "Homem de Ferro", ids: [131292], q: ["iron man"], re: /homem de ferro|iron man/ },
    { n: "Capitão América", ids: [131295], q: ["captain america"], re: /capitao america|captain america/ },
    { n: "Thor", ids: [131296], q: ["thor"], re: /\bthor\b/ },
    { n: "Guardiões da Galáxia", ids: [284433], q: ["guardians of the galaxy"], re: /guardioes da galaxia|guardians of the galaxy/ },
    { n: "Pantera Negra", ids: [529892], q: ["black panther"], re: /pantera negra|black panther/ },
    { n: "Doutor Estranho", ids: [618529], q: ["doctor strange"], re: /doutor estranho|doctor strange/ },
    { n: "Homem-Formiga", ids: [422834], q: ["ant man"], re: /homem[- ]formiga|ant[- ]man/ },
    { n: "Deadpool", ids: [448150], q: ["deadpool"], re: /deadpool/ },
    { n: "X-Men", ids: [748], q: ["x men"], re: /x[- ]men/ },
    { n: "Wolverine", ids: [453993], q: ["wolverine", "logan"], re: /wolverine|^logan\b(?! lucky)/ },
    { n: "Venom", ids: [558216], q: ["venom"], re: /\bvenom\b/ },
    { n: "Batman: O Cavaleiro das Trevas", ids: [263], q: ["dark knight"], re: /batman|cavaleiro das trevas|dark knight/ },
    { n: "Mulher-Maravilha", ids: [468552], q: ["wonder woman"], re: /mulher[- ]maravilha|wonder woman/ },
    { n: "Aquaman", ids: [573693], q: ["aquaman"], re: /aquaman/ },
    { n: "Coringa", ids: [], q: ["joker"], re: /\bcoringa\b|\bjoker\b/ },
    { n: "Matrix", ids: [2344], q: ["matrix"], re: /\bmatrix\b/ },
    { n: "John Wick", ids: [404609], q: ["john wick"], re: /john wick/ },
    { n: "Transformers", ids: [8650], q: ["transformers"], re: /transformers|bumblebee/ },
    { n: "Duna", ids: [726871], q: ["dune"], re: /\bduna\b|\bdune\b/ },
    { n: "Avatar", ids: [87096], q: ["avatar"], re: /\bavatar\b/ },
    { n: "Planeta dos Macacos", ids: [173710], q: ["planet of the apes", "apes"], re: /planeta dos macacos|planet of the apes/ },
    { n: "Alien", ids: [8091], q: ["alien"], re: /\balien\b|\baliens\b|prometheus/ },
    { n: "Predador", ids: [399], q: ["predator"], re: /predador|predator/ },
    { n: "O Exterminador do Futuro", ids: [528], q: ["terminator"], re: /exterminador do futuro|terminator/ },
    { n: "De Volta para o Futuro", ids: [264], q: ["back to the future"], re: /de volta para o futuro|back to the future/ },
    { n: "Indiana Jones", ids: [84], q: ["indiana jones"], re: /indiana jones|cacadores da arca perdida|raiders of the lost ark/ },
    { n: "O Poderoso Chefão", ids: [230], q: ["godfather"], re: /poderoso chefao|godfather/ },
    { n: "Rocky", ids: [1575], q: ["rocky"], re: /\brocky\b/ },
    { n: "Creed", ids: [553717], q: ["creed"], re: /\bcreed\b/ },
    { n: "Rambo", ids: [5039], q: ["rambo"], re: /rambo/ },
    { n: "Duro de Matar", ids: [1570], q: ["die hard"], re: /duro de matar|die hard/ },
    { n: "Máquina Mortífera", ids: [945], q: ["lethal weapon"], re: /maquina mortifera|lethal weapon/ },
    { n: "Mad Max", ids: [8945], q: ["mad max"], re: /mad max|\bfuriosa\b/ },
    { n: "Os Mercenários", ids: [126125], q: ["expendables"], re: /os mercenarios|expendables/ },
    { n: "Busca Implacável", ids: [135483], q: ["taken"], re: /busca implacavel|^taken\b/ },
    { n: "Bad Boys", ids: [14890], q: ["bad boys"], re: /bad boys/ },
    { n: "Kingsman", ids: [391860], q: ["kingsman"], re: /kingsman/ },
    { n: "O Protetor", ids: [523855], q: ["equalizer"], re: /o protetor|equalizer/ },
    { n: "Bourne", ids: [31562], q: ["bourne"], re: /bourne/ },
    { n: "Truque de Mestre", ids: [382685], q: ["now you see me"], re: /truque de mestre|now you see me/ },
    { n: "Onze Homens e um Segredo", ids: [304], q: ["ocean"], re: /homens e um segredo|oito mulheres e um segredo|ocean.?s (eleven|twelve|thirteen|8)/ },
    { n: "Sherlock Holmes", ids: [102322], q: ["sherlock holmes"], re: /sherlock holmes/ },
    { n: "A Hora do Rush", ids: [90863], q: ["rush hour"], re: /hora do rush|rush hour/ },
    { n: "Homens de Preto", ids: [86055], q: ["men in black"], re: /homens de preto|men in black|\bmib\b/ },
    { n: "Caça-Fantasmas", ids: [2980], q: ["ghostbusters"], re: /caca[- ]?fantasmas|ghostbusters/ },
    { n: "Jumanji", ids: [495527], q: ["jumanji"], re: /jumanji/ },
    { n: "Karatê Kid", ids: [8580], q: ["karate kid"], re: /karate kid/ },
    { n: "Uma Noite no Museu", ids: [85861], q: ["night at the museum"], re: /uma noite no museu|night at the museum/ },
    { n: "Se Beber, Não Case!", ids: [86119], q: ["hangover"], re: /se beber,? nao case|hangover/ },
    { n: "Esqueceram de Mim", ids: [9888], q: ["home alone"], re: /esqueceram de mim|home alone/ },
    { n: "Maze Runner", ids: [295130], q: ["maze runner"], re: /maze runner/ },
    { n: "Divergente", ids: [283579], q: ["divergent"], re: /divergente|insurgente|convergente|divergent|insurgent|allegiant/ },
    { n: "Percy Jackson", ids: [179919], q: ["percy jackson"], re: /percy jackson/ },
    { n: "Cinquenta Tons", ids: [344830], q: ["fifty shades"], re: /cinquenta tons|fifty shades/ },
    { n: "Invocação do Mal", ids: [313086], q: ["conjuring"], re: /invocacao do mal|conjuring/ },
    { n: "Annabelle", ids: [402074], q: ["annabelle"], re: /annabelle/ },
    { n: "A Freira", ids: [], q: ["the nun"], re: /\ba freira\b|\bthe nun\b/ },
    { n: "It: A Coisa", ids: [477208], q: ["it"], re: /^it\b|\bit[: -]+(a coisa|capitulo|chapter)/ },
    { n: "Sobrenatural", ids: [228446], q: ["insidious"], re: /sobrenatural|insidious/ },
    { n: "Jogos Mortais", ids: [656], q: ["saw"], re: /jogos mortais|^saw\b/ },
    { n: "Pânico", ids: [2602], q: ["scream"], re: /\bpanico\b|\bscream\b/ },
    { n: "Premonição", ids: [8864], q: ["final destination"], re: /premonicao|final destination/ },
    { n: "Uma Noite de Crime", ids: [256322], q: ["purge"], re: /uma noite de crime|the purge/ },
    { n: "Atividade Paranormal", ids: [41437], q: ["paranormal activity"], re: /atividade paranormal|paranormal activity/ },
    { n: "Anjos da Noite", ids: [2326], q: ["underworld"], re: /anjos da noite|underworld/ },
    { n: "Resident Evil", ids: [17255], q: ["resident evil"], re: /resident evil/ },
    { n: "Halloween", ids: [], q: ["halloween"], re: /halloween/ },
    { n: "Sexta-Feira 13", ids: [], q: ["friday the 13th"], re: /sexta[- ]feira 13|friday the 13th/ },
    { n: "A Hora do Pesadelo", ids: [], q: ["nightmare on elm street"], re: /hora do pesadelo|nightmare on elm street/ },
    { n: "Kill Bill", ids: [2883], q: ["kill bill"], re: /kill bill/ },
    { n: "300", ids: [125570], q: ["300"], re: /^300\b/ },
    { n: "Gladiador", ids: [], q: ["gladiator"], re: /gladiador|gladiator/ },
    { n: "Top Gun", ids: [], q: ["top gun"], re: /top gun/ },
    { n: "Toy Story", ids: [10194], q: ["toy story"], re: /toy story/ },
    { n: "Shrek", ids: [2150], q: ["shrek"], re: /\bshrek\b/ },
    { n: "Gato de Botas", ids: [], q: ["puss in boots"], re: /gato de botas|puss in boots/ },
    { n: "Meu Malvado Favorito", ids: [86066], q: ["despicable me"], re: /meu malvado favorito|despicable me/ },
    { n: "Minions", ids: [544669], q: ["minions"], re: /\bminions?\b/ },
    { n: "A Era do Gelo", ids: [8354], q: ["ice age"], re: /era do gelo|ice age/ },
    { n: "Madagascar", ids: [14740], q: ["madagascar"], re: /madagascar/ },
    { n: "Kung Fu Panda", ids: [77816], q: ["kung fu panda"], re: /kung fu panda/ },
    { n: "Como Treinar o Seu Dragão", ids: [89137], q: ["how to train your dragon"], re: /como treinar o seu dragao|how to train your dragon/ },
    { n: "Frozen", ids: [386382], q: ["frozen"], re: /\bfrozen\b/ },
    { n: "Procurando Nemo e Dory", ids: [137697], q: ["finding"], re: /procurando (nemo|dory)|finding (nemo|dory)/ },
    { n: "Carros", ids: [87118], q: ["cars"], re: /^carros\b|^cars\b/ },
    { n: "Os Incríveis", ids: [468222], q: ["incredibles"], re: /os incriveis|incredibles/ },
    { n: "Divertida Mente", ids: [], q: ["inside out"], re: /divertida mente|inside out/ },
    { n: "Moana", ids: [], q: ["moana"], re: /\bmoana\b/ },
    { n: "Zootopia", ids: [], q: ["zootopia", "zootropolis"], re: /zootopia|zootropolis/ },
    { n: "Detona Ralph", ids: [], q: ["wreck it ralph", "ralph"], re: /detona ralph|wreck.?it ralph|ralph breaks/ },
    { n: "Hotel Transilvânia", ids: [185103], q: ["hotel transylvania"], re: /hotel transilvania|hotel transylvania/ },
    { n: "Trolls", ids: [], q: ["trolls"], re: /\btrolls\b/ },
    { n: "O Rei Leão", ids: [94032], q: ["lion king"], re: /rei leao|lion king|\bmufasa\b/ },
    { n: "Malévola", ids: [], q: ["maleficent"], re: /malevola|maleficent/ },
    { n: "Sonic", ids: [720879], q: ["sonic"], re: /\bsonic\b/ },
    { n: "Mamma Mia!", ids: [], q: ["mamma mia"], re: /mamma mia/ },
    { n: "Tropa de Elite", ids: [], q: ["elite squad", "tropa de elite"], re: /tropa de elite|elite squad/ },
    { n: "Minha Mãe é uma Peça", ids: [], q: ["my mom is a character", "minha mae e uma peca"], re: /minha mae e uma peca/ }
  ];
  var SAGA_TOP = 7;
  var SAGA_ANY = new RegExp(SAGAS.map(function (s) { return "(?:" + s.re.source + ")"; }).join("|"));
  var COLL = { ts: 0, basis: "", rows: [] }, collRunning = false, COLL_ST = { phase: "", at: 0, todo: 0, done: 0, stot: 0, sdone: 0 };
  function collKey() { return "coll" + (PROF.kids ? ":k" : ""); }
  function collBasis() { return "v3|" + ((CAT && CAT.ts) || 0) + "|" + (PROF.kids ? 1 : 0); }
  function natalSeason() { var d = new Date(), m = d.getMonth(), day = d.getDate(); return (m === 10 && day >= 15) || m === 11 || (m === 0 && day <= 6); }
  function gentle(ms) {                                     // pausa entre pedidos; espera o vídeo terminar
    return new Promise(function (res) { (function w() { if (screen === "player") setTimeout(w, 5000); else setTimeout(res, ms || 250); })(); });
  }
  function dedupe(entries, byYear) {
    var seen = {}, out = [];
    entries.forEach(function (e) {
      var k = e.t + ":" + (e.k || normKey(e.o.n)) + ":" + (e.o.y || "");
      if (!seen[k]) { seen[k] = 1; out.push(e); }
    });
    if (byYear) out.sort(function (a, b) { return ((a.o.y || 9999) - (b.o.y || 9999)) || (a.n < b.n ? -1 : a.n > b.n ? 1 : 0); });
    return out;
  }
  function eSnap(e) { return { t: e.t, c: e.c, o: e.o }; }

  // ---- coleções do TMDB (guardadas 30 dias) ----
  var COL_TTL = 30 * 86400000;
  function byDate(a, b) { var x = a.d || "9999", y = b.d || "9999"; return x < y ? -1 : x > y ? 1 : 0; }
  function colConv(r) {
    var l = ((r && r.parts) || []).map(function (x) {
      return { k: normKey(x.title || ""), ok: normKey(x.original_title || ""), y: parseInt(String(x.release_date || "").substring(0, 4), 10) || 0, d: x.release_date || "", id: x.id || 0 };
    });
    l.sort(byDate);
    return { nm: (r && r.name) || "", l: l };
  }
  // a coleção é a esperada? o nome ou os títulos dos filmes têm todas as palavras de uma das opções de q
  function colOk(c, qs) {
    var txt = " " + normKey(c.nm) + " " + c.l.map(function (p) { return p.k + " " + p.ok; }).join(" ") + " ";
    return qs.some(function (q) { return q.split(" ").every(function (w) { return txt.indexOf(" " + w + " ") >= 0; }); });
  }
  function colGet(id, fetch) {
    var k = "col2:" + id;
    return dbGet("tm", k).then(null, function () { return null; }).then(function (c) {
      if (c && c.l && (!fetch || Date.now() - c.ts < COL_TTL)) return c;
      if (!fetch) return null;
      return gentle(40).then(function () { return withTimeout(tmGet("/collection/" + id, {}), 20000); }).then(function (r) {
        var n = colConv(r); n.ts = Date.now(); n.id = id; dbPut("tm", k, n); return n;
      }, function (e) {
        if (/HTTP 404/.test(String(e && e.message))) { var z = { ts: Date.now(), id: id, nm: "", l: [] }; dbPut("tm", k, z); return z; }   // id que não existe
        return c && c.l ? c : null;
      });
    });
  }
  // id da coleção pelo nome (quando o id da lista não serve)
  function colSearch(qs, fetch) {
    var k = "colq:" + qs[0];
    return dbGet("tm", k).then(null, function () { return null; }).then(function (c) {
      if (c && (!fetch || Date.now() - c.ts < COL_TTL)) return c.id;
      if (!fetch) return 0;
      var i = 0;
      function next() {
        if (i >= qs.length) return 0;
        var q = qs[i++], ws = q.split(" ");
        return gentle(40).then(function () { return withTimeout(tmGet("/search/collection", { query: q, language: "en-US" }), 20000); }).then(function (r) {
          var hit = 0;
          ((r && r.results) || []).some(function (x) {
            var t = " " + normKey((x.original_name || "") + " " + (x.name || "")) + " ";
            if (ws.every(function (w) { return t.indexOf(" " + w + " ") >= 0; })) { hit = x.id; return true; }
            return false;
          });
          return hit || next();
        });
      }
      return next().then(function (id) { dbPut("tm", k, { ts: Date.now(), id: id }); return id; }, function () { return c ? c.id : 0; });
    });
  }
  // filmes de cada saga (em ordem de lançamento) + mapas para casar com o catálogo
  function loadSagas(fetch) {
    var parts = SAGAS.map(function () { return []; }), stamp = [], i = 0;
    if (!hasTmdb()) return Promise.resolve(sagaMap(parts, "none"));
    COLL_ST.stot = SAGAS.length; COLL_ST.sdone = 0;
    function one(si) {
      var s = SAGAS[si], got = [];
      function take(c, trusted) { if (c && c.l && c.l.length && (trusted || colOk(c, s.q))) { got.push(c); return true; } return false; }
      var chain = Promise.resolve();
      (s.ids || []).forEach(function (id) { chain = chain.then(function () { return colGet(id, fetch).then(function (c) { take(c, false); }); }); });
      return chain.then(function () {
        if (got.length) return;
        return colSearch(s.q, fetch).then(function (id) { if (id) return colGet(id, fetch).then(function (c) { take(c, true); }); });
      }).then(function () {
        var all = [], seen = {};
        got.forEach(function (c) {
          stamp.push(c.id + "@" + c.ts);
          c.l.forEach(function (p) { var kk = p.id || p.k + p.y; if (!seen[kk]) { seen[kk] = 1; all.push(p); } });
        });
        parts[si] = all.sort(byDate);
      });
    }
    var done = 0;
    function worker() {                                     // 4 sagas ao mesmo tempo
      if (i >= SAGAS.length) return Promise.resolve();
      var si = i++;
      return one(si).then(null, function () {}).then(function () { COLL_ST.sdone = ++done; return worker(); });
    }
    return Promise.all([worker(), worker(), worker(), worker()]).then(function () {
      stamp.sort();
      COLL_ST.tm = parts.filter(function (l) { return l.length; }).length;
      return sagaMap(parts, stamp.join(",") || "none");
    });
  }
  // palavras do título sem "e/de/o/the…": "Velozes e Furiosos 6" = "Velozes & Furiosos 6"
  var STOPW = { e: 1, a: 1, o: 1, as: 1, os: 1, de: 1, da: 1, do: 1, das: 1, dos: 1, the: 1, of: 1, and: 1, um: 1, uma: 1, no: 1, na: 1, em: 1 };
  function toks(k) { var o = {}; String(k || "").split(" ").forEach(function (w) { if (w && !STOPW[w]) o[w] = 1; }); return o; }
  function tkey(t) { return Object.keys(t).sort().join(" "); }
  // parecença entre dois títulos (0–1); um número do filme da saga que falta no título derruba
  function tsim(it, pt) {
    var n = 0, u = 0, w;
    for (w in pt) if (pt.hasOwnProperty(w)) { u++; if (it[w]) n++; else if (/^\d+$/.test(w)) return 0; }
    for (w in it) if (it.hasOwnProperty(w) && !pt[w]) u++;
    return u ? n / u : 0;
  }
  function uniqIdx(P, f) { var r = -1; for (var i = 0; i < P.length; i++) if (f(P[i])) { if (r === -1) r = i; else return -2; } return r; }
  // qual filme da saga é este título: mesmo nome (sem e/de/o) → mesmo ano → ano ±1 → nome parecido
  function partOf(P, y, tk) {
    var sk = tkey(tk), i, r;
    for (i = 0; i < P.length; i++) if ((P[i].sk === sk || P[i].sko === sk) && (!y || !P[i].y || Math.abs(P[i].y - y) <= 1)) return i;
    if (y) {
      r = uniqIdx(P, function (p) { return p.y === y; }); if (r >= 0) return r;
      if (r === -1) { r = uniqIdx(P, function (p) { return p.y && Math.abs(p.y - y) === 1; }); if (r >= 0) return r; }
    }
    var best = -1, bs = 0, tie = false;
    for (i = 0; i < P.length; i++) {
      var sc = Math.max(tsim(tk, P[i].tk), tsim(tk, P[i].tko));
      if (sc > bs + 0.001) { best = i; bs = sc; tie = false; } else if (Math.abs(sc - bs) <= 0.001 && sc > 0) tie = true;
    }
    return bs >= 0.7 && !tie ? best : -1;
  }
  function sagaMap(parts, stamp) {
    var map = {}, idmap = {};
    parts.forEach(function (l, si) {
      l.forEach(function (p, pi) {
        p.tk = toks(p.k); p.tko = toks(p.ok); p.sk = tkey(p.tk); p.sko = tkey(p.tko);
        var v = [si, pi];
        if (p.id) (idmap[p.id] || (idmap[p.id] = [])).push(v);
        if (p.k) (map[p.k] || (map[p.k] = [])).push(v);
        if (p.ok && p.ok !== p.k) (map[p.ok] || (map[p.ok] = [])).push(v);
      });
    });
    return { stamp: stamp, parts: parts, map: map, idmap: idmap };
  }
  // em qual saga (e qual filme dela) este título está: id do TMDB → nome → nome da saga + ano
  function sagaHits(o, n, key, D) {
    var v, out = [], y = o.y || 0, si, pi;
    if (o.t && (v = D.idmap[o.t])) return v;
    if (key && (v = D.map[key])) {
      for (var h = 0; h < v.length; h++) { var p = D.parts[v[h][0]][v[h][1]]; if (!y || !p.y || Math.abs(p.y - y) <= 1) out.push(v[h]); }
      if (out.length) return out;
    }
    if (!SAGA_ANY.test(n)) return out;
    var tk = null;
    for (si = 0; si < SAGAS.length; si++) {
      if (!SAGAS[si].re.test(n)) continue;
      var P = D.parts[si];
      if (!P.length) { out.push([si, -1]); continue; }      // sem dados do TMDB: entra pela ordem do ano
      pi = partOf(P, y, tk || (tk = toks(key || normKey(o.n))));
      if (pi >= 0) out.push([si, pi]);
    }
    return out;
  }

  /* Registro das coleções: o que cada categoria rendeu fica salvo na TV.
     Na atualização só as categorias que mudaram são lidas de novo; o resto vem do registro. */
  var COLL_LOG_V = 3;
  function collLogKey() { return "collLog" + (PROF.kids ? ":k" : ""); }
  function catSig(t, c) { var e = catEntry(t, c); return e ? (e.h ? "h" + e.h : "t" + (e.ts || 0)) + ":" + (e.n || 0) : ""; }
  function readCat(t, c, cb, tries) {
    var m = MEM[ck(t, c)];
    if (m) return cb(m.items.map(function (x) { return x._o; }), null);
    dbGet("cat", ck(t, c)).then(function (rec) {
      if (!rec || !rec.j) {
        var ce = catEntry(t, c);
        if (ce && ce.n > 0 && (tries || 0) < 2) return setTimeout(function () { readCat(t, c, cb, (tries || 0) + 1); }, 400);
        if (ce && ce.n > 0) {
          // a categoria não ficou guardada na TV (pouco espaço): baixa do servidor, como ao abrir a categoria
          COLL_ST.dl = (COLL_ST.dl || 0) + 1;
          return withTimeout(loadCat(t, c), 120000).then(function (items) { cb(items.map(function (x) { return x._o; }), null); }, function () { cb(null); });
        }
        return cb(null);
      }
      var arr, keys = null;
      try { arr = JSON.parse(rec.j); } catch (e) { return cb(null); }
      if (rec.x) { try { keys = JSON.parse(rec.x); } catch (e) { keys = null; } }
      cb(arr, keys && keys.length === arr.length ? keys : null);
    }, function () { cb(null); });
  }
  // o que UMA categoria rende: n = Natal, s = {saga: [[filme da saga, título]]}
  function scanOne(t, c, arr, keys, D) {
    var cn = norm(CATNAME[t + ":" + c] || ""), catNatal = NATAL.cat.test(cn), isMv = t === "movie", nat = [], sg = {};
    for (var j = 0; j < arr.length; j++) {
      var o = arr[j]; if (!o) continue;
      var kk = keys && keys[j], n = kk ? kk[0] : norm(o.n), e = { t: t, c: c, o: o };
      if (catNatal || NATAL.re.test(n)) nat.push(e);
      if (!isMv) continue;
      var hits = sagaHits(o, n, kk ? kk[1] : normKey(o.n), D);
      for (var h = 0; h < hits.length; h++) (sg[hits[h][0]] || (sg[hits[h][0]] = [])).push([hits[h][1], e]);
    }
    for (var s in sg) if (sg.hasOwnProperty(s)) sg[s] = sg[s].slice(0, 80);
    return { n: nat.slice(0, 80), s: sg };
  }
  // passa pelas categorias; só lê de novo as que mudaram (ou se as sagas do TMDB mudaram)
  function scanCats(LOG, D, force, onStep) {
    var jobs = [], seen = {}, changed = false;
    ["movie", "series"].forEach(function (t) { (CAT.cats[t] || []).forEach(function (c) { if (c.n !== 0 && catOk(t, c.id)) jobs.push([t, c.id]); }); });
    var todo = jobs.filter(function (j) {
      var k = ck(j[0], j[1]), e = LOG.cats[k]; seen[k] = 1;
      return force || !e || e.s !== catSig(j[0], j[1]) || e.d !== D.stamp;
    });
    for (var k in LOG.cats) if (LOG.cats.hasOwnProperty(k) && !seen[k]) { delete LOG.cats[k]; changed = true; }
    COLL_ST.todo = todo.length; COLL_ST.done = 0;
    if (!todo.length) { if (changed) dbPut("kv", collLogKey(), LOG); return Promise.resolve(changed); }
    COLL_ST.phase = "scan";
    var i = 0, lastSave = Date.now();
    return new Promise(function (res) {
      function next() {
        if (i >= todo.length) { LOG.ts = Date.now(); dbPut("kv", collLogKey(), LOG); return res(true); }
        var t = todo[i][0], c = todo[i][1]; i++;
        readCat(t, c, function (arr, keys) {
          if (arr) LOG.cats[ck(t, c)] = { s: catSig(t, c), d: D.stamp, r: scanOne(t, c, arr, keys, D) };
          else COLL_ST.fail = (COLL_ST.fail || 0) + 1;
          COLL_ST.done = i;
          if (Date.now() - lastSave > 10000) { lastSave = Date.now(); dbPut("kv", collLogKey(), LOG); if (onStep) onStep(); }   // salva o andamento
          setTimeout(function () { idleWait(next); }, 0);
        });
      }
      idleWait(next);
    });
  }
  // versão preferida quando o mesmo filme está em mais de uma categoria: dublado/dual, depois 4K
  function qScore(e) { var q = (e.o.q || "") + (CATQ[e.t + ":" + e.c] || ""); return (/[D2]/.test(q) ? 2 : 0) + (/4/.test(q) ? 1 : 0); }
  // junta o registro de todas as categorias nas fileiras da aba Coleções
  function publishLog(LOG, D) {
    var nat = [], hits = SAGAS.map(function () { return []; }), k, x;
    for (k in LOG.cats) if (LOG.cats.hasOwnProperty(k)) {
      var ce = LOG.cats[k];
      if (!ce.r || ce.d !== D.stamp) continue;
      nat = nat.concat(ce.r.n || []);
      for (x in ce.r.s) if (ce.r.s.hasOwnProperty(x) && hits[+x]) hits[+x] = hits[+x].concat(ce.r.s[x]);
    }
    var rows = [], today = new Date().toISOString().substring(0, 10);
    var nl = dedupe(nat, true);
    if (nl.length >= 2) rows.push({ t: "Especial de Natal", g: "natal", l: nl.slice(0, 40).map(eSnap) });
    var sag = [];
    SAGAS.forEach(function (s, si) {
      var P = D.parts[si] || [], H = hits[si], l, ord;
      if (P.length) {
        var best = {};
        H.forEach(function (h) { if (h[0] < 0 || !P[h[0]]) return; var b = best[h[0]]; if (!b || qScore(h[1]) > qScore(b)) best[h[0]] = h[1]; });
        ord = Object.keys(best).map(Number).sort(function (a, b) { return a - b; });
        l = ord.map(function (pi) { return best[pi]; });
        ord = ord.map(function (pi) { return pi + 1; });
      } else {
        l = dedupe(H.map(function (h) { return h[1]; }), true);
        ord = l.map(function (e, i) { return i + 1; });
      }
      if (l.length < 2) return;
      var tot = P.filter(function (p) { return p.d && p.d <= today; }).length;
      sag.push({ t: s.n, g: "saga", si: si, tot: Math.max(tot, l.length), p: ord.slice(0, 40), l: l.slice(0, 40).map(eSnap) });
    });
    var top = sag.filter(function (r) { return r.si < SAGA_TOP; }), rest = sag.filter(function (r) { return r.si >= SAGA_TOP; });
    rest.sort(function (a, b) { return (b.l.length - a.l.length) || (a.si - b.si); });
    var nc = 0; for (k in LOG.cats) if (LOG.cats.hasOwnProperty(k) && LOG.cats[k].d === D.stamp) nc++;
    COLL = { ts: Date.now(), basis: collBasis(), rows: rows.concat(top, rest), info: { sg: sag.length, tm: COLL_ST.tm || 0, of: SAGAS.length, cats: nc, fail: COLL_ST.fail || 0 } };
    dbPut("kv", collKey(), COLL);
    pagesDirty = true; scheduleRebuild();
  }
  function computeColl(force) {
    if (collRunning || !CAT || !CAT.ts) return Promise.resolve();
    if (!force && COLL.basis === collBasis() && Date.now() - COLL.ts < 3 * 86400000) return Promise.resolve();
    collRunning = true; COLL_ST.phase = "idx"; COLL_ST.at = Date.now(); COLL_ST.todo = COLL_ST.done = 0; COLL_ST.stot = COLL_ST.sdone = 0; COLL_ST.fail = 0; COLL_ST.dl = 0;
    var LOG, D;
    return dbGet("kv", collLogKey()).then(function (l) {
      LOG = l && l.v === COLL_LOG_V && l.cats ? l : { v: COLL_LOG_V, ts: 0, cats: {} };
      COLL_ST.phase = "tmdb";
      return loadSagas(true);                               // do cache; baixa só o que falta ou venceu (1x por mês)
    }).then(function (d) {
      D = d;
      return scanCats(LOG, D, force, function () { publishLog(LOG, D); });
    }).then(function (changed) {
      if (changed || !COLL.rows.length || COLL.basis !== collBasis()) publishLog(LOG, D);
    }).then(function () { collRunning = false; COLL_ST.phase = "done"; }, function () { collRunning = false; COLL_ST.phase = "done"; });
  }
  function collRows() {
    var out = { natal: null, sagas: [] };
    (COLL.rows || []).forEach(function (r) {
      if (r.g !== "natal" && r.g !== "saga") return;
      var l = [];
      r.l.forEach(function (s, i) { var x = unsnap(s); if (x && catOk(x.type, x.cat)) { x._ord = r.p ? r.p[i] : i + 1; l.push(x); } });
      if (r.g === "natal") { if (l.length >= 2) out.natal = l; }
      else if (l.length >= 2) out.sagas.push({ t: r.t, l: l, sub: r.tot > l.length ? l.length + " de " + r.tot + " filmes" : l.length + " filmes" });
    });
    return out;
  }

  /* ---------------------------------------------------------
     FAXINA — filme ou canal que falha 2 vezes (com pelo menos 10 min
     entre elas, depois das tentativas automáticas e com a lista em dia)
     some das categorias e da busca por 30 dias. Série, Minha Lista e
     "Continuar assistindo" nunca são escondidos.
     Fica em Minha Lista › Escondidos; se voltar a tocar, volta sozinho.
     --------------------------------------------------------- */
  var BAD = store("badItems") || {}, BADV = 0, BADN = 0;
  function badCount() {
    var n = 0, now = Date.now(), ch = false;
    for (var k in BAD) if (BAD.hasOwnProperty(k)) {         // série não entra: um episódio que falha não esconde a série inteira
      if (now - BAD[k].ts > 30 * 86400000 || k.indexOf("series:") === 0) { delete BAD[k]; ch = true; } else if (BAD[k].n >= 2) n++;
    }
    if (ch) store("badItems", BAD);
    BADN = n;
  }
  badCount();
  function isBad(it) { var b = it && BAD[it.key]; return !!(b && b.n >= 2); }
  function markBad(it) {
    if (!it || !it.key || it.type === "mood" || it.type === "series") return;
    var b = BAD[it.key] || { n: 0, ts: 0 }, now = Date.now();
    if (!b.n || now - b.ts > 10 * 60000) b.n++;              // tentativas seguidas contam como uma
    b.ts = now; b.s = snap(it); BAD[it.key] = b; store("badItems", BAD);
    if (b.n === 2) {
      badCount(); BADV++; pagesDirty = true;
      toast("Não abriu de novo: escondido da lista (fica em Minha Lista › Escondidos)");
    }
  }
  function clearBad(it) {
    if (!it || !BAD[it.key]) return;
    var was = BAD[it.key].n >= 2;
    delete BAD[it.key]; store("badItems", BAD);
    if (was) { badCount(); BADV++; pagesDirty = true; scheduleRebuild(); }
  }
  function badItems() {
    var l = [];
    for (var k in BAD) if (BAD.hasOwnProperty(k) && BAD[k].n >= 2) { var x = unsnap(BAD[k].s); if (x) l.push(x); }
    return l;
  }

  /* ---------------------------------------------------------
     RETROSPECTIVA — tempo assistido por perfil, mês e aparelho.
     Cada aparelho grava a própria chave (stats:AAAA-MM:aparelho), então
     a nuvem junta TV, Samsung e celular sem conflito.
     --------------------------------------------------------- */
  var DEV = (function () {
    var d = store("devId");
    if (!d || !/^[a-z0-9]{6,12}$/.test(d)) {
      d = ""; for (var i = 0; i < 8; i++) d += "abcdefghijklmnopqrstuvwxyz0123456789".charAt(Math.floor(Math.random() * 36));
      store("devId", d);
    }
    return d;
  })();
  var MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
  var DIAS = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
  var ST = { buf: null, key: "", ym: "", t: null, last: -1, dirty: false, saved: 0 };
  function ymOf(d) { return d.getFullYear() + "-" + pad2(d.getMonth() + 1); }
  function statBuf(ym) {
    var key = pkey("stats:" + ym + ":" + DEV);
    if (ST.buf && ST.key === key) return ST.buf;
    statFlush();
    ST.key = key; ST.ym = ym;
    ST.buf = store(key) || { v: 1, s: 0, d: {}, h: [], w: [], k: {}, g: {}, fe: 0, fm: 0 };
    return ST.buf;
  }
  function statFlush() {
    if (!ST.buf || !ST.dirty) return;
    var b = ST.buf, ks = Object.keys(b.k);
    if (ks.length > 60) {                                   // guarda só os 40 mais vistos
      ks.sort(function (x, y) { return b.k[y][0] - b.k[x][0]; }).slice(40).forEach(function (x) { delete b.k[x]; });
    }
    store(ST.key, b); ST.dirty = false; ST.saved = Date.now();
  }
  function genreOf(it) {
    if (it.type === "live") return "Canais ao vivo";
    var g = genreNames(it).split(",")[0];
    if (g) return g.replace(/^\s+|\s+$/g, "");
    return String(it.group || "").split(/[|:•\-]/).pop().replace(/^\s+|\s+$/g, "");
  }
  function statAdd(sec) {
    var it = P.it; if (!it) return;
    var now = new Date(), b = statBuf(ymOf(now)), dd = pad2(now.getDate()), h = now.getHours(), w = now.getDay();
    b.s += sec;
    b.d[dd] = (b.d[dd] || 0) + sec;
    b.h[h] = (b.h[h] || 0) + sec;
    b.w[w] = (b.w[w] || 0) + sec;
    var e = b.k[it.key]; if (!e) e = b.k[it.key] = [0, snap(it)];
    e[0] += sec;
    var g = genreOf(it); if (g) b.g[g] = (b.g[g] || 0) + sec;
    ST.dirty = true;
    if (Date.now() - ST.saved > 60000) statFlush();
  }
  function statFinished(movie) {
    var b = statBuf(ymOf(new Date()));
    if (movie) b.fm = (b.fm || 0) + 1; else b.fe = (b.fe || 0) + 1;
    ST.dirty = true; statFlush();
  }
  function statTick() {
    if (screen !== "player" || !P.mode || !P.it || video.paused || video.ended || document.hidden) return;
    var c = video.currentTime || 0;
    if (P.mode === "vod" && ST.last >= 0 && Math.abs(c - ST.last) < 2) { ST.last = c; return; }   // parado carregando
    ST.last = c; statAdd(15);
  }
  function statStart() { clearInterval(ST.t); ST.last = -1; ST.t = setInterval(statTick, 15000); }
  function statStop() { clearInterval(ST.t); ST.t = null; statFlush(); }
  document.addEventListener("visibilitychange", function () { if (document.hidden) statFlush(); });

  var RD_CACHE = {};
  function retroData(ym) {
    var c = RD_CACHE[ym + "|" + PROF.id];
    if (c && Date.now() - c.ts < 60000) return c.r;
    var r = retroData0(ym); RD_CACHE[ym + "|" + PROF.id] = { ts: Date.now(), r: r };
    return r;
  }
  function retroData0(ym) {
    statFlush();
    var pre = pkey("stats:" + ym + ":"), R = { s: 0, d: {}, h: [], w: [], k: {}, g: {}, fe: 0, fm: 0 }, i, j;
    try {
      for (i = 0; i < localStorage.length; i++) {
        var key = localStorage.key(i);
        if (key.indexOf(pre) !== 0) continue;
        var b = JSON.parse(localStorage.getItem(key)); if (!b) continue;
        R.s += b.s || 0; R.fe += b.fe || 0; R.fm += b.fm || 0;
        for (var d in b.d) if (b.d.hasOwnProperty(d)) R.d[d] = (R.d[d] || 0) + b.d[d];
        for (j = 0; j < 24; j++) R.h[j] = (R.h[j] || 0) + ((b.h && b.h[j]) || 0);
        for (j = 0; j < 7; j++) R.w[j] = (R.w[j] || 0) + ((b.w && b.w[j]) || 0);
        for (var k in b.k) if (b.k.hasOwnProperty(k)) { var e = R.k[k]; if (!e) e = R.k[k] = [0, b.k[k][1]]; e[0] += b.k[k][0]; }
        for (var g in b.g) if (b.g.hasOwnProperty(g)) R.g[g] = (R.g[g] || 0) + b.g[g];
      }
    } catch (x) {}
    return R;
  }
  function retroMonths() {
    var set = {}, cur = ymOf(new Date()), re = new RegExp("^" + reEsc(pkey("stats:")) + "(\\d{4}-\\d{2}):");
    try { for (var i = 0; i < localStorage.length; i++) { var m = re.exec(localStorage.key(i)); if (m) set[m[1]] = 1; } } catch (e) {}
    set[cur] = 1;
    return Object.keys(set).sort().reverse().slice(0, 6);
  }
  function fmtDur(sec) {
    var h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    if (m === 60) { h++; m = 0; }
    return h ? h + " h" + (m ? " " + m + " min" : "") : Math.max(1, m) + " min";
  }
  function monthName(ym) { var p = ym.split("-"); return MESES[parseInt(p[1], 10) - 1] + " de " + p[0]; }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  var RT_COLORS = [["#e50914", "#5a0510"], ["#7a3cff", "#1f0d5c"], ["#ff8a3d", "#7a1f2b"], ["#2bb5d2", "#0f3d6e"], ["#38c768", "#0f4f2e"], ["#ff4f8b", "#5c0f3a"]];
  function retroCard(ym, i) {
    var R = retroData(ym), cur = ym === ymOf(new Date()), c = RT_COLORS[i % RT_COLORS.length];
    return { type: "mood", key: "retro:" + ym, retro: ym, name: cap(monthName(ym)), n: 0,
      sub2: R.s >= 60 ? fmtDur(R.s) + " assistidos" + (cur ? " até agora" : "") : (cur ? "Começa a contar agora" : "Sem registros"),
      mood: { d: "Sua retrospectiva", c: c }, cats: [] };
  }
  var RT = { open: false, ym: "", i: 0, slides: [] };
  function topKeys(o, n) { return Object.keys(o).sort(function (a, b) { return o[b] - o[a]; }).slice(0, n); }
  function retroSlides(ym) {
    var R = retroData0(ym), cur = ym === ymOf(new Date()), title = cap(monthName(ym)) + (cur ? " até agora" : ""), sl = [];
    if (R.s < 60) {
      sl.push({ c: 0, h: '<div class="rtK">SUA RETROSPECTIVA · ' + esc(title.toUpperCase()) + '</div><div class="rtBig sm">Ainda não há nada por aqui</div>' +
        '<div class="rtTx">A retrospectiva conta o que você assiste a partir desta versão do Maik Player. Assista a alguns títulos e volte depois.</div>' });
      return sl;
    }
    sl.push({ c: 3, h: '<img class="rtLogo" src="img/logo.png" alt=""><div class="rtK">SUA RETROSPECTIVA</div><div class="rtBig">' + esc(title) + "</div>" +
      '<div class="rtTx">Perfil <b>' + esc(PROF.name) + "</b> · aperte ▶ para começar</div>" });
    var days = Object.keys(R.d).length, maxD = 0, nd = 31, bars = "";
    for (var d in R.d) if (R.d.hasOwnProperty(d)) maxD = Math.max(maxD, R.d[d]);
    for (var i = 1; i <= nd; i++) { var v = R.d[pad2(i)] || 0; bars += '<i style="height:' + (v ? Math.max(6, Math.round(v / maxD * 220)) : 3) + 'px"' + (v === maxD ? ' class="max"' : "") + "></i>"; }
    sl.push({ c: 1, h: '<div class="rtK">TEMPO DE TELA</div><div class="rtBig">' + fmtDur(R.s) + "</div>" +
      '<div class="rtTx">em <b>' + days + (days === 1 ? " dia" : " dias") + "</b> diferentes · média de <b>" + fmtDur(R.s / Math.max(1, days)) + "</b> por dia de uso</div>" +
      '<div class="rtBars">' + bars + '</div><div class="rtAx"><span>dia 1</span><span>dia ' + nd + "</span></div>" });
    var tk = Object.keys(R.k).sort(function (a, b) { return R.k[b][0] - R.k[a][0]; }).slice(0, 5), cards = "";
    tk.forEach(function (k, i) {
      var it = unsnap(R.k[k][1]); if (!it) return;
      cards += '<div class="rtCard"><div class="rtRk">' + (i + 1) + '</div><div class="rtPst">' + (it.logo ? '<img src="' + esc(it.logo) + '" alt="">' : "") +
        "<span>" + esc(it.name) + '</span></div><div class="rtNm">' + esc(it.name) + '</div><div class="rtTm">' + fmtDur(R.k[k][0]) + "</div></div>";
    });
    if (cards) sl.push({ c: 2, h: '<div class="rtK">SEUS FAVORITOS DO MÊS</div><div class="rtBig sm">O que mais prendeu você</div><div class="rtTop">' + cards + "</div>" });
    var hrs = R.h, per = [["madrugada", 0, 6], ["manhã", 6, 12], ["tarde", 12, 18], ["noite", 18, 24]], best = per[0], bs = -1;
    per.forEach(function (p) { var s = 0; for (var j = p[1]; j < p[2]; j++) s += hrs[j] || 0; if (s > bs) { bs = s; best = p; } });
    var wd = topKeys(R.w.reduce(function (o, v, j) { o[j] = v || 0; return o; }, {}), 1)[0], g = topKeys(R.g, 1)[0];
    var tiles = '<div class="rtTile"><small>Você é da turma da</small><b>' + best[0] + "</b></div>" +
      '<div class="rtTile"><small>Dia preferido</small><b>' + DIAS[+wd] + "</b></div>" +
      (g ? '<div class="rtTile"><small>Gênero do mês</small><b>' + esc(g) + "</b></div>" : "") +
      '<div class="rtTile"><small>Assistidos até o fim</small><b>' + (R.fe || 0) + (R.fe === 1 ? " episódio" : " episódios") + " · " + (R.fm || 0) + (R.fm === 1 ? " filme" : " filmes") + "</b></div>";
    sl.push({ c: 0, h: '<div class="rtK">SEUS HÁBITOS</div><div class="rtBig sm">Do seu jeito</div><div class="rtTiles">' + tiles + "</div>" });
    sl.push({ c: 4, h: '<img class="rtLogo" src="img/logo.png" alt=""><div class="rtBig sm">Obrigado por assistir com a gente</div>' +
      '<div class="rtTx">' + (cur ? "O mês ainda não acabou: a retrospectiva continua contando." : "Até a próxima retrospectiva!") + "<br>Aperte OK para fechar.</div>" });
    return sl;
  }
  function renderRetro() {
    var s = RT.slides[RT.i], c = RT_COLORS[s.c % RT_COLORS.length], bg = $("rtBg");
    bg.style.background = c[1];
    bg.style.background = "-webkit-radial-gradient(30% 20%, circle, " + c[0] + " 0%, " + c[1] + " 55%, #07070b 100%)";
    bg.style.background = "radial-gradient(circle at 30% 20%, " + c[0] + " 0%, " + c[1] + " 55%, #07070b 100%)";
    $("rtBox").innerHTML = s.h;
    $("rtBox").className = "go" + (RT.i % 2);
    var dots = ""; for (var i = 0; i < RT.slides.length; i++) dots += "<i" + (i === RT.i ? ' class="on"' : "") + "></i>";
    $("rtDots").innerHTML = RT.slides.length > 1 ? dots : "";
    $("rtHint").innerHTML = RT.slides.length > 1 ? "<b>◀ ▶</b> navegar · <b>Voltar</b> fechar" : "<b>Voltar</b> fechar";
  }
  function openRetro(ym) {
    previewStop();
    RT.open = true; RT.ym = ym; RT.i = 0; RT.slides = retroSlides(ym);
    renderRetro(); $("retro").className = "show";
  }
  function closeRetro() { RT.open = false; $("retro").className = ""; }
  function retroKey(k) {
    if (isBack(k)) { closeRetro(); return; }
    if (k === KEY.RIGHT || k === KEY.OK || k === KEY.DOWN) { if (RT.i < RT.slides.length - 1) RT.i++; else if (k === KEY.OK) { closeRetro(); return; } }
    else if ((k === KEY.LEFT || k === KEY.UP) && RT.i > 0) RT.i--;
    renderRetro();
  }
  document.addEventListener("click", function () { if (RT.open) retroKey(KEY.RIGHT); });

  /* ---------------------------------------------------------
     PROTEÇÃO DE TELA — imagens dos títulos depois de alguns
     minutos parado no menu (evita marcas em telas OLED)
     --------------------------------------------------------- */
  var SV = { on: false, t: null, i: 0, list: [] };
  function saverList() {
    var l = [], seen = {};
    function add(x) { if (x && !seen[x.key]) { seen[x.key] = 1; ensureMeta(x); l.push(x); } }
    PAGES.forEach(function (p) { (p.featured || []).forEach(add); });
    TOP.l.map(unsnap).forEach(add);
    CONT_LIST.forEach(add);
    return l.filter(function (x) { return x.type !== "live" && catOk(x.type, x.cat); });
  }
  function startSaver() {
    SV.list = saverList();
    if (!SV.list.length) return;
    previewStop();
    SV.on = true; SV.i = Math.floor(Math.random() * SV.list.length);
    $("saver").className = "show";
    saverNext();
    clearInterval(SV.t); SV.t = setInterval(saverNext, 12000);
  }
  function saverNext() {
    var n = SV.list.length, it = null;
    for (var tries = 0; tries < n; tries++) { var x = SV.list[SV.i++ % n]; if (x.backdrop) { it = x; break; } }
    if (!it) it = SV.list[SV.i++ % n];
    setBg($("svBg"), it.backdrop || it.logo, !it.backdrop);
    $("svTitle").innerHTML = '<div class="kicker">' + esc(kickerOf(it)) + "</div>" + esc(it.name);
    $("svClock").textContent = hhmm(new Date());
  }
  function stopSaver() { SV.on = false; clearInterval(SV.t); $("saver").className = ""; lastKey = Date.now(); }
  setInterval(function () {
    var idleMin = CFG.screensaverMin > 0 ? CFG.screensaverMin : 5;
    if (!SV.on && !DLG.open && (screen === "home" || screen === "detail" || screen === "profiles") && Date.now() - lastKey > idleMin * 60000) startSaver();
  }, 15000);

  /* ---------------------------------------------------------
     PERFIS — "Quem está assistindo?"
     Cada perfil tem a própria Minha Lista, progresso, recentes e
     recomendações. Perfil Infantil mostra só categorias infantis.
     --------------------------------------------------------- */
  var AV_COLORS = ["#e51414", "#2f80ed", "#27ae60", "#f2994a", "#9b51e0", "#14b8a6", "#ec4899"];
  var PF = { idx: 0, from: "start", mode: "list", ed: null };
  function avatarHTML(p, size) {
    var ini = String(p.name || "?").replace(/^\s+/, "").charAt(0).toUpperCase() || "?";
    return '<span class="av" style="background:' + AV_COLORS[(p.c || 0) % AV_COLORS.length] + ";width:" + size + "px;height:" + size + "px;line-height:" + size + "px;font-size:" + Math.round(size * 0.52) + 'px">' + esc(ini) + "</span>";
  }
  function showProfiles(from) {
    PF.from = from; PF.mode = "list"; PF.idx = 0; PF.acc = false;
    PROFILES.forEach(function (p, i) { if (p.id === PROF.id) PF.idx = i; });
    show("profiles"); renderProfiles();
  }
  function renderProfiles() {
    $("pfList").style.display = PF.mode === "list" ? "" : "none";
    $("pfTitle").style.display = PF.mode === "list" ? "" : "none";
    $("pfHint").style.display = PF.mode === "list" ? "" : "none";
    $("pfEdit").className = PF.mode === "edit" ? "show" : "";
    if (PF.mode === "edit") return renderEditor();
    var h = "";
    PROFILES.forEach(function (p, i) {
      h += '<div data-pf="' + i + '" class="pfi' + (i === PF.idx ? " focus" : "") + '">' + avatarHTML(p, 200) +
        (p.kids ? '<span class="pfKids">INFANTIL</span>' : "") + '<div class="pfN">' + esc(p.name) + "</div></div>";
    });
    if (PROFILES.length < 6) h += '<div data-pf="' + PROFILES.length + '" class="pfi add' + (PF.idx === PROFILES.length ? " focus" : "") + '"><span class="av addAv" style="width:200px;height:200px;line-height:190px;font-size:120px">+</span><div class="pfN">Adicionar</div></div>';
    $("pfList").innerHTML = h;
    $("pfHint").innerHTML = '<span class="k y">&nbsp;</span> Editar perfil';
    var pa = $("pfAcct");
    if (pa) {
      if (!acReady()) pa.innerHTML = "";
      else pa.innerHTML = '<div data-pa="1" class="pfAc' + (PF.acc ? " focus" : "") + '">' + (AC.on
        ? '<span class="dot on"></span>' + esc(AC.email || AC.name || "Conta conectada") + "<em>" + esc(agoTxt(AC.last)) + "</em>"
        : '<span class="g">G</span>Entrar com Google<em>para salvar seu histórico na nuvem</em>') + "</div>";
    }
  }
  function pickProfile(p) {
    var go = function () { SIDX = null; SMAP = null; pagesDirty = true; H.row = 0; H.cols = []; S.q = ""; S.results = []; enterHome(); };
    if (p.id === PROF.id && PF.from === "nav") { go(); return; }
    PROF = p; store("profCur", p.id);
    loadPersonal().then(go);
  }
  function openEditor(p) {
    PF.mode = "edit";
    PF.ed = { p: p, name: p ? p.name : "", kids: p ? !!p.kids : false, zone: "kbd", r: 0, c: 0, o: 0 };
    renderProfiles();
  }
  function edOpts() {
    var ed = PF.ed, o = [{ t: "Infantil: " + (ed.kids ? "Sim" : "Não"), a: "kids" }, { t: "Salvar", a: "save" }];
    if (ed.p && ed.p.id !== "p1") o.push({ t: "Excluir", a: "del" });
    o.push({ t: "Cancelar", a: "cancel" });
    return o;
  }
  function renderEditor() {
    var ed = PF.ed, h = "";
    $("pfEdTitle").textContent = ed.p ? "Editar perfil" : "Novo perfil";
    $("pfAvatarPrev").innerHTML = avatarHTML({ name: ed.name || "?", c: ed.p ? ed.p.c : PROFILES.length }, 110);
    $("pfName").innerHTML = (ed.name ? esc(ed.name) : '<span class="ph">Nome do perfil</span>') + '<span class="caret"></span>';
    KB.forEach(function (ch, i) {
      var f = ed.zone === "kbd" && ed.r < 6 && ed.r * 6 + ed.c === i;
      h += '<div data-pk="' + i + '" class="key' + (f ? " focus" : "") + '">' + ch + "</div>";
    });
    ["ESPAÇO", "APAGAR", "LIMPAR"].forEach(function (t, j) {
      var f = ed.zone === "kbd" && ed.r === 6 && (ed.c >> 1) === j;
      h += '<div data-pk="' + (36 + j) + '" class="key w2' + (f ? " focus" : "") + '">' + t + "</div>";
    });
    $("pfKbd").innerHTML = h;
    var o = "";
    edOpts().forEach(function (x, i) { o += '<div data-po="' + i + '" class="btn sub' + (ed.zone === "opt" && ed.o === i ? " focus" : "") + '">' + esc(x.t) + "</div>"; });
    $("pfOpts").innerHTML = o;
  }
  function edPress() {
    var ed = PF.ed;
    if (ed.r < 6) { var ch = KB[ed.r * 6 + ed.c]; if (ed.name.length < 14) ed.name += /\s$/.test(ed.name) || !ed.name ? ch.toUpperCase() : ch; }
    else { var a = ed.c >> 1; if (a === 0 && ed.name && ed.name.length < 14) ed.name += " "; else if (a === 1) ed.name = ed.name.slice(0, -1); else if (a === 2) ed.name = ""; }
  }
  function edAction(a) {
    var ed = PF.ed;
    if (a === "kids") { ed.kids = !ed.kids; return; }
    if (a === "cancel") { PF.mode = "list"; return; }
    if (a === "save") {
      var nm = ed.name.replace(/^\s+|\s+$/g, "");
      if (!nm) { toast("Digite um nome"); return; }
      if (ed.p) { ed.p.name = nm; ed.p.kids = ed.kids; }
      else { PROFILES.push({ id: "p" + Date.now(), name: nm, c: PROFILES.length % AV_COLORS.length, kids: ed.kids }); PF.idx = PROFILES.length - 1; }
      store("profiles", PROFILES); PF.mode = "list"; pagesDirty = true; return;
    }
    if (a === "del") {
      var id = ed.p.id;
      PROFILES = PROFILES.filter(function (p) { return p.id !== id; });
      store("profiles", PROFILES);
      try { var ks = []; for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k.indexOf(id + "/") === 0) ks.push(k); } ks.forEach(function (k) { localStorage.removeItem(k); }); } catch (e) {}
      if (PROF.id === id) { PROF = PROFILES[0]; store("profCur", PROF.id); loadPersonal(); pagesDirty = true; }
      PF.mode = "list"; PF.idx = 0; toast("Perfil excluído");
    }
  }
  function profKey(k) {
    if (PF.mode === "list") {
      var n = PROFILES.length + (PROFILES.length < 6 ? 1 : 0);
      if (PF.acc) {
        if (k === KEY.UP) PF.acc = false;
        else if (k === KEY.OK) { showAccount("prof"); return; }
        else if (isBack(k)) { PF.acc = false; }
        renderProfiles(); return;
      }
      if (k === KEY.DOWN && acReady()) PF.acc = true;
      else if (k === KEY.LEFT && PF.idx > 0) PF.idx--;
      else if (k === KEY.RIGHT && PF.idx < n - 1) PF.idx++;
      else if (k === KEY.OK) { if (PF.idx < PROFILES.length) { pickProfile(PROFILES[PF.idx]); return; } openEditor(null); return; }
      else if (k === KEY.YELLOW && PF.idx < PROFILES.length) { openEditor(PROFILES[PF.idx]); return; }
      else if (isBack(k)) { if (PF.from === "nav") { showHome(); } else askExit(); return; }
      renderProfiles(); return;
    }
    var ed = PF.ed;
    if (ed.zone === "kbd") {
      if (k >= 65 && k <= 90) { if (ed.name.length < 14) ed.name += String.fromCharCode(ed.name ? k + 32 : k); }
      else if (k === KEY.UP && ed.r > 0) ed.r--;
      else if (k === KEY.DOWN) { if (ed.r < 6) { ed.r++; if (ed.r === 6) ed.c = (ed.c >> 1) * 2; } else { ed.zone = "opt"; ed.o = 0; } }
      else if (k === KEY.LEFT) { if (ed.r === 6) { if (ed.c >= 2) ed.c -= 2; } else if (ed.c > 0) ed.c--; }
      else if (k === KEY.RIGHT) { if (ed.r === 6) { if (ed.c < 4) ed.c += 2; } else if (ed.c < 5) ed.c++; }
      else if (k === KEY.OK) edPress();
      else if (isBack(k)) { PF.mode = "list"; renderProfiles(); return; }
    } else {
      var no = edOpts().length;
      if (k === KEY.LEFT && ed.o > 0) ed.o--;
      else if (k === KEY.RIGHT && ed.o < no - 1) ed.o++;
      else if (k === KEY.UP) { ed.zone = "kbd"; ed.r = 6; }
      else if (k === KEY.OK) edAction(edOpts()[ed.o].a);
      else if (isBack(k)) PF.mode = "list";
    }
    renderProfiles();
  }


  /* ---------------------------------------------------------
     CONTA GOOGLE (QR code) + SINCRONIZAÇÃO NA NUVEM (Supabase)
     Cada item salvo vira [momento, valor]; vence o mais recente.
     SEGURANÇA:
       • a lista IPTV (servidor/usuário/senha) NUNCA vai para a nuvem:
         fica só no aparelho e chega do celular criptografada pelo QR code
         (a chave vai dentro do QR e não passa por nenhum servidor);
       • antes de enviar, usuário e senha do IPTV são retirados de qualquer
         endereço de vídeo (minimização) e recolocados só aqui no aparelho;
       • "Sair de todos os aparelhos" e "Apagar meus dados" (LGPD).
     --------------------------------------------------------- */
  var SBC = CFG.supabase || {};
  var LOGIN_PAGE = CFG.loginPage || "https://deliafilipe.github.io/Trailers-Maik.flix/login.html";
  var SYNC_RE = /^(?:[a-z0-9]+\/)?(?:prog:.+|mylist2|recent3|recentLive2|ratings|subPref|epKnown|newEp|stats:\d{4}-\d{2}:[a-z0-9]+)$|^(?:profiles|credits)$/;
  var AC = null;
  function acReady() { return !!(SBC.url && SBC.anonKey && window.MFCrypto); }
  function acInit() {
    var a = store("acct") || {};
    AC = { on: !!a.rt, rt: a.rt || "", at: "", exp: 0, email: a.email || "", name: a.name || "", meta: store("syncMeta") || {}, dirty: store("syncDirty") || {},
      last: a.last || 0, rv: a.rv || "", pushT: null, metaT: null, busy: false, applying: false, err: "" };
  }
  function acSave() { store("acct", AC.on ? { rt: AC.rt, email: AC.email, name: AC.name, last: AC.last, rv: AC.rv } : null); }
  function acSaveMeta() { clearTimeout(AC.metaT); AC.metaT = setTimeout(function () { store("syncMeta", AC.meta); store("syncDirty", AC.dirty); }, 1500); }
  function syncNote(k) {
    if (!AC || !AC.on || AC.applying || !SYNC_RE.test(k)) return;
    AC.meta[k] = Math.max(Date.now(), (AC.meta[k] || 0) + 1); AC.dirty[k] = 1; acSaveMeta();      // nunca "mais velho" que o que já veio da nuvem
    syncSoon(screen === "player" ? 180000 : 15000);
  }
  // marca o envio; se já há um marcado para antes, vale aquele (com o vídeo gravando a cada 5 s, o envio nunca chegava a sair)
  function syncSoon(ms) {
    var at = Date.now() + ms;
    if (AC.pushAt && AC.pushAt <= at) return;
    clearTimeout(AC.pushT); AC.pushAt = at; AC.pushT = setTimeout(function () { syncPush(); }, ms);
  }
  // ---- minimização: usuário/senha do IPTV saem de tudo que vai para a nuvem ----
  function reEsc(t) { return String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
  function iptvCreds() {
    var x = CFG.xtream || {}, u = x.username || "", p = x.password || "";
    try { var l = JSON.parse(localStorage.getItem("iptv") || "null"); if (l && l.username && l.password) { u = l.username; p = l.password; } else if (l && l.m3u && !u) CFG.m3uUrl = CFG.m3uUrl || l.m3u; } catch (e) {}
    if ((!u || !p) && CFG.m3uUrl) {
      var mu = /[?&]username=([^&#]+)/.exec(CFG.m3uUrl), mp = /[?&]password=([^&#]+)/.exec(CFG.m3uUrl);
      if (mu && mp) { try { u = decodeURIComponent(mu[1]); p = decodeURIComponent(mp[1]); } catch (e) {} }
    }
    return { u: u, p: p };
  }
  function scrub(t) {
    var c = iptvCreds();
    if (c.u && c.p && c.u.length > 2 && c.p.length > 2) {
      t = t.replace(new RegExp("/" + reEsc(c.u) + "/" + reEsc(c.p) + "/", "g"), "/~u~/~p~/")
           .replace(new RegExp("/" + reEsc(encodeURIComponent(c.u)) + "/" + reEsc(encodeURIComponent(c.p)) + "/", "g"), "/~u~/~p~/");
    }
    return t.replace(/\/(movie|series|live)\/(?!~u~\/)[^\/"\\]+\/[^\/"\\]+\//g, "/$1/~u~/~p~/")
            .replace(/([?&]username=)(?!~)[^&"\\]*/g, "$1~u~").replace(/([?&]password=)(?!~)[^&"\\]*/g, "$1~p~");
  }
  function unscrub(t) {
    var c = iptvCreds();
    if (!c.u || !c.p) return t;
    return t.replace(/\/~u~\/~p~\//g, "/" + encodeURIComponent(c.u) + "/" + encodeURIComponent(c.p) + "/")
            .replace(/([?&]username=)~u~/g, "$1" + encodeURIComponent(c.u)).replace(/([?&]password=)~p~/g, "$1" + encodeURIComponent(c.p));
  }
  function sbReq(method, path, body, auth, retried) {
    return new Promise(function (res, rej) {
      var go = function () {
        var x = new XMLHttpRequest();
        x.open(method, SBC.url.replace(/\/+$/, "") + path, true);
        x.timeout = 30000;
        x.setRequestHeader("apikey", SBC.anonKey);
        if (auth) x.setRequestHeader("Authorization", "Bearer " + AC.at);
        else if (/^eyJ/.test(SBC.anonKey)) x.setRequestHeader("Authorization", "Bearer " + SBC.anonKey);
        if (body != null) x.setRequestHeader("Content-Type", "application/json");
        x.onload = function () {
          var j = null; try { j = x.responseText ? JSON.parse(x.responseText) : null; } catch (e) {}
          if (x.status >= 200 && x.status < 300) return res(j);
          if (auth && x.status === 401 && !retried) { AC.exp = 0; return sbReq(method, path, body, auth, true).then(res, rej); }
          var er = new Error("HTTP " + x.status); er.status = x.status; er.body = j; rej(er);
        };
        x.onerror = function () { rej(new Error("Falha de rede")); };
        x.ontimeout = function () { rej(new Error("Tempo esgotado")); };
        x.send(body != null ? JSON.stringify(body) : null);
      };
      if (auth) acToken().then(go, rej); else go();
    });
  }
  function acToken() {
    if (AC.at && Date.now() < AC.exp - 60000) return Promise.resolve();
    if (AC.refreshing) return AC.refreshing;
    AC.refreshing = sbReq("POST", "/auth/v1/token?grant_type=refresh_token", { refresh_token: AC.rt }, false).then(function (r) {
      AC.refreshing = null;
      AC.at = r.access_token; AC.rt = r.refresh_token || AC.rt; AC.exp = Date.now() + (r.expires_in || 3600) * 1000;
      var u = r.user || {}, md = u.user_metadata || {};
      AC.email = u.email || AC.email; AC.name = md.full_name || md.name || AC.name; AC.on = true; acSave();
    }, function (e) {
      AC.refreshing = null;
      if (e.status === 400 || e.status === 401) { acLogout(true); toast("Sua conta foi desconectada. Entre de novo para sincronizar."); }
      throw e;
    });
    return AC.refreshing;
  }
  function rawGet(k) { try { var s = localStorage.getItem(k); return s == null ? null : JSON.parse(s); } catch (e) { return null; } }
  function syncPush(lido) {                                // lido: acabou de ler a nuvem
    clearTimeout(AC.pushT); AC.pushAt = 0;
    if (!AC.on || AC.busy) return Promise.resolve();
    var keys = Object.keys(AC.dirty).filter(function (k) { return SYNC_RE.test(k); }).slice(0, 300);
    if (!keys.length) { AC.dirty = {}; acSaveMeta(); return Promise.resolve(); }
    // a lista de assistidos vai inteira: antes de gravar, junta o que outro aparelho tiver gravado nesse meio-tempo
    if (lido !== true && keys.some(function (k) { return MERGE_RE.test(k); })) return syncPull().then(function () { return syncPush(true); });
    var patch = {}, rk = {};
    keys.forEach(function (k) {
      var v = rawGet(k), r = scrub(k);
      rk[k] = r;
      patch[r] = [AC.meta[k] || Date.now(), v == null ? null : JSON.parse(scrub(JSON.stringify(v)))];
    });
    AC.busy = true;
    return sbReq("POST", "/rest/v1/rpc/sync_push", { patch: patch }, true).then(function (t) {
      AC.busy = false; AC.err = "";
      if (lido === true && typeof t === "string") AC.rv = t;      // a mudança mais nova da nuvem é a nossa: não precisa baixar tudo de novo
      keys.forEach(function (k) { if (AC.meta[k] === patch[rk[k]][0]) delete AC.dirty[k]; });
      AC.last = Date.now(); acSave(); acSaveMeta();
      if (Object.keys(AC.dirty).length) return syncPush(lido);
    }, function (e) { AC.busy = false; AC.err = e.message; syncSoon(120000); });
  }
  // otimização: primeiro pergunta só "mudou algo?" (poucos bytes); baixa tudo só se mudou
  function syncPull(force) {
    if (!AC.on) return Promise.resolve(false);
    return sbReq("GET", "/rest/v1/user_data?select=updated_at", null, true).then(function (rows) {
      var rv = (rows && rows[0] && rows[0].updated_at) || "";
      if (!rv || (!force && rv === AC.rv)) { AC.last = Date.now(); AC.err = ""; acSave(); return false; }
      return sbReq("GET", "/rest/v1/user_data?select=data,updated_at", null, true).then(function (rows2) {
        var row = rows2 && rows2[0], d = row && row.data, changed = false, back = [];
        if (!d) return false;
        AC.applying = true;
        try {
          for (var rkey in d) {
            if (!d.hasOwnProperty(rkey)) continue;
            var k = unscrub(rkey);
            if (!SYNC_RE.test(k)) continue;
            var it = d[rkey]; if (!it) continue;
            if (MERGE_RE.test(k)) {                              // assistidos: junta sempre, título por título (nada se perde, não importa quem gravou por último)
              var loc = rawGet(k) || [], rem = it[1] == null ? [] : JSON.parse(unscrub(JSON.stringify(it[1]))), mg = mergeRecent(loc, rem);
              if (recSig(mg) !== recSig(loc)) { localStorage.setItem(k, JSON.stringify(mg)); changed = true; }
              if (recSig(mg, 40) !== recSig(rem, 40)) back.push(k); else { AC.meta[k] = Math.max(it[0], AC.meta[k] || 0); delete AC.dirty[k]; }
              continue;
            }
            if (!(it[0] > (AC.meta[k] || 0))) continue;
            if (it[1] == null) localStorage.removeItem(k); else localStorage.setItem(k, unscrub(JSON.stringify(it[1])));
            AC.meta[k] = it[0]; delete AC.dirty[k]; changed = true;
          }
        } catch (e) {}
        AC.applying = false; AC.last = Date.now(); AC.err = ""; AC.rv = row.updated_at || rv; acSave(); acSaveMeta();
        if (back.length) {                                    // devolve à nuvem a lista já mesclada
          back.forEach(function (bk) { AC.meta[bk] = Math.max(Date.now(), (AC.meta[bk] || 0) + 1); AC.dirty[bk] = 1; });
          acSaveMeta(); syncSoon(3000);
        }
        if (changed) acReload();
        return changed;
      });
    }).then(null, function (e) { AC.applying = false; AC.err = e.message; return false; });
  }
  var MERGE_RE = /^(?:[a-z0-9]+\/)?recent3$/;
  function mergeRecent(a, b) {
    var by = {}, out = [];
    (a || []).concat(b || []).forEach(function (e) { if (!e || !e.k) return; var o = by[e.k]; if (!o || (e.ts || 0) > (o.ts || 0)) by[e.k] = e; });
    for (var k in by) if (by.hasOwnProperty(k)) out.push(by[k]);
    out.sort(function (x, y) { return (y.ts || 0) - (x.ts || 0); });
    return out.slice(0, REC_MAX);
  }
  function recSig(l, n) { return (l || []).filter(Boolean).slice(0, n || 999).map(function (e) { return e.k + "@" + e.ts; }).join(); }
  function syncAll() { return syncPull().then(function () { return syncPush(true); }); }
  function acAdoptLocal() {   // 1º login neste aparelho: o que já existe aqui também vai para a conta
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!SYNC_RE.test(k) || AC.meta[k]) continue;
        var v = rawGet(k);
        AC.meta[k] = (v && v.ts) || 1; AC.dirty[k] = 1;
      }
    } catch (e) {}
    acSaveMeta();
  }
  function acReload() {
    PROFILES = store("profiles") || PROFILES;
    var cur = store("profCur"), np = null;
    PROFILES.forEach(function (p) { if (p.id === (PROF && PROF.id)) np = p; });
    if (!np) PROFILES.forEach(function (p) { if (p.id === cur) np = p; });
    PROF = np || PROFILES[0];
    CRED = store("credits") || {};
    loadPersonal().then(function () {
      pagesDirty = true;
      if (screen === "home") scheduleRebuild();
      else if (screen === "profiles") renderProfiles();
    });
  }
  function iptvReload() {
    if (screen === "player") { setTimeout(iptvReload, 30000); return; }
    store("syncMeta", AC.meta); store("syncDirty", AC.dirty);
    toast("Lista IPTV atualizada — abrindo…");
    setTimeout(function () { try { location.reload(); } catch (e) {} }, 1200);
  }
  // guarda a lista IPTV recebida do celular — só neste aparelho
  function saveIptv(v) {
    if (!v || typeof v !== "object") return false;
    var ok = function (t, n) { return typeof t === "string" && t.length > 0 && t.length <= (n || 300); };
    var o = null;
    if (ok(v.host) && ok(v.username) && ok(v.password) && /^https?:\/\//i.test(v.host)) o = { host: v.host, username: v.username, password: v.password };
    else if (ok(v.m3u, 2000) && /^https?:\/\//i.test(v.m3u)) o = { m3u: v.m3u };
    if (!o) return false;
    o.ts = Date.now();
    try { localStorage.setItem("iptv", JSON.stringify(o)); } catch (e) { return false; }
    return true;
  }
  // "Sair desta TV": tira lista IPTV, histórico e conta deste aparelho (continuam na conta)
  function acWipe() {
    try {
      var ks = [];
      for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (SYNC_RE.test(k) || k === "iptv" || k === "profCur" || k === "recs" || /^recs:/.test(k) || k === "acctAsked") ks.push(k); }
      ks.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) {}
    acLogout(true);
    try { dbClear("cat"); dbClear("kv"); } catch (e) {}
    setTimeout(function () { location.reload(); }, 600);
  }
  function acLogout(silent) {
    AC.on = false; AC.rt = ""; AC.at = ""; AC.email = ""; AC.name = ""; AC.meta = {}; AC.dirty = {}; AC.rv = "";
    store("acct", null); store("syncMeta", null); store("syncDirty", null);
    if (!silent) toast("Você saiu da conta.");
    if (screen === "profiles") renderProfiles();
  }
  function acStartTimers() {
    setTimeout(function () { if (AC.on) syncAll(); }, 3000);
    setInterval(function () { if (AC.on && screen !== "player") syncAll(); }, 10 * 60000);
  }
  document.addEventListener("visibilitychange", function () {
    if (!AC || !AC.on) return;
    if (document.hidden) syncPush(); else if (screen !== "player" && Date.now() - AC.last > 60000) syncAll();
  });

  /* ---------------------------------------------------------
     CELULAR → TV ("Assistir na TV"): o celular escolhe o título,
     a TV toca e o celular vira controle (pausa, ±10 s, barra, próximo ep.).
     Funciona com a mesma conta Google nos dois aparelhos.
     --------------------------------------------------------- */
  var CAST = { c: null, id: store("castId") || "", ctl: 0, last: "" };
  if (!CAST.id) { CAST.id = "tv" + Math.random().toString(36).slice(2, 10); store("castId", CAST.id); }
  function castKind() { return window.MaikTV ? "androidtv" : window.tizen ? "samsung" : "lg"; }
  function castState() {
    var o = { t: "st", tv: CAST.id, name: window.MaikTV ? "Android TV" : window.tizen ? "TV Samsung" : "TV LG", kind: castKind(), mode: screen === "player" ? P.mode : "" };
    if (o.mode && P.it) {
      o.title = P.it.name; o.img = P.it.logo || ""; o.paused = !!video.paused;
      if (o.mode === "vod") {
        o.sub = P.ep ? "T" + P.ep.season + ":E" + P.ep.episode + " · " + epTitle(P.it, P.ep) : String(P.it.year || "");
        o.pos = Math.round(P.seekT != null ? P.seekT : video.currentTime || 0);
        o.dur = video.duration && isFinite(video.duration) ? Math.round(video.duration) : 0;
        o.next = !!(P.ep && nextEpOf()); o.key = P.it.key; o.ep = P.ep ? [P.ep.season, P.ep.episode] : null;
      } else o.sub = "Ao vivo";
    }
    return o;
  }
  function castSend(force) {
    if (!CAST.c || !CAST.c.up()) return;
    var o = castState(), s = JSON.stringify(o);
    if (!force && s === CAST.last) return;
    CAST.last = s; CAST.c.send(o);
  }
  function castWake() {
    lastKey = Date.now();
    if (SV.on) stopSaver();
    if (RT.open) closeRetro();
    if (DLG.open) { DLG.open = false; $("dialog").className = ""; }
  }
  // do celular só vale o CÓDIGO do título: o endereço do vídeo é sempre montado aqui, no servidor da lista desta TV
  function castItem(s) {
    var o = s && s.o, img = function (u) { return /^https?:\/\//i.test(u || "") ? String(u).slice(0, 1000) : ""; };
    if (!o || o.i == null || (s.t !== "movie" && s.t !== "series") || !/^[\w-]{1,40}$/.test(String(o.i))) return null;
    return mk(s.t, String(s.c == null ? "" : s.c).slice(0, 60), { i: o.i, n: String(o.n || "").slice(0, 300), l: img(o.l), b: img(o.b),
      r: +o.r || 0, a: +o.a || 0, p: String(o.p || "").slice(0, 3000), x: /^[a-z0-9]{1,5}$/i.test(o.x || "") ? o.x : "mp4" });
  }
  function castPlay(m) {
    var it = castItem(m.s);
    if (!it || (it.type !== "movie" && it.type !== "series")) return;
    if (screen === "profiles" || screen === "loading") { toast("Escolha o perfil na TV e envie de novo"); return; }
    var from = screen === "player" ? P.from : screen;
    castWake();
    if (it.type === "movie") {
      var p = getProg(it.url), f = p && p.d ? p.t / p.d : 0;
      playVod(it, it.url, it.name, m.start != null ? m.start : (f > 0.02 && f < 0.92 ? p.t : 0), null, from);
      toast("Enviado pelo celular");
      return;
    }
    toast("Carregando episódio…");
    loadEpisodes(it).then(function (eps) {
      var ep = null, e = m.ep || [];
      for (var i = 0; i < eps.length && !ep; i++) if (e[2] != null && eps[i].url.indexOf("/" + e[2] + ".") > 0) ep = eps[i];
      for (var j = 0; j < eps.length && !ep; j++) if (eps[j].season === e[0] && eps[j].episode === e[1]) ep = eps[j];
      if (!ep) { toast("Esse episódio não foi encontrado nesta TV"); return; }
      var p = getProg(ep.url), f = p && p.d ? p.t / p.d : 0;
      playEpisode(it, ep, m.start != null ? m.start : (f > 0.02 && f < 0.92 ? p.t : 0), from);
      toast("Enviado pelo celular");
    }, function () { toast("Não consegui carregar os episódios"); });
  }
  function castCtl(m) {
    if (screen !== "player") return;
    var a = m.a;
    castWake();
    if (a === "toggle") togglePause();
    else if (a === "pause") { if (!video.paused) togglePause(); }
    else if (a === "play") { if (video.paused) togglePause(); }
    else if (a === "rel") seekBy(+m.v || 0);
    else if (a === "seek" && P.mode === "vod") { P.seekT = null; vset(Math.max(0, +m.v || 0)); showOsd(); }
    else if (a === "next" && P.mode === "vod") { if (P.nuShown) playNextEp(); else stepEpisode(1); }
    else if (a === "stop") stopPlayer();
  }
  function castMsg(m) {
    if (!m || !m.t) return;
    if (m.t === "who") { CAST.ctl = Date.now(); castSend(true); return; }
    if (m.to !== CAST.id) return;
    CAST.ctl = Date.now();
    if (m.t === "play") castPlay(m);
    else if (m.t === "ctl") castCtl(m);
    setTimeout(function () { castSend(true); }, 400);
  }
  function castTick() {
    if (!window.MFCast || !acReady()) return;
    if (AC.on && !CAST.c) {
      CAST.c = window.MFCast({ url: SBC.url, key: SBC.anonKey, onMsg: castMsg,
        token: function () { return AC.on ? acToken().then(function () { return AC.at; }) : Promise.reject(new Error("sem conta")); },
        onUp: function (v) { if (v) castSend(true); } });
    } else if (!AC.on && CAST.c) { CAST.c.close(); CAST.c = null; }
    else if (CAST.c) CAST.c.kick();
  }
  setTimeout(castTick, 5000);
  setInterval(castTick, 15000);
  // enquanto algum celular estiver controlando, manda o andamento a cada segundo
  setInterval(function () { if (CAST.c && Date.now() - CAST.ctl < 30 * 60000) castSend(false); }, 1000);
  ["play", "pause", "ended", "loadedmetadata"].forEach(function (ev) { video.addEventListener(ev, function () { if (CAST.c) castSend(true); }); });

  /* ---- atualização: avisa quando sai versão nova (a TV não permite instalar sozinha) ---- */
  var UPD_URL = CFG.updateUrl || "https://deliafilipe.github.io/Trailers-Maik.flix/app/update.json";
  var UPD_PAGE = CFG.updatePage || "https://deliafilipe.github.io/Trailers-Maik.flix/atualizar.html";
  var UPD = { mine: "", next: null };
  function verCmp(a, b) {
    var x = String(a).split("."), y = String(b).split(".");
    for (var i = 0; i < Math.max(x.length, y.length); i++) { var d = (parseInt(x[i], 10) || 0) - (parseInt(y[i], 10) || 0); if (d) return d > 0 ? 1 : -1; }
    return 0;
  }
  var APP_VER = /*@APPVER*/"";                            // o build.py grava a versão aqui
  function myVersion() {
    if (UPD.mine) return Promise.resolve(UPD.mine);
    if (APP_VER) { UPD.mine = APP_VER; return Promise.resolve(APP_VER); }
    return http("appinfo.json").then(function (a) { UPD.mine = (a && a.version) || CFG.version || "0"; return UPD.mine; },
      function () { UPD.mine = CFG.version || "0"; return UPD.mine; });
  }
  function checkUpdate() {
    if (STORE) return myVersion().then(function () { UPD.next = null; });      // na loja, quem atualiza é a LG Content Store
    return myVersion().then(function (mine) {
      return http(UPD_URL + "?t=" + Math.floor(Date.now() / 600000)).then(function (j) {
        var tv = j && (window.MaikTV ? j.androidtv : window.tizen ? j.samsung : j.tv);     // cada TV olha só a própria versão
        if (!tv || !tv.version || verCmp(tv.version, mine) <= 0) { UPD.next = null; return; }
        UPD.next = tv;
        if (store("updSeen") === tv.version || screen === "player" || DLG.open || ACU.open) return;
        store("updSeen", tv.version);
        dialog("Nova versão do Maik Player disponível: " + tv.version + " (esta TV está na " + mine + ").", [
          { label: window.MaikTV ? "Atualizar agora" : "Como atualizar", act: function () { if (window.MaikTV) tvUpdate(); else showAccount("upd"); } }, { label: "Depois" }]);
      });
    }).then(null, function () {});
  }
  // Android TV: o próprio app baixa, confere e chama o instalador do Android
  function tvUpdate() {
    var u = UPD.next; if (!u || !window.MaikTV) return;
    toast("Baixando a versão " + u.version + "…"); window.MaikTV.atualizar(String(u.url || ""), String(u.sha256 || ""));
  }
  window.MaikTVAtualiza = function (t, v) {
    if (t === "baixando") toast("Baixando a atualização… " + v + "%");
    else if (t === "instalando") toast("Confirme a instalação na tela da TV");
    else if (t === "cancelado") toast("Atualização cancelada");
    else toast("Não deu para atualizar: " + v);
  };

  /* ---- tela "Conta" (QR code para entrar com o Google pelo celular) ---- */
  var ACU = { open: false, row: 0, idx: 0, pid: "", key: null, poll: null, t0: 0, from: "", state: "" };
  function randId(n) {
    var a = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789", s = "", r = MFCrypto.rand(n);
    for (var i = 0; i < n; i++) s += a.charAt(r[i] % a.length);
    return s;
  }
  function agoTxt(ts) {
    if (!ts) return "ainda não sincronizado";
    var m = Math.round((Date.now() - ts) / 60000);
    return m < 1 ? "sincronizado agora" : m < 60 ? "sincronizado há " + m + " min" : "sincronizado há " + Math.round(m / 60) + " h";
  }
  function showAccount(from) {
    ACU.open = true; ACU.from = from || ""; ACU.row = 0; ACU.idx = 0;
    var el = $("acct"); if (!el) { el = document.createElement("div"); el.id = "acct"; document.body.appendChild(el); }
    el.className = "show";
    if (ACU.from === "upd") ACU.state = "upd";
    else if (!acReady()) ACU.state = "cfg";
    else if (AC.on && ACU.from !== "setup" && ACU.from !== "list") ACU.state = "on";
    else { ACU.state = "qr"; acNewPair(); }
    renderAccount();
  }
  function closeAccount() {
    ACU.open = false; clearInterval(ACU.poll); ACU.poll = null; ACU.key = null;
    var el = $("acct"); if (el) { el.className = ""; el.innerHTML = ""; }
    if (screen === "profiles") renderProfiles();
  }
  function acNewPair() {
    ACU.pid = randId(24); ACU.key = MFCrypto.rand(16); ACU.t0 = Date.now(); ACU.msg = "Aguardando você entrar pelo celular…";
    clearInterval(ACU.poll);
    ACU.poll = setInterval(acPoll, 3000);
  }
  function acPairFail(msg) { AC.pairing = false; ACU.state = "qr"; ACU.msg = msg; acNewPair(); renderAccount(); }
  function acPoll() {
    if (!ACU.open || ACU.state !== "qr" || ACU.claiming) return;
    if (Date.now() - ACU.t0 > 9 * 60000) { acNewPair(); renderAccount(); return; }
    ACU.claiming = true;
    var key = ACU.key;
    sbReq("POST", "/rest/v1/rpc/pair_claim", { pid: ACU.pid }, false).then(function (box) {
      ACU.claiming = false;
      if (!box || !ACU.open) return;
      clearInterval(ACU.poll); ACU.poll = null;
      // o pacote vem criptografado com a chave que só existe neste QR code
      var pay = null, txt = MFCrypto.open(key, box);
      try { pay = txt ? JSON.parse(txt) : null; } catch (e) { pay = null; }
      if (!pay || typeof pay.rt !== "string" || !pay.rt) { acPairFail("Não consegui confirmar o login. Escaneie o QR code novo."); return; }
      ACU.state = "busy"; renderAccount();
      var hadList = localStorage.getItem("iptv"), gotList = pay.iptv ? saveIptv(pay.iptv) : false;
      AC.rt = pay.rt; AC.at = ""; AC.exp = 0; AC.on = true; AC.pairing = true; AC.rv = "";
      acToken().then(function () { return syncPull(true); }).then(function () { acAdoptLocal(); return syncPush(); }).then(function () {
        AC.pairing = false;
        if (!localStorage.getItem("iptv")) { acPairFail("Faltou informar a lista IPTV no celular. Escaneie de novo."); return; }
        if (gotList && localStorage.getItem("iptv") !== hadList || !hasXtream() && !hasM3U()) { ACU.state = "busy"; renderAccount(); iptvReload(); return; }
        ACU.state = "on"; renderAccount();
        toast("Conectado" + (AC.name ? ": " + AC.name : "") + " — seus dados agora ficam salvos na conta");
        acReload();
        setTimeout(function () { if (ACU.open && ACU.state === "on" && ACU.from === "start") closeAccount(); }, 2500);
      }, function () { acPairFail("Não deu certo. Tente escanear de novo."); });
    }, function () { ACU.claiming = false; });
  }
  // botões em fileiras (a 2ª fileira só na conta conectada)
  function acRows() {
    if (ACU.state === "qr") return [ACU.from === "setup" ? (STORE ? [{ t: "Ver demonstração", a: "demo" }, { t: "Sair do app", a: "exit" }] : [{ t: "Sair do app", a: "exit" }]) : [{ t: ACU.from === "start" ? "Agora não" : "Cancelar", a: "close" }]];
    if (ACU.state === "on") return [
      (window.MaikTV && UPD.next ? [{ t: "Atualizar para " + UPD.next.version, a: "tvupd" }] : []).concat([{ t: "Sincronizar agora", a: "sync" }, { t: "Trocar lista IPTV", a: "list" }, { t: "Fechar", a: "close" }]),
      [{ t: "Sair desta TV", a: "out" }, { t: "Sair de todos os aparelhos", a: "outall" }, { t: "Apagar meus dados", a: "delete" }]];
    if (ACU.state === "busy") return [[]];
    return [[{ t: "Fechar", a: "close" }]];
  }
  function renderAccount() {
    var el = $("acct"); if (!el || !ACU.open) return;
    var h = '<div class="acBox">';
    if (ACU.state === "qr") {
      var mode = ACU.from === "setup" ? "setup" : ACU.from === "list" ? "list" : "login";
      // a chave fica depois do "#": o navegador do celular não envia essa parte para nenhum servidor
      var url = LOGIN_PAGE + "?p=" + ACU.pid + "&m=" + mode + "#k=" + MFCrypto.b64u(ACU.key) + "&n=1";   // n=1: esta TV mostra o número que a página vai pedir
      var num = '<li>Digite no celular o número <span class="acNum">' + MFCrypto.num2(ACU.key, ACU.pid) + "</span></li>";
      h += '<div class="acQr">' + FlixQR.svg(url, 400, "#0b0b0f", "#ffffff") + "</div>" +
        (ACU.from === "list"
          ? '<div class="acTx"><div class="acK">TROCAR LISTA IPTV</div><div class="acT">Use o celular</div>' +
            '<div class="acS">Escaneie, entre com a sua conta Google e informe a lista nova.</div>' +
            '<ol class="acSteps"><li>Aponte a câmera do celular para o QR code</li><li>Toque em <b>Entrar com Google</b></li>' + num + '<li>Salve a lista nova</li></ol>'
          : '<div class="acTx"><div class="acK">' + (ACU.from === "setup" ? "BEM-VINDO AO MAIK PLAYER" : "MAIK PLAYER NA SUA CONTA") + '</div><div class="acT">' + (ACU.from === "setup" ? "Vamos começar" : "Entre com o Google") + '</div>' +
            '<div class="acS">' + (ACU.from === "setup" ? "Entre com sua conta Google e informe a sua lista IPTV pelo celular — sem digitar nada com o controle." : "Seu histórico, a Minha Lista e os perfis ficam salvos na sua conta — em qualquer TV ou celular.") + '</div>' +
            '<ol class="acSteps"><li>Aponte a câmera do celular para o QR code</li><li>Toque em <b>Entrar com Google</b></li>' + num + "<li>" + (ACU.from === "setup" ? "Informe os dados da sua lista IPTV" : "Pronto! Esta TV conecta sozinha") + "</li></ol>") +
        '<div class="acLock">&#128274; Sua lista IPTV vai do celular para esta TV criptografada e não fica guardada na nuvem.</div>' +
        '<div class="acMsg">' + esc(ACU.msg || "") + "</div>";
    } else if (ACU.state === "busy") {
      h += '<div class="acTx wide"><div class="acT">Conectando…</div><div class="acS">Recebendo sua conta e sua lista IPTV.</div>';
    } else if (ACU.state === "on") {
      var ini = (AC.name || AC.email || "?").charAt(0).toUpperCase();
      h += '<div class="acTx wide"><div class="acK">CONTA CONECTADA</div><div class="acUser"><span class="acAv">' + esc(ini) + "</span><div><div class=\"acName\">" + esc(AC.name || "Conta Google") + '</div><div class="acMail">' + esc(AC.email) + "</div></div></div>" +
        '<div class="acS">Histórico, Minha Lista, curtidas e perfis são salvos automaticamente. A lista IPTV fica só nos seus aparelhos.<br><span class="acOk">● ' + esc(agoTxt(AC.last)) + "</span>" + (AC.err ? ' <span class="acErr">(última tentativa falhou: ' + esc(AC.err) + ")</span>" : "") +
        (UPD.mine ? '<br><span class="acVer">Versão ' + esc(UPD.mine) + (UPD.next ? ' · <b>nova versão ' + esc(UPD.next.version) + " disponível</b>" : "") + "</span>" : "") + "</div>";
    } else if (ACU.state === "upd") {
      var nv = UPD.next ? UPD.next.version : "";
      h += '<div class="acQr">' + FlixQR.svg(UPD_PAGE + "?" + (window.tizen ? "tv=samsung&" : "") + (nv ? "v=" + encodeURIComponent(nv) : ""), 400, "#0b0b0f", "#ffffff") + "</div>" +
        '<div class="acTx"><div class="acK">ATUALIZAÇÃO</div><div class="acT">Versão ' + esc(nv) + "</div>" +
        '<div class="acS">A TV não deixa um aplicativo se instalar sozinho, então a atualização é feita pelo celular, como na primeira instalação.</div>' +
        (window.tizen
          ? '<ol class="acSteps"><li>Aponte a câmera do celular para o QR code</li><li>Baixe o arquivo <b>.wgt</b> novo</li><li>Instale pelo mesmo instalador da 1ª vez</li></ol>'
          : '<ol class="acSteps"><li>Aponte a câmera do celular para o QR code</li><li>Toque em <b>Copiar comando</b></li><li>Cole no <b>Termux</b> e aperte Enter</li></ol>') +
        '<div class="acMsg">Seu histórico, a conta e a lista continuam depois de atualizar.</div>';
    } else {
      h += '<div class="acTx wide"><div class="acT">Sincronização não configurada</div><div class="acS">Falta preencher <b>supabase</b> no config.js.</div>';
    }
    var rows = acRows();
    if (ACU.row >= rows.length) ACU.row = rows.length - 1;
    if (ACU.idx >= rows[ACU.row].length) ACU.idx = Math.max(0, rows[ACU.row].length - 1);
    rows.forEach(function (r, ri) {
      h += '<div class="acBtns' + (ri ? " sec" : "") + '">';
      r.forEach(function (x, i) { h += '<div data-ac="' + (ri * 10 + i) + '" class="btn' + (ri ? " sub" : "") + (ri === ACU.row && i === ACU.idx ? " focus" : "") + '">' + esc(x.t) + "</div>"; });
      h += "</div>";
    });
    h += "</div></div>";
    el.innerHTML = h;
  }
  function acAction(a) {
    if (a === "close") { closeAccount(); return; }
    if (a === "sync") { toast("Sincronizando…"); syncPull(true).then(function () { return syncPush(); }).then(function () { renderAccount(); toast(AC.err ? "Não consegui sincronizar agora" : "Tudo sincronizado"); }); return; }
    if (a === "exit") { exitApp(); return; }
    if (a === "tvupd") { closeAccount(); tvUpdate(); return; }
    if (a === "demo") {                       // lista de demonstração: só vídeos livres, sem conta e sem IPTV
      if (saveIptv({ m3u: DEMO_M3U })) { closeAccount(); toast("Abrindo a demonstração…"); iptvReload(); }
      return;
    }
    if (a === "list") { ACU.from = "list"; ACU.state = "qr"; ACU.row = 0; ACU.idx = 0; acNewPair(); renderAccount(); return; }
    if (a === "out") {
      dialog("Sair desta TV? A lista IPTV e o histórico saem deste aparelho (o histórico continua salvo na sua conta).", [{ label: "Sair", act: function () { closeAccount(); acWipe(); } }, { label: "Cancelar" }]);
    } else if (a === "outall") {
      dialog("Sair de TODOS os aparelhos? Use se perdeu, vendeu ou emprestou uma TV ou celular. Cada aparelho vai pedir o QR code de novo.", [{ label: "Sair de todos", act: function () {
        toast("Encerrando as sessões…");
        sbReq("POST", "/auth/v1/logout?scope=global", {}, true).then(function () { closeAccount(); acWipe(); },
          function () { toast("Sem conexão com a conta agora. Tente de novo."); });
      } }, { label: "Cancelar" }]);
    } else if (a === "delete") {
      dialog("Apagar TODOS os seus dados do Maik Player? Histórico, Minha Lista, curtidas, perfis e a própria conta serão excluídos da nuvem. Não dá para desfazer.", [{ label: "Apagar tudo", act: function () {
        toast("Apagando…");
        sbReq("POST", "/rest/v1/rpc/delete_my_data", {}, true).then(function () { toast("Seus dados foram apagados."); closeAccount(); acWipe(); },
          function () { toast("Não consegui apagar agora. Tente de novo."); });
      } }, { label: "Cancelar" }]);
    }
  }
  function acctKey(k) {
    var rows = acRows(), r = rows[ACU.row] || [];
    if (isBack(k)) { if (ACU.from === "setup") askExit(); else if (ACU.state !== "busy") closeAccount(); return; }
    if (k === KEY.LEFT && ACU.idx > 0) ACU.idx--;
    else if (k === KEY.RIGHT && ACU.idx < r.length - 1) ACU.idx++;
    else if (k === KEY.DOWN && ACU.row < rows.length - 1) { ACU.row++; ACU.idx = Math.min(ACU.idx, rows[ACU.row].length - 1); }
    else if (k === KEY.UP && ACU.row > 0) { ACU.row--; ACU.idx = Math.min(ACU.idx, rows[ACU.row].length - 1); }
    else if (k === KEY.OK && r[ACU.idx]) { acAction(r[ACU.idx].a); if (!ACU.open) return; }
    renderAccount();
  }
  acInit();
  // segurança extra: se algum item ficou com "~u~/~p~" (credencial retirada), recoloca aqui no aparelho
  (function fixTokenKeys() {
    try {
      var c = iptvCreds(); if (!c.u || !c.p) return;
      var ks = [];
      for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (SYNC_RE.test(k) && /~u~|~p~/.test(k + localStorage.getItem(k))) ks.push(k); }
      ks.forEach(function (k) {
        var nk = unscrub(k), val = unscrub(localStorage.getItem(k));
        localStorage.removeItem(k); localStorage.setItem(nk, val);
        if (AC.meta[k]) { AC.meta[nk] = AC.meta[k]; delete AC.meta[k]; }
        if (AC.dirty[k]) { AC.dirty[nk] = 1; delete AC.dirty[k]; }
      });
      if (ks.length) { store("syncMeta", AC.meta); store("syncDirty", AC.dirty); }
    } catch (e) {}
  })();

  /* ---------------------------------------------------------
     MAGIC REMOTE (ponteiro): apontar destaca botões, clicar
     ativa, a rodinha sobe/desce as fileiras.
     --------------------------------------------------------- */
  var PTR = { vis: false, move: 0, wheel: 0 };
  var PTR_ATTRS = ["data-nav", "data-hb", "data-r", "data-db", "data-ds", "data-sg", "data-dc", "data-sk", "data-sr", "data-dl", "data-nu", "data-pp", "data-sp", "data-cl", "data-pf", "data-pk", "data-po", "data-sk2", "data-ac", "data-pa", "data-ob", "data-oc", "data-opp", "data-dt", "data-rf"];
  function ptrSetVis(v) { if (PTR.vis === v) return; PTR.vis = v; if (v) document.body.classList.add("ptr"); else document.body.classList.remove("ptr"); }
  function ptrFind(t) {
    while (t && t.nodeType === 1) {
      for (var i = 0; i < PTR_ATTRS.length; i++) if (t.hasAttribute(PTR_ATTRS[i])) return { a: PTR_ATTRS[i], v: parseInt(t.getAttribute(PTR_ATTRS[i]), 10), el: t };
      t = t.parentNode;
    }
    return null;
  }
  function kbRC(v, o) { if (v < 36) { o.r = Math.floor(v / 6); o.c = v % 6; } else { o.r = 6; o.c = (v - 36) * 2; } }
  function ptrHover(f) {
    if (ACU.open) { if (f && f.a === "data-ac" && (ACU.row * 10 + ACU.idx) !== f.v) { ACU.row = Math.floor(f.v / 10); ACU.idx = f.v % 10; renderAccount(); } return; }
    var a = f.a, v = f.v;
    if (DLG.open) { if (a === "data-dl" && DLG.idx !== v) { DLG.idx = v; renderDlg(); } return; }
    if (screen === "home") {
      if (a === "data-nav" && (H.zone !== "nav" || H.navIdx !== v)) { var wasRows = H.zone === "rows"; H.zone = "nav"; H.navIdx = v; renderNav(); renderHeroBtns(); renderSearchFocus(); if (wasRows) refreshHome(); }
      else if (a === "data-hb" && H.zone !== "rows" && (H.zone !== "hero" || H.heroBtn !== v)) { H.zone = "hero"; H.heroBtn = v; renderNav(); renderHeroBtns(); }
      else if (a === "data-sk" && H.zone !== "rows") { var t2 = {}; kbRC(v, t2); if (H.zone !== "search" || S.zone !== "kbd" || S.r !== t2.r || S.c !== t2.c) { H.zone = "search"; S.zone = "kbd"; S.r = t2.r; S.c = t2.c; renderNav(); renderSearchFocus(); } }
    } else if (screen === "detail") {
      if (a === "data-sg" && SG.open) { if (SG.f !== v) { SG.f = v; renderSeasonGrid(); } }
      else if (SG.open) {}
      else if (a === "data-dt") { var tt = detailTabs()[v]; if (tt && (D.zone !== "tabs" || D.tab !== tt[0])) { D.zone = "tabs"; setTab(tt[0]); renderDetailBtns(); renderDetailLower(true); } }
      else if (a === "data-db" && (D.zone !== "btn" || D.btn !== v)) { D.zone = "btn"; D.btn = v; renderDetailBtns(); renderDetailLower(false); }
    } else if (screen === "player") {
      if (a === "data-nu" && P.nuFocus !== v) { P.nuFocus = v; renderNextUp(); }
      else if (a === "data-ob" && (P.oz !== "top" || P.ob !== v)) { P.oz = "top"; P.ob = v; renderOsdCtl(); showOsd(); }
      else if (a === "data-oc" && (P.oz !== "chips" || P.oc !== v)) { P.oz = "chips"; P.oc = v; renderOsdCtl(); showOsd(); }
      else if (a === "data-opp" && P.oz !== "bar") { P.oz = "bar"; renderOsdCtl(); showOsd(); }
      else if (a === "data-pp" && v === -1 && P.ppFocus !== -1) { P.ppFocus = -1; renderPostPlay(); }
    } else if (screen === "profiles") {
      if (a === "data-pf" && PF.idx !== v) { PF.idx = v; renderProfiles(); }
      else if (a === "data-po" && (PF.ed.zone !== "opt" || PF.ed.o !== v)) { PF.ed.zone = "opt"; PF.ed.o = v; renderProfiles(); }
      else if (a === "data-pk") { var t = {}; kbRC(v, t); if (PF.ed.zone !== "kbd" || PF.ed.r !== t.r || PF.ed.c !== t.c) { PF.ed.zone = "kbd"; PF.ed.r = t.r; PF.ed.c = t.c; renderProfiles(); } }
    }
  }
  function ptrClick(f) {
    if (DLG.open) { if (f && f.a === "data-dl") { DLG.idx = f.v; dlgKey(KEY.OK); } return; }
    if (ACU.open) { if (f && f.a === "data-ac") { ACU.row = Math.floor(f.v / 10); ACU.idx = f.v % 10; acctKey(KEY.OK); } return; }
    if (f && f.a === "data-pa") { showAccount("prof"); return; }
    if (!f && screen === "detail" && SG.open) { closeSeasonGrid(); renderDetailLower(false); return; }
    if (!f) {                                                  // clique no vídeo
      if (screen === "player" && !P.cl && !SP.open && !P.ppShown) { if (P.mode === "vod" || RC.dead) togglePause(); else openChanList(); }
      return;
    }
    var a = f.a, v = f.v;
    switch (a) {
      case "data-nav": H.zone = "nav"; H.navIdx = v; navKey(KEY.OK); break;
      case "data-hb": H.zone = "hero"; H.heroBtn = v; heroKey(KEY.OK); break;
      case "data-r": var r = v, c = parseInt(f.el.getAttribute("data-c"), 10); H.zone = "rows"; H.row = r; H.cols[r] = c; applyHomeClass(); rowsKey(KEY.OK); break;
      case "data-rf": H.zone = "rows"; H.row = v; applyHomeClass(); retryRow(v); break;
      case "data-db": D.zone = "btn"; D.btn = v; detailKey(KEY.OK); break;
      case "data-dt": var t2 = detailTabs()[v]; if (t2) { D.zone = "tabs"; setTab(t2[0]); renderDetailBtns(); renderDetailLower(true); } break;
      case "data-ds": if (v < 0) { D.zone = "season"; renderDetailBtns(); renderDetailLower(false); openSeasonGrid(); break; }
        D.zone = "season"; D.sFocus = D.sIdx = v; selectSeason(); renderDetailBtns(); renderDetailLower(true); break;
      case "data-sg": if (SG.open) pickSeason(v >= D.seasons.length ? D.curIdx : v); break;
      case "data-dc": D.zone = "track"; D.col = v; detailKey(KEY.OK); break;
      case "data-sk": H.zone = "search"; S.zone = "kbd"; kbRC(v, S); pressKey(); renderSearchFocus(); break;
      case "data-sr": H.zone = "search"; S.zone = "res"; S.ri = v; openItem(S.results[v]); break;
      case "data-nu": P.nuFocus = v; nextUpKey(KEY.OK); break;
      case "data-pp": P.ppFocus = v; postPlayKey(KEY.OK); break;
      case "data-sp": SP.idx = v; subPanelKey(KEY.OK); break;
      case "data-cl": P.clI = v; chanListKey(KEY.OK); break;
      case "data-sk2": doSkip(); break;
      case "data-ob": P.oz = "top"; P.ob = v; var tb0 = osdTopBtns()[v]; if (tb0) osdAct(tb0.a); break;
      case "data-oc": P.oz = "chips"; P.oc = v; var oc0 = osdChips()[v]; if (oc0) osdAct(oc0.a); break;
      case "data-opp": togglePause(); break;
      case "data-pf": PF.idx = v; profKey(KEY.OK); break;
      case "data-pk": PF.ed.zone = "kbd"; kbRC(v, PF.ed); edPress(); renderProfiles(); break;
      case "data-po": PF.ed.zone = "opt"; PF.ed.o = v; profKey(KEY.OK); break;
    }
  }
  document.addEventListener("mousemove", function () { ptrSetVis(true); PTR.move = Date.now(); if (SV.on) stopSaver(); }, true);
  document.addEventListener("cursorStateChange", function (e) { ptrSetVis(!!(e.detail && e.detail.visibility)); });
  document.addEventListener("mouseover", function (e) { if (!PTR.vis) return; var f = ptrFind(e.target); if (f) ptrHover(f); });
  document.addEventListener("click", function (e) { lastKey = Date.now(); ptrClick(ptrFind(e.target)); });
  function onWheel(e) {
    var now = Date.now(), dy = e.deltaY || -e.wheelDelta || 0;
    if (!dy || now - PTR.wheel < 220) return;
    PTR.wheel = now; lastKey = now;
    handleKey(dy > 0 ? KEY.DOWN : KEY.UP);
  }
  document.addEventListener("wheel", onWheel);
  if (!("onwheel" in document)) document.addEventListener("mousewheel", onWheel);

  /* ---------------------------------------------------------
     Inicialização
     --------------------------------------------------------- */
  var acTimers = false, updTimer = false;
  function enterApp() {
    if (PROFILES.length > 1) showProfiles("start"); else enterHome();
    if (!acTimers && acReady()) { acTimers = true; acStartTimers(); }
    if (acReady() && !AC.on && !store("acctAsked")) { store("acctAsked", 1); setTimeout(function () { showAccount("start"); }, 600); }
  }
  function enterHome() {
    buildPages();
    H.pageIdx = H.navIdx = homeIdx(); H.row = 0; H.cols = []; H.heroIdx = 0; H.heroBtn = 0;
    H.zone = hasHero() ? "hero" : (secs().length ? "rows" : "nav");
    showHome();
    idleStatus();
    scheduleRecs(12000);
    scheduleBg(8000);
    setTimeout(function () { idleWait(function () { if (hasTmdb() && screen !== "player") warmHost(); }); }, 6000);
    setTimeout(pruneTm, 30000);
    if (!updTimer) { updTimer = true; setTimeout(checkUpdate, 20000); setInterval(checkUpdate, 12 * 3600000); }
  }
  function start() {
    if (!hasXtream() && !hasM3U()) {
      if (acReady()) {
        loadMsg("Bem-vindo ao Maik Player");
        showAccount("setup");
        if (!acTimers && AC.on) { acTimers = true; acStartTimers(); }
        return;
      }
      loadMsg("O app ainda não foi configurado.<br>Preencha <b>config.js</b> com o seu acesso de IPTV (Xtream ou link M3U) e instale de novo.", 0);
      return;
    }
    if (PXB && acReady() && !AC.on) {                       // site: a ponte segura exige a conta Google
      loadMsg("Entre com sua conta Google para assistir pelo navegador");
      showAccount("setup");
      return;
    }
    loadMsg("Abrindo…");
    dbOpen().then(function () {
      return dbGet("kv", recsKey()).then(function (r) { if (r && r.forYou) RECS = r; return dbGet("kv", "top10"); })
        .then(function (t) { if (t && t.l) TOP = t; return dbGet("kv", collKey()); })
        .then(function (c) { if (c && c.rows) COLL = c; return dbGet("kv", "catalog"); });
    }).then(function (saved) {
      var hasCache = saved && saved.v === 2 && saved.src === srcId() &&
        TYPES.some(function (t) { return saved.cats && saved.cats[t] && saved.cats[t].length; });
      if (hasCache) {
        // ABRE NA HORA com o catálogo salvo; atualiza depois, em segundo plano
        CAT = saved; if (!CAT.recent) CAT.recent = { movie: [], series: [] };
        enterApp();
        if (catStale()) setTimeout(function () { syncStart(false); }, 4000);
      } else {
        // primeira vez (ou mudou o servidor): limpa cache antigo e baixa só as categorias,
        // a interface abre logo e as fileiras vão sendo preenchidas
        CAT = emptyCatalog();
        dbClear("cat").then(function () {
          loadMsg("Conectando ao seu IPTV…<br><span class=\"hint\">Na primeira vez o catálogo é baixado aos poucos, em segundo plano.</span>");
          syncStart(false, function () {
            if (!TYPES.some(function (t) { return CAT.cats[t].length; })) {
              loadMsg("Conectei, mas não veio nenhuma categoria.<br>Confira os dados de acesso.<br><span class=\"hint\">OK para tentar de novo</span>", 0);
              return;
            }
            enterApp();
          });
        });
      }
      setTimeout(cleanupLegacy, 8000);
      setTimeout(pruneProgress, 15000);
    });
  }

  // ganchos para depuração
  window.__flixtv = {
    state: function () { return { cat: CAT, pages: PAGES, memItems: memTotal, memCats: Object.keys(MEM).length, sync: { running: Sync.running, queue: Sync.queue.length, done: Sync.done, total: Sync.total, worker: !!Sync.worker }, log: store("syncLog") }; },
    refresh: function () { syncStart(true); },
    coll: function () { return { st: COLL_ST, rows: (COLL.rows || []).map(function (r) { return r.t + ":" + r.l.length; }), running: collRunning }; },
    clearCache: function () { return Promise.all([dbClear("cat"), dbClear("tm"), dbPut("kv", "catalog", null)]); }
  };

  /* ---------- abertura animada: só ao ligar o app; qualquer tecla pula; se o vídeo não tocar, segue direto ---------- */
  var INTRO = null;
  // Ano Novo (festa.js): fogos no lugar do vídeo de abertura e contagem embaixo do relógio
  function fogosJa() {
    var box = $("intro"); if (!box || INTRO || box.className) return;
    var para = Festa.abrir(box, 1920, 1080, function () { introEnd(); });
    INTRO = { v: { pause: para, removeAttribute: function () {}, load: function () {} }, t: null, m: null };
    box.className = "on fs";
  }
  function festaTv() {
    var n = $("festaTv"); if (!n || !Festa.festa()) return;
    Festa.cartao(n, function () { if (screen === "home") fogosJa(); }, true);
    n.getElementsByTagName("b")[0].className = "fsOuro"; n.className = "on";
  }
  function introEnd(now) {
    if (!INTRO) return;
    var v = INTRO.v, box = $("intro");
    clearTimeout(INTRO.t); clearTimeout(INTRO.m); INTRO = null;
    box.className += " out";
    setTimeout(function () {
      try { v.pause(); v.removeAttribute("src"); v.load(); } catch (e) {}
      box.innerHTML = ""; box.className = "";
    }, now ? 60 : 420);
  }
  function introRun() {
    try { if (sessionStorage.getItem("mfIntro")) return; sessionStorage.setItem("mfIntro", "1"); } catch (e) { return; }
    if (Festa.info()) { fogosJa(); return; }
    var box = $("intro"), v = document.createElement("video");
    if (!box || !v.canPlayType) return;
    INTRO = { v: v, t: null, m: null };
    v.setAttribute("preload", "auto"); v.setAttribute("playsinline", ""); v.volume = .8;
    v.addEventListener("ended", function () { introEnd(); });
    v.addEventListener("error", function () { introEnd(true); });
    v.addEventListener("playing", function () { if (INTRO && INTRO.v === v) { clearTimeout(INTRO.t); INTRO.t = setTimeout(introEnd, 3400); } });
    INTRO.t = setTimeout(function () { introEnd(true); }, 2500);      // não começou a tocar: não segura o app
    INTRO.m = setTimeout(introEnd, 6500);
    box.appendChild(v); box.className = "on";
    v.src = "img/abertura.mp4";
    var pr = v.play();
    if (pr && pr["catch"]) pr["catch"](function () {                   // navegador que não deixa tocar com som: toca sem som
      if (!INTRO || INTRO.v !== v) return;
      v.muted = true; var p2 = v.play(); if (p2 && p2["catch"]) p2["catch"](function () { introEnd(true); });
    });
  }

  introRun();
  festaTv();
  start();
  setTimeout(adLoad, 6000);
})();
