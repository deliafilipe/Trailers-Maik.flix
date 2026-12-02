package com.filipe.controlelg;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

/** Tela única: a interface é uma página (assets/www) e o Java faz a conversa com a TV. */
public class MainActivity extends Activity implements LgTv.Listener {
    private WebView web;
    private LgTv tv;
    private Vibrator vib;
    private boolean ready, started;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        Window w = getWindow();
        w.setStatusBarColor(Color.parseColor("#0b0b10"));
        w.setNavigationBarColor(Color.parseColor("#0b0b10"));
        tv = new LgTv(this, this);
        vib = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0b0b10"));
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);   // ícones dos apps vêm da TV (http)
        s.setTextZoom(100);
        web.setWebViewClient(new WebViewClient() {
            @Override public void onPageFinished(WebView v, String url) { ready = true; }
        });
        web.addJavascriptInterface(new Bridge(), "TV");
        web.loadUrl("file:///android_asset/www/index.html");
        setContentView(web);
    }

    @Override protected void onStart() {
        super.onStart();
        if (started) js("App.resume()");
        started = true;
    }

    @Override protected void onStop() {
        super.onStop();
        tv.disconnect();
    }

    @Override protected void onDestroy() {
        tv.disconnect();
        super.onDestroy();
    }

    // botões de volume do celular controlam o volume da TV
    @Override public boolean dispatchKeyEvent(KeyEvent e) {
        int k = e.getKeyCode();
        if ((k == KeyEvent.KEYCODE_VOLUME_UP || k == KeyEvent.KEYCODE_VOLUME_DOWN) && tv.isConnected()) {
            if (e.getAction() == KeyEvent.ACTION_DOWN) {
                tv.request(k == KeyEvent.KEYCODE_VOLUME_UP ? "ssap://audio/volumeUp" : "ssap://audio/volumeDown", null, null);
                buzz(12);
            }
            return true;
        }
        return super.dispatchKeyEvent(e);
    }

    @Override public void onBackPressed() { js("App.back()"); }

    private void buzz(int ms) {
        if (vib == null) return;
        try {
            if (Build.VERSION.SDK_INT >= 26) vib.vibrate(VibrationEffect.createOneShot(ms, 80));
            else vib.vibrate(ms);
        } catch (Exception ignored) {}
    }

    private void js(final String code) {
        web.post(() -> web.evaluateJavascript(code, null));
    }

    @Override public void onState(String state, String info) {
        js("App.onState(" + JSONObject.quote(state) + "," + JSONObject.quote(info == null ? "" : info) + ")");
    }

    @Override public void onMessage(String id, String json) {
        js("App.onMsg(" + JSONObject.quote(id) + "," + json + ")");
    }

    /** O que a página pode chamar (window.TV.*). */
    class Bridge {
        @JavascriptInterface public void discover() {
            Discovery.run(MainActivity.this, json -> js("App.onFound(" + json + ")"));
        }
        @JavascriptInterface public void connect(String ip) { tv.connect(ip.trim()); }
        @JavascriptInterface public void disconnect() { tv.disconnect(); }
        @JavascriptInterface public String req(String uri, String payload, String id) { return tv.request(uri, payload, id); }
        @JavascriptInterface public String sub(String uri, String payload, String id) { return tv.subscribe(uri, payload, id); }
        @JavascriptInterface public void btn(String name) { tv.button(name); }
        @JavascriptInterface public void move(double dx, double dy) { tv.move(dx, dy, false); }
        @JavascriptInterface public void click() { tv.click(); }
        @JavascriptInterface public void scroll(double dx, double dy) { tv.scroll(dx, dy); }
        @JavascriptInterface public boolean wake(String ip) { return tv.wake(ip); }
        @JavascriptInterface public boolean hasMac(String ip) { return tv.hasMac(ip); }
        @JavascriptInterface public String lastIp() { return tv.lastIp(); }
        @JavascriptInterface public void forget(String ip) { tv.forget(ip); }
        @JavascriptInterface public boolean connected() { return tv.isConnected(); }
        @JavascriptInterface public void buzz(int ms) { MainActivity.this.buzz(ms); }
        @JavascriptInterface public String version() { return BuildConfig.VERSION_NAME; }
        @JavascriptInterface public void exit() { runOnUiThread(() -> finish()); }
    }
}
