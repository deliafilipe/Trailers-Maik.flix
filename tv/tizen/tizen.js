/* =========================================================
   Maik Player — camada Samsung Tizen
   - teclas do controle (mídia, coloridas, números)
   - tela sempre em 1920×1080
   - protetor de tela desligado enquanto o vídeo toca
   - player de reserva AVPlay (MKV, AVI, TS… que o navegador da TV não toca)
   - aviso na tela quando algum erro de script acontece (para diagnóstico)
   ========================================================= */
(function () {
  "use strict";
  var T = window.tizen, W = window.webapis;

  /* ---------- teclas ---------- */
  try {
    if (T && T.tvinputdevice) {
      ["MediaPlay", "MediaPause", "MediaPlayPause", "MediaStop", "MediaRewind", "MediaFastForward",
       "ColorF0Red", "ColorF1Green", "ColorF2Yellow", "ColorF3Blue", "ChannelUp", "ChannelDown",
       "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"
      ].forEach(function (n) { try { T.tvinputdevice.registerKey(n); } catch (e) {} });
    }
  } catch (e) {}

  /* ---------- escala: o app é desenhado em 1920×1080 ---------- */
  function fitScreen() {
    var w = window.innerWidth;
    if (w && Math.abs(w - 1920) > 4) document.documentElement.style.zoom = String(w / 1920);
  }
  document.addEventListener("DOMContentLoaded", fitScreen);

  /* ---------- protetor de tela ---------- */
  var ssOff = false;
  function screenSaver(off) {
    if (off === ssOff) return; ssOff = off;
    try {
      var ac = W && W.appcommon;
      if (ac && ac.setScreenSaver) ac.setScreenSaver(off ? ac.AppCommonScreenSaverState.SCREEN_SAVER_OFF : ac.AppCommonScreenSaverState.SCREEN_SAVER_ON, function () {}, function () {});
    } catch (e) {}
  }

  /* ---------- aviso de erro (foto da tela ajuda a corrigir) ---------- */
  var errBox = null, errT = null;
  window.addEventListener("error", function (e) {
    if (!e || !e.message) return;
    try {
      if (!errBox) {
        errBox = document.createElement("div");
        errBox.style.cssText = "position:absolute;left:40px;bottom:40px;max-width:1100px;padding:14px 20px;border-radius:12px;background:rgba(150,0,10,.92);color:#fff;font:600 20px/1.4 sans-serif;z-index:99999;white-space:pre-wrap;";
        document.body.appendChild(errBox);
      }
      var f = String(e.filename || "").split("/").pop();
      errBox.textContent = "Erro no app: " + e.message + (f ? "\n" + f + ":" + (e.lineno || 0) : "");
      errBox.style.display = "block";
      clearTimeout(errT); errT = setTimeout(function () { errBox.style.display = "none"; }, 15000);
    } catch (x) {}
  });

  /* ---------- sair ---------- */
  window.FlixTizenExit = function () {
    try { T.application.getCurrentApplication().exit(); return true; } catch (e) { return false; }
  };

  /* ---------- abrir trailer no app do YouTube ---------- */
  var YT_ID = "111299001912";
  window.FlixTizenYT = function (key, fail) {
    try {
      var data = [new T.ApplicationControlData("PAYLOAD", [JSON.stringify({ values: "v=" + key })])];
      var ac = new T.ApplicationControl("http://tizen.org/appcontrol/operation/view", "https://www.youtube.com/watch?v=" + key, null, null, data);
      T.application.launchAppControl(ac, YT_ID, function () {}, function () {
        try { T.application.launch(YT_ID, function () {}, fail); } catch (e) { fail(); }
      });
    } catch (e) { fail(); }
  };

  /* ---------- vídeo: <video> do navegador + reserva AVPlay ----------
     O app usa sempre o mesmo objeto (play, pause, currentTime, duration, eventos…).
     Arquivos que o navegador da TV não toca vão direto (ou depois do 1º erro) para o AVPlay. */
  var AV_EXT = /\.(mkv|avi|ts|flv|wmv|mpg|mpeg|vob)(\?|$)/i;
  window.FlixVideo = function (el) {
    var av = W && W.avplay, L = {}, mode = "html", url = "", tok = 0, obj = null;
    var st = { paused: true, ended: false, cur: 0, dur: NaN, err: null, prepared: false, seek: null, tried: {} };
    var soAv = "";                                          // endereço que só tocou no AVPlay: ao reconectar, vai direto para ele
    var api = {};

    function emit(t) {
      if (t === "playing") screenSaver(true);
      else if (t === "pause" || t === "ended" || t === "error") screenSaver(false);
      var l = L[t]; if (!l) return;
      var ev = { type: t, target: api };
      for (var i = 0; i < l.length; i++) {
        try { l[i].call(api, ev); } catch (e) { setTimeout(function () { throw e; }, 0); }
      }
    }
    ["loadedmetadata", "playing", "waiting", "pause", "play", "timeupdate", "ended", "error", "canplay", "seeked"].forEach(function (t) {
      el.addEventListener(t, function () {
        if (mode !== "html") return;
        if (t === "error" && av && url && !st.tried[url] && el.error && (el.error.code === 3 || el.error.code === 4)) { st.paused = false; toAv(); return; }
        emit(t);
      });
    });
    function avClass(on) {
      var c = document.documentElement.classList;
      if (on) c.add("avp"); else c.remove("avp");
    }
    function avStop() {
      tok++;
      try { av.stop(); } catch (e) {}
      try { av.close(); } catch (e) {}
    }
    function reset() {
      if (mode === "av") { avStop(); mode = "html"; avClass(false); }
      st.paused = true; st.ended = false; st.cur = 0; st.dur = NaN; st.err = null; st.prepared = false; st.seek = null;
      try { el.pause(); el.removeAttribute("src"); } catch (e) {}
      url = ""; screenSaver(false);
    }
    function fail() {
      avStop(); st.err = { code: 4 }; st.paused = true; emit("error");
    }
    function doSeek(t) {
      st.cur = Math.max(0, t);
      try { av.seekTo(Math.round(st.cur * 1000), function () { emit("seeked"); emit("timeupdate"); }, function () {}); } catch (e) {}
    }
    function toAv() {
      st.tried[url] = 1;
      try { el.pause(); el.removeAttribute("src"); el.load(); } catch (e) {}
      if (!obj) {
        obj = document.createElement("object");
        obj.type = "application/avplayer"; obj.id = "avplayer";
        obj.style.cssText = "position:absolute;left:0;top:0;width:1920px;height:1080px;";
        el.parentNode.insertBefore(obj, el);
      }
      mode = "av"; avClass(true);
      avStop();
      var my = ++tok;
      st.prepared = false; st.ended = false; st.cur = 0; st.dur = NaN; st.err = null;
      try {
        av.open(url);
        av.setDisplayRect(0, 0, 1920, 1080);
        try { av.setDisplayMethod("PLAYER_DISPLAY_MODE_LETTER_BOX"); } catch (e) {}
        av.setListener({
          onbufferingstart: function () { if (my === tok) emit("waiting"); },
          onbufferingcomplete: function () { if (my === tok && !st.paused) emit("playing"); },
          oncurrentplaytime: function (ms) { if (my !== tok) return; st.cur = ms / 1000; emit("timeupdate"); },
          onstreamcompleted: function () { if (my !== tok) return; st.ended = true; st.paused = true; try { av.stop(); } catch (e) {} emit("ended"); },
          onerror: function () { if (my === tok) fail(); },
          onevent: function () {}
        });
        emit("waiting");
        av.prepareAsync(function () {
          if (my !== tok) return;
          var d = 0; try { d = av.getDuration(); } catch (e) {}
          st.dur = d > 0 ? d / 1000 : Infinity; soAv = url;
          emit("loadedmetadata");                      // o app pode pedir para continuar de onde parou aqui
          st.prepared = true;
          if (!st.paused) { try { av.play(); } catch (e) {} emit("play"); emit("playing"); }
          if (st.seek != null) { var s = st.seek; st.seek = null; doSeek(s); }
        }, function () { if (my === tok) fail(); });
      } catch (e) { fail(); }
    }

    api.addEventListener = function (t, f) { (L[t] = L[t] || []).push(f); };
    api.removeEventListener = function (t, f) { var l = L[t]; if (l) { var i = l.indexOf(f); if (i >= 0) l.splice(i, 1); } };
    api.load = function () { if (mode === "html") el.load(); };
    api.play = function () {
      if (mode === "av") {
        st.paused = false;
        if (st.prepared) { if (st.ended) { st.ended = false; doSeek(0); } try { av.play(); } catch (e) {} emit("play"); emit("playing"); }
        return;
      }
      return el.play();
    };
    api.pause = function () {
      if (mode === "av") { if (!st.paused) { st.paused = true; if (st.prepared) try { av.pause(); } catch (e) {} emit("pause"); } return; }
      el.pause();
    };
    api.removeAttribute = function (n) { if (n === "src") reset(); else el.removeAttribute(n); };
    api.setAttribute = function (n, v) { if (n === "src") api.src = v; else el.setAttribute(n, v); };
    Object.defineProperty(api, "src", {
      get: function () { return url; },
      set: function (v) {
        reset(); url = String(v || ""); st.tried = {};
        if (url && av && (AV_EXT.test(url) || url === soAv)) { st.paused = false; toAv(); }
        else el.src = url;
      }
    });
    Object.defineProperty(api, "currentTime", {
      get: function () { return mode === "av" ? st.cur : el.currentTime; },
      set: function (v) { if (mode !== "av") { el.currentTime = v; return; } if (st.prepared) doSeek(v); else st.seek = v; }
    });
    Object.defineProperty(api, "duration", { get: function () { return mode === "av" ? st.dur : el.duration; } });
    Object.defineProperty(api, "paused", { get: function () { return mode === "av" ? st.paused : el.paused; } });
    Object.defineProperty(api, "ended", { get: function () { return mode === "av" ? st.ended : el.ended; } });
    Object.defineProperty(api, "error", { get: function () { return mode === "av" ? st.err : el.error; } });
    Object.defineProperty(api, "buffered", {
      get: function () { return mode === "av" ? { length: 0, start: function () { return 0; }, end: function () { return 0; } } : el.buffered; }
    });
    Object.defineProperty(api, "isAvplay", { get: function () { return mode === "av"; } });

    // app em segundo plano: AVPlay precisa ser suspenso e restaurado
    document.addEventListener("visibilitychange", function () {
      if (mode !== "av") return;
      try { if (document.hidden) av.suspend(); else av.restore(); } catch (e) {}
    });
    window.addEventListener("unload", function () { if (mode === "av") avStop(); screenSaver(false); });
    return api;
  };
})();
