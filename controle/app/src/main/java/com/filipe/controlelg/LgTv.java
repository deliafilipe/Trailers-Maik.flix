package com.filipe.controlelg;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.io.InputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/**
 * Conversa com a TV LG (webOS) pela rede local, pelo mesmo protocolo do app LG ThinQ:
 * WebSocket na porta 3001 (wss) ou 3000 (ws), pareamento com aceite na tela da TV,
 * e um segundo WebSocket ("pointer") para as teclas do controle e o touchpad.
 */
public class LgTv {
    public interface Listener {
        void onState(String state, String info);          // connecting | prompt | connected | closed | error
        void onMessage(String id, String json);           // resposta de um pedido ou de uma assinatura
    }

    private final Context ctx;
    private final Listener listener;
    private final SharedPreferences prefs;
    private final OkHttpClient http;
    private final AtomicInteger seq = new AtomicInteger(1);
    private final Map<String, Boolean> internal = new HashMap<>();

    private WebSocket ws, pointer;
    private String ip;
    private boolean secure, registered, pointerOpening;
    private int gen = 0;

    public LgTv(Context ctx, Listener l) {
        this.ctx = ctx.getApplicationContext();
        this.listener = l;
        this.prefs = ctx.getSharedPreferences("tv", Context.MODE_PRIVATE);
        this.http = buildClient();
    }

    // A TV usa certificado próprio (autoassinado); a conexão é só dentro da rede de casa.
    private static OkHttpClient buildClient() {
        OkHttpClient.Builder b = new OkHttpClient.Builder()
                .connectTimeout(4, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.SECONDS)
                .pingInterval(15, TimeUnit.SECONDS);
        try {
            X509TrustManager tm = new X509TrustManager() {
                public void checkClientTrusted(X509Certificate[] c, String a) {}
                public void checkServerTrusted(X509Certificate[] c, String a) {}
                public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            };
            SSLContext sc = SSLContext.getInstance("TLS");
            sc.init(null, new TrustManager[]{tm}, new SecureRandom());
            SSLSocketFactory sf = sc.getSocketFactory();
            b.sslSocketFactory(sf, tm).hostnameVerifier((h, s) -> true);
        } catch (Exception ignored) {}
        return b.build();
    }

    public String ip() { return ip; }
    public boolean isConnected() { return ws != null && registered; }

    public synchronized void connect(String ip) {
        disconnect();
        this.ip = ip;
        gen++;
        listener.onState("connecting", ip);
        open(true, gen);
    }

    public synchronized void disconnect() {
        gen++;
        registered = false;
        if (pointer != null) { pointer.close(1000, null); pointer = null; }
        if (ws != null) { ws.close(1000, null); ws = null; }
    }

    private void open(final boolean sec, final int g) {
        secure = sec;
        String url = sec ? "wss://" + ip + ":3001/" : "ws://" + ip + ":3000/";
        Request r = new Request.Builder().url(url).build();
        http.newWebSocket(r, new WebSocketListener() {
            boolean opened;
            @Override public void onOpen(WebSocket w, Response resp) {
                synchronized (LgTv.this) {
                    if (g != gen) { w.close(1000, null); return; }
                    opened = true; ws = w;
                }
                register(w);
            }
            @Override public void onMessage(WebSocket w, String text) {
                if (g != gen) return;
                handle(text);
            }
            @Override public void onClosed(WebSocket w, int code, String reason) { lost(g, opened, sec, "closed"); }
            @Override public void onFailure(WebSocket w, Throwable t, Response resp) { lost(g, opened, sec, String.valueOf(t.getMessage())); }
        });
    }

    private void lost(int g, boolean opened, boolean sec, String why) {
        synchronized (this) { if (g != gen) return; }
        if (!opened && sec) { open(false, g); return; }   // TVs mais antigas: só porta 3000
        synchronized (this) { ws = null; pointer = null; registered = false; }
        listener.onState(opened ? "closed" : "error", why);
    }

    private void register(WebSocket w) {
        try {
            JSONObject p = new JSONObject(readAsset("reg.json"));
            String key = prefs.getString("key:" + ip, null);
            if (key != null) p.put("client-key", key);
            JSONObject m = new JSONObject();
            m.put("type", "register");
            m.put("id", "register_0");
            m.put("payload", p);
            w.send(m.toString());
        } catch (Exception e) {
            listener.onState("error", "reg: " + e.getMessage());
        }
    }

    private void handle(String text) {
        try {
            JSONObject o = new JSONObject(text);
            String type = o.optString("type"), id = o.optString("id");
            JSONObject pl = o.optJSONObject("payload");
            if ("register_0".equals(id)) {
                if ("registered".equals(type)) {
                    if (pl != null && pl.has("client-key")) prefs.edit().putString("key:" + ip, pl.getString("client-key")).putString("last", ip).apply();
                    registered = true;
                    listener.onState("connected", ip);
                    openPointer();
                    request("ssap://com.webos.service.connectionmanager/getinfo", null, "_mac");
                } else if (pl != null && "PROMPT".equals(pl.optString("pairingType"))) {
                    listener.onState("prompt", ip);
                } else if ("error".equals(type)) {
                    prefs.edit().remove("key:" + ip).apply();
                    listener.onState("error", o.optString("error", "recusado"));
                }
                return;
            }
            if ("_mac".equals(id) && pl != null) { saveMac(pl); return; }
            if ("_ptr".equals(id) && pl != null) {
                String path = pl.optString("socketPath", "");
                if (path.length() > 0) connectPointer(path); else pointerOpening = false;
                return;
            }
            listener.onMessage(id, text);
        } catch (Exception ignored) {}
    }

