/* Maik Player — ponte celular ↔ TV ("Assistir na TV").
   Os dois aparelhos entram na mesma sala da conta (Supabase Realtime / Broadcast)
   e trocam recadinhos curtos: "quem está aí?", "toque isto", "pausa", "como está?".
   Nada de usuário/senha do IPTV passa por aqui: só o código do título e a posição.
   A sala é privada: o Supabase só deixa entrar quem está logado na mesma conta
   (regra em cloud/03_supabase_seguranca2.sql, no repositório do celular).
   ES5 de propósito (roda nas TVs mais antigas). */
(function () {
  "use strict";
  function b64json(s) {
    try {
      s = String(s).replace(/-/g, "+").replace(/_/g, "/");
      while (s.length % 4) s += "=";
      return JSON.parse(decodeURIComponent(escape(atob(s))));
    } catch (e) { return null; }
  }
  // id da conta (campo "sub" do token de login)
  function userOf(jwt) { var p = b64json(String(jwt || "").split(".")[1] || ""); return p && p.sub ? String(p.sub) : ""; }

  /* opts: { url, key, token: function () -> Promise<jwt>, onMsg(m), onUp(bool) } */
  window.MFCast = function (opts) {
    var ws = null, topic = "", ref = 0, joinRef = "", up = false, closed = false, hb = null, retry = null, tries = 0, tokT = null;
    var priv = true, openUntil = 0;     // sem a regra no banco, a sala privada recusa: usa a aberta por 30 min e tenta a privada de novo
    function nref() { ref++; return String(ref); }
    function raw(o) { try { if (ws && ws.readyState === 1) { ws.send(JSON.stringify(o)); return true; } } catch (e) {} return false; }
    function setUp(v) { if (up !== v) { up = v; try { opts.onUp && opts.onUp(v); } catch (e) {} } }
    function later() {
      setUp(false);
      clearInterval(hb); clearInterval(tokT);
      try { if (ws) { ws.onclose = ws.onerror = ws.onmessage = null; ws.close(); } } catch (e) {}
      ws = null;
      if (closed) return;
      clearTimeout(retry);
      tries++;
      retry = setTimeout(connect, Math.min(60000, 2000 * tries));
    }
    function connect() {
      if (closed || ws) return;
      clearTimeout(retry);
      opts.token().then(function (jwt) {
        if (closed) return;
        var uid = userOf(jwt);
        if (!uid) { later(); return; }
        topic = "realtime:mfcast-" + uid;
        priv = Date.now() >= openUntil;
        var u = opts.url.replace(/\/+$/, "").replace(/^http/, "ws") + "/realtime/v1/websocket?apikey=" + encodeURIComponent(opts.key) + "&vsn=1.0.0";
        try { ws = new WebSocket(u); } catch (e) { later(); return; }
        ws.onopen = function () {
          joinRef = nref();
          raw({ topic: topic, event: "phx_join", ref: joinRef, join_ref: joinRef,
            payload: { config: { broadcast: { ack: false, self: false }, presence: { key: "" }, postgres_changes: [], private: priv }, access_token: jwt } });
          clearInterval(hb);
          hb = setInterval(function () {
            if (!priv && Date.now() >= openUntil) { tries = -1; later(); return; }
            raw({ topic: "phoenix", event: "heartbeat", payload: {}, ref: nref() });
          }, 25000);
          // o login vale ~1 h: renova o crachá na sala de tempos em tempos
          clearInterval(tokT);
          tokT = setInterval(function () {
            opts.token().then(function (t2) { raw({ topic: topic, event: "access_token", payload: { access_token: t2 }, ref: nref(), join_ref: joinRef }); }, function () {});
          }, 20 * 60000);
        };
        ws.onmessage = function (ev) {
          var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
          if (!m || m.topic !== topic) return;
          if (m.event === "phx_reply" && m.ref === joinRef) {
            if (m.payload && m.payload.status === "ok") { tries = 0; setUp(true); }
            else { if (priv) { openUntil = Date.now() + 30 * 60000; tries = -1; } later(); }
            return;
          }
          if (m.event === "phx_close" || m.event === "phx_error") { later(); return; }
          if (m.event === "system" && m.payload && m.payload.status === "error") { later(); return; }
          if (m.event === "broadcast" && m.payload && m.payload.event === "m") {
            try { opts.onMsg && opts.onMsg(m.payload.payload || {}); } catch (e) {}
          }
        };
        ws.onclose = later;
        ws.onerror = later;
      }, later);
    }
    connect();
    return {
      send: function (o) { return up && raw({ topic: topic, event: "broadcast", ref: nref(), join_ref: joinRef, payload: { type: "broadcast", event: "m", payload: o } }); },
      up: function () { return up; },
      kick: function () { if (!up && !ws) { tries = 0; connect(); } },
      close: function () { closed = true; later(); }
    };
  };
})();
