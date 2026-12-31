/* =========================================================
   FlixTV — sincronização do catálogo
   Roda num Web Worker (fora da thread da interface).
   Se a TV não suportar Worker, o app carrega este mesmo arquivo
   como <script> e usa window.FlixSync.handle() com pausas.

   Mensagens recebidas:
     {cmd:"cat",  job, type, cat, url}   -> baixa UMA categoria
     {cmd:"full", job, type, url}        -> servidor ignora category_id: baixa tudo e fatia
     {cmd:"m3u",  job, url}              -> lista M3U
   Mensagens enviadas:
     {cmd:"cats", job, cats}                          (só M3U)
     {cmd:"cat",  job, type, cat, n, j, top, mism}    j = JSON compacto da categoria
     {cmd:"done", job, err}
   ========================================================= */
(function (G) {
  "use strict";

  function titleYear(name) {
    var n = String(name || "").replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();
    var m = n.match(/\b(19\d\d|20[0-4]\d)\b/), year = 0, title = n;
    if (m) { year = parseInt(m[1], 10); title = n.substring(0, m.index).replace(/[\(\[\s\-]+$/, "").trim() || n; }
    return { title: title, year: year };
  }
  // mesmas regras de normalização do app (busca e casamento de nomes com o TMDB).
  // Calculadas aqui, no worker, para a interface não gastar CPU com isso.
  var HAS_NORM = !!String.prototype.normalize;
  function norm(s) {
    s = String(s || "").toLowerCase();
    if (HAS_NORM && /[^\x00-\x7f]/.test(s)) s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return s;
  }
  function cleanQuery(n) {
    var q = String(n).replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
      .replace(/\b(dublado|legendado|dual|audio|4k|uhd|fhd|hd|sd|1080p|720p|nacional|leg|dub)\b/gi, " ")
      .replace(/[|_]+/g, " ").replace(/\s+/g, " ").trim();
    return q || n;
  }
  function normKey(s) { return norm(cleanQuery(s || "")).replace(/[^a-z0-9]+/g, " ").replace(/^\s+|\s+$/g, ""); }
  function keysOf(list) { var out = new Array(list.length); for (var i = 0; i < list.length; i++) { var n = list[i].n || ""; out[i] = [norm(n), normKey(n)]; } return out; }
  function num(v) { var n = parseFloat(v); return isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : 0; }

  // formato compacto (campos vazios são omitidos para economizar memória/armazenamento)
  function cLive(e) {
    var o = { i: e.stream_id, n: String(e.name || "").trim() };
    if (e.stream_icon) o.l = e.stream_icon;
    if (e.num) o.h = e.num;
    if (e.epg_channel_id) o.e = e.epg_channel_id;
    return o;
  }
  function cMovie(e) {
    var t = titleYear(e.name), o = { i: e.stream_id, n: t.title };
    if (e.stream_icon) o.l = e.stream_icon;
    var r = num(e.rating); if (r) o.r = r;
    var a = parseInt(e.added, 10); if (a) o.a = a;
    if (e.container_extension && e.container_extension !== "mp4") o.x = e.container_extension;
    var y = t.year || parseInt(e.year, 10); if (y) o.y = y;
    var tm = parseInt(e.tmdb || e.tmdb_id, 10); if (tm) o.t = tm;
    return o;
  }
  function cSeries(e) {
    var t = titleYear(e.name), o = { i: e.series_id, n: t.title };
    if (e.cover) o.l = e.cover;
    var r = num(e.rating); if (r) o.r = r;
    var a = parseInt(e.last_modified, 10); if (a) o.a = a;
    var y = t.year || parseInt(e.year, 10) || parseInt(String(e.releaseDate || "").substring(0, 4), 10); if (y) o.y = y;
    if (e.plot) o.p = String(e.plot).slice(0, 320);
    var b = e.backdrop_path && e.backdrop_path[0]; if (b) o.b = b;
    if (e.genre) o.g = String(e.genre).slice(0, 60);
    return o;
  }
  function qualOf(raw) {
    var t = norm(raw), q = "";
    if (/\b(dub|dublad[oa]s?|dublagem)\b/.test(t)) q += "D";
    if (/\b(leg|legendad[oa]s?)\b/.test(t)) q += "L";
    if (/\bdual\b/.test(t)) q += "2";
    if (/\b(4k|uhd|2160p?)\b/.test(t)) q += "4";
    return q;
  }
  function withQ(f) { return function (e) { var o = f(e), q = qualOf(e.name); if (q) o.q = q; return o; }; }
  var COMPACT = { live: cLive, movie: withQ(cMovie), series: withQ(cSeries) };

  function get(url, timeout, cb) {
    var x = new XMLHttpRequest(), done = false;
    function fin(err, txt) { if (done) return; done = true; cb(err, txt); }
    try {
      x.open("GET", url, true);
      x.timeout = timeout;
      x.onload = function () { if (x.status >= 200 && x.status < 300) fin(null, x.responseText); else fin("HTTP " + x.status); };
      x.onerror = function () { fin("Falha de rede"); };
      x.ontimeout = function () { fin("Tempo esgotado"); };
      x.send();
    } catch (e) { fin(String(e && e.message || e)); }
  }
  function topAdded(cat, list) {
    var withA = [];
    for (var i = 0; i < list.length; i++) if (list[i].a) withA.push(list[i]);
    withA.sort(function (a, b) { return b.a - a.a; });
    return withA.slice(0, 40).map(function (o) { return { c: cat, o: o }; });
  }
  // assinatura curta do conteúdo: muda só se a categoria mudar
  function sig(s) { var h = 5381, i = s.length; while (i) h = (h * 33) ^ s.charCodeAt(--i); return (h >>> 0).toString(36) + s.length.toString(36); }
  function emitCat(post, job, type, cat, list, mism) {
    var j = JSON.stringify(list);
    post({ cmd: "cat", job: job, type: type, cat: cat, n: list.length, j: j, h: sig(j), x: JSON.stringify(keysOf(list)),
      top: type === "live" ? [] : topAdded(cat, list), mism: mism || 0 });
  }

  // o servidor devolve uma lista (às vezes um objeto numerado); outra coisa é erro
  function lista(r) {
    if (!r || typeof r !== "object" || r.user_info) return null;
    if (typeof r.length === "number") return r;
    var o = []; for (var k in r) if (r.hasOwnProperty(k)) { if (!r[k] || typeof r[k] !== "object") return null; o.push(r[k]); }
    return o;
  }

  // ---------- Xtream: uma categoria ----------
  function doCat(m, post) {
    get(m.url, m.ms || 60000, function (err, txt) {
      if (err) return post({ cmd: "done", job: m.job, err: err });
      var raw;
      try { raw = JSON.parse(txt); } catch (e) { return post({ cmd: "done", job: m.job, err: "Resposta inválida" }); }
      txt = null; raw = lista(raw);
      if (!raw) return post({ cmd: "done", job: m.job, err: "Resposta inválida do servidor" });   // erro/limite de conexões: mantém o que já estava salvo
      var f = COMPACT[m.type], out = new Array(raw.length), wrong = 0;
      for (var i = 0; i < raw.length; i++) {
        if (String(raw[i].category_id) !== String(m.cat)) wrong++;
        out[i] = f(raw[i]);
      }
      raw = null;
      emitCat(post, m.job, m.type, m.cat, out, out.length ? wrong / out.length : 0);
      post({ cmd: "done", job: m.job });
    });
  }

  // ---------- Xtream: servidor que não filtra por categoria ----------
  function doFull(m, post) {
    get(m.url, 240000, function (err, txt) {
      if (err) return post({ cmd: "done", job: m.job, err: err });
      var raw;
      try { raw = JSON.parse(txt); } catch (e) { return post({ cmd: "done", job: m.job, err: "Resposta inválida" }); }
      txt = null; raw = lista(raw);
      if (!raw) return post({ cmd: "done", job: m.job, err: "Resposta inválida do servidor" });
      var f = COMPACT[m.type], groups = {}, order = [];
      for (var i = 0; i < raw.length; i++) {
        var c = String(raw[i].category_id);
        if (!groups[c]) { groups[c] = []; order.push(c); }
        groups[c].push(f(raw[i]));
        raw[i] = null;
      }
      raw = null;
      var k = 0;
      (function next() {
        if (k >= order.length) return post({ cmd: "done", job: m.job });
        var c = order[k++];
        emitCat(post, m.job, m.type, c, groups[c], 0);
        groups[c] = null;
        setTimeout(next, 30);
      })();
    });
  }

  // ---------- M3U ----------
  function epInfo(name) {
    var n = name.replace(/\s+/g, " ").trim();
    var m = n.match(/(.*?)\s*S(\d{1,2})\s?E(\d{1,3})/i) || n.match(/(.*?)\s*(\d{1,2})x(\d{2,3})/i) || n.match(/(.*?)\s*T(\d{1,2})\s?E(\d{1,3})/i);
    if (m) return { show: m[1].replace(/[\-\s]+$/, "").trim(), s: parseInt(m[2], 10), e: parseInt(m[3], 10) };
    var e = n.match(/(.*?)\s*E(?:p|pis[oó]dio)?\s?(\d{1,3})/i);
    if (e) return { show: e[1].replace(/[\-\s]+$/, "").trim(), s: 1, e: parseInt(e[2], 10) };
    return { show: n, s: 1, e: 0 };
  }
  function doM3U(m, post) {
    get(m.url, 300000, function (err, txt) {
      if (err) return post({ cmd: "done", job: m.job, err: err });
      var G2 = { live: {}, movie: {}, series: {} }, order = { live: [], movie: [], series: [] }, sers = {};
      var pos = 0, cur = null, chan = 0, len = txt.length;
      function add(type, g, o) { if (!G2[type][g]) { G2[type][g] = []; order[type].push(g); } G2[type][g].push(o); }
      while (pos < len) {                                   // percorre linha a linha sem criar um array gigante
        var nl = txt.indexOf("\n", pos); if (nl < 0) nl = len;
        var ln = txt.substring(pos, nl).replace(/\r$/, ""); pos = nl + 1;
        if (ln.indexOf("#EXTINF") === 0) {
          var ci = ln.lastIndexOf(","), head = ln.substring(0, ci < 0 ? ln.length : ci);
          var at = function (re) { var r = head.match(re); return r ? r[1] : ""; };
          cur = { name: ((ci >= 0 ? ln.substring(ci + 1) : "") || at(/tvg-name="([^"]*)"/i)).trim(), logo: at(/tvg-logo="([^"]*)"/i),
            group: at(/group-title="([^"]*)"/i), id: at(/tvg-id="([^"]*)"/i), chno: at(/tvg-chno="([^"]*)"/i) };
        } else if (ln && ln.charAt(0) !== "#" && cur) {
          var url = ln.trim(), g = (cur.group || "").toLowerCase(), u = url.toLowerCase();
          var isFile = /\/movie\//.test(u) || /\.(mp4|mkv|avi)(\?|$)/.test(u);
          var isEp = /\/series\//.test(u) || /s\d{1,2}\s?e\d{1,3}/i.test(cur.name) || /\btemporada\b|\bseason\b/i.test(g);
          if (isEp || (/s[eé]ries?/.test(g) && isFile)) {
            var p = epInfo(cur.name), grp = cur.group || "Séries", sk = grp + "|" + (p.show || cur.name).toLowerCase();
            if (!sers[sk]) { sers[sk] = { n: titleYear(p.show || cur.name).title, l: cur.logo || "", eps: [] }; add("series", grp, sers[sk]); }
            sers[sk].eps.push([p.s || 1, p.e || 0, url, cur.name]);
            if (!sers[sk].l && cur.logo) sers[sk].l = cur.logo;
          } else if (isFile || /filmes?|movies?|vod/.test(g)) {
            var t = titleYear(cur.name), mo = { n: t.title, u: url }, mq = qualOf(cur.name + " " + (cur.group || ""));
            if (mq) mo.q = mq;
            if (cur.logo) mo.l = cur.logo; if (t.year) mo.y = t.year;
            add("movie", cur.group || "Filmes", mo);
          } else {
            chan++;
            var lo = { n: cur.name, u: url, h: cur.chno || chan };
            if (cur.logo) lo.l = cur.logo; if (cur.id) lo.e = cur.id;
            add("live", cur.group || "Canais", lo);
          }
          cur = null;
        }
      }
      txt = null;
      // ordena episódios
      for (var k in sers) if (sers.hasOwnProperty(k)) {
        var eps = sers[k].eps;
        eps.sort(function (a, b) { return a[0] - b[0] || (a[1] || 9999) - (b[1] || 9999) || (a[3] < b[3] ? -1 : 1); });
        eps.forEach(function (e, i) { if (!e[1]) e[1] = i + 1; e.length = 3; });
      }
      var cats = {};
      ["live", "movie", "series"].forEach(function (ty) { cats[ty] = order[ty].map(function (g) { return { id: g, name: g, n: G2[ty][g].length }; }); });
      post({ cmd: "cats", job: m.job, cats: cats });
      var jobs = [];
      ["live", "movie", "series"].forEach(function (ty) { order[ty].forEach(function (g) { jobs.push([ty, g]); }); });
      var i = 0;
      (function next() {
        if (i >= jobs.length) return post({ cmd: "done", job: m.job });
        var jb = jobs[i++];
        emitCat(post, m.job, jb[0], jb[1], G2[jb[0]][jb[1]], 0);
        G2[jb[0]][jb[1]] = null;
        setTimeout(next, 20);
      })();
    });
  }

  function handle(m, post) {
    if (m.cmd === "cat") doCat(m, post);
    else if (m.cmd === "full") doFull(m, post);
    else if (m.cmd === "m3u") doM3U(m, post);
  }

  if (typeof window === "undefined" && typeof self !== "undefined") {
    self.onmessage = function (e) { handle(e.data, function (msg) { self.postMessage(msg); }); };
  } else {
    G.FlixSync = { handle: handle };
  }
})(this);