    private void saveMac(JSONObject pl) {
        StringBuilder sb = new StringBuilder();
        for (String k : new String[]{"wiredInfo", "wifiInfo"}) {
            JSONObject i = pl.optJSONObject(k);
            String mac = i == null ? "" : i.optString("macAddress", "");
            if (mac.length() >= 12) { if (sb.length() > 0) sb.append(','); sb.append(mac); }
        }
        if (sb.length() > 0) prefs.edit().putString("mac:" + ip, sb.toString()).apply();
    }

    /** Pedido ssap://… (payload em JSON ou null). A resposta volta em onMessage com o mesmo id. */
    public String request(String uri, String payloadJson, String id) {
        return send("request", uri, payloadJson, id);
    }
    public String subscribe(String uri, String payloadJson, String id) {
        return send("subscribe", uri, payloadJson, id);
    }

    private String send(String type, String uri, String payloadJson, String id) {
        if (id == null || id.length() == 0) id = "r" + seq.incrementAndGet();
        WebSocket w = ws;
        if (w == null || !registered) return id;
        try {
            JSONObject m = new JSONObject();
            m.put("type", type);
            m.put("id", id);
            m.put("uri", uri);
            if (payloadJson != null && payloadJson.length() > 0) m.put("payload", new JSONObject(payloadJson));
            w.send(m.toString());
        } catch (Exception ignored) {}
        return id;
    }

    // ---------- teclas e touchpad ----------
    private synchronized void openPointer() {
        if (pointer != null || pointerOpening || !registered) return;
        pointerOpening = true;
        request("ssap://com.webos.service.networkinput/getPointerInputSocket", null, "_ptr");
    }

    private void connectPointer(String path) {
        final int g = gen;
        http.newWebSocket(new Request.Builder().url(path).build(), new WebSocketListener() {
            @Override public void onOpen(WebSocket w, Response r) {
                synchronized (LgTv.this) {
                    pointerOpening = false;
                    if (g != gen) { w.close(1000, null); return; }
                    pointer = w;
                }
            }
            @Override public void onClosed(WebSocket w, int c, String r) { drop(w); }
            @Override public void onFailure(WebSocket w, Throwable t, Response r) { drop(w); }
            private void drop(WebSocket w) {
                synchronized (LgTv.this) { pointerOpening = false; if (pointer == w) pointer = null; }
            }
        });
    }

    private void ptr(String msg) {
        WebSocket p = pointer;
        if (p != null) p.send(msg);
        else openPointer();
    }
    public void button(String name) { ptr("type:button\nname:" + name + "\n\n"); }
    public void move(double dx, double dy, boolean down) {
        ptr("type:move\ndx:" + dx + "\ndy:" + dy + "\ndown:" + (down ? 1 : 0) + "\n\n");
    }
    public void click() { ptr("type:click\n\n"); }
    public void scroll(double dx, double dy) { ptr("type:scroll\ndx:" + dx + "\ndy:" + dy + "\n\n"); }

    // ---------- ligar pela rede (Wake-on-LAN) ----------
    public boolean wake(String forIp) {
        String macs = prefs.getString("mac:" + forIp, "");
        if (macs.length() == 0) return false;
        final String[] list = macs.split(",");
        new Thread(() -> {
            for (int round = 0; round < 3; round++) {
                for (String mac : list) {
                    try { sendMagic(mac, forIp); } catch (Exception ignored) {}
                }
                try { Thread.sleep(300); } catch (InterruptedException ignored) {}
            }
        }).start();
        return true;
    }

    private static void sendMagic(String mac, String ip) throws Exception {
        String hex = mac.replaceAll("[^0-9A-Fa-f]", "");
        byte[] m = new byte[6];
        for (int i = 0; i < 6; i++) m[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        byte[] pkt = new byte[6 + 16 * 6];
        for (int i = 0; i < 6; i++) pkt[i] = (byte) 0xff;
        for (int i = 6; i < pkt.length; i += 6) System.arraycopy(m, 0, pkt, i, 6);
        String bc = ip.substring(0, ip.lastIndexOf('.')) + ".255";
        DatagramSocket s = new DatagramSocket();
        s.setBroadcast(true);
        for (String dst : new String[]{"255.255.255.255", bc, ip}) {
            for (int port : new int[]{9, 7}) {
                s.send(new DatagramPacket(pkt, pkt.length, InetAddress.getByName(dst), port));
            }
        }
        s.close();
    }

    public boolean hasMac(String forIp) { return prefs.getString("mac:" + forIp, "").length() > 0; }
    public String lastIp() { return prefs.getString("last", ""); }
    public void forget(String forIp) {
        prefs.edit().remove("key:" + forIp).remove("mac:" + forIp).apply();
        if (forIp.equals(prefs.getString("last", ""))) prefs.edit().remove("last").apply();
    }

    private String readAsset(String name) throws Exception {
        InputStream in = ctx.getAssets().open(name);
        byte[] buf = new byte[in.available()];
        int n = 0, r;
        while (n < buf.length && (r = in.read(buf, n, buf.length - n)) > 0) n += r;
        in.close();
        return new String(buf, 0, n, "UTF-8");
    }
}
