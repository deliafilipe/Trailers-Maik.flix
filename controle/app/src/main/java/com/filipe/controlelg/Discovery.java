package com.filipe.controlelg;

import android.content.Context;
import android.net.wifi.WifiManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Procura TVs LG na rede de casa (SSDP, o mesmo "anúncio" que o app LG ThinQ usa). */
public class Discovery {
    public interface Done { void onDone(String json); }

    private static final String[] TARGETS = {
            "urn:lge-com:service:webos-second-screen:1",
            "urn:schemas-upnp-org:device:MediaRenderer:1"
    };

    public static void run(final Context ctx, final Done done) {
        new Thread(() -> {
            Map<String, String> found = new LinkedHashMap<>();   // ip -> nome
            WifiManager wm = (WifiManager) ctx.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            WifiManager.MulticastLock lock = null;
            try {
                if (wm != null) { lock = wm.createMulticastLock("controle-lg"); lock.setReferenceCounted(false); lock.acquire(); }
                DatagramSocket s = new DatagramSocket();
                s.setSoTimeout(700);
                InetAddress group = InetAddress.getByName("239.255.255.250");
                Map<String, String> loc = new LinkedHashMap<>();
                long end = System.currentTimeMillis() + 3500;
                int sent = 0;
                while (System.currentTimeMillis() < end) {
                    if (sent < 3) {
                        for (String st : TARGETS) {
                            String msg = "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: " + st + "\r\n\r\n";
                            byte[] b = msg.getBytes("US-ASCII");
                            s.send(new DatagramPacket(b, b.length, group, 1900));
                        }
                        sent++;
                    }
                    try {
                        byte[] buf = new byte[2048];
                        DatagramPacket p = new DatagramPacket(buf, buf.length);
                        s.receive(p);
                        String r = new String(p.getData(), 0, p.getLength(), "UTF-8");
                        String ip = p.getAddress().getHostAddress();
                        String low = r.toLowerCase();
                        boolean lg = low.contains("webos") || low.contains("lge") || low.contains("lg electronics");
                        if (!lg || loc.containsKey(ip)) continue;
                        Matcher m = Pattern.compile("(?im)^location:\\s*(\\S+)").matcher(r);
                        loc.put(ip, m.find() ? m.group(1) : "");
                    } catch (SocketTimeoutException ignored) {}
                }
                s.close();
                for (Map.Entry<String, String> e : loc.entrySet()) found.put(e.getKey(), friendlyName(e.getValue()));
            } catch (Exception ignored) {
            } finally {
                if (lock != null) try { lock.release(); } catch (Exception ignored) {}
            }
            JSONArray a = new JSONArray();
            for (Map.Entry<String, String> e : found.entrySet()) {
                try { a.put(new JSONObject().put("ip", e.getKey()).put("name", e.getValue())); } catch (Exception ignored) {}
            }
            done.onDone(a.toString());
        }).start();
    }

    private static String friendlyName(String location) {
        if (location == null || location.length() == 0) return "TV LG";
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(location).openConnection();
            c.setConnectTimeout(1500);
            c.setReadTimeout(1500);
            InputStream in = c.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] b = new byte[4096];
            int n;
            while ((n = in.read(b)) > 0 && out.size() < 65536) out.write(b, 0, n);
            in.close();
            Matcher m = Pattern.compile("<friendlyName>([^<]+)</friendlyName>").matcher(out.toString("UTF-8"));
            if (m.find()) return m.group(1).trim();
        } catch (Exception ignored) {}
        return "TV LG";
    }
}
