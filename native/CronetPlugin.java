package app.journalka.test;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.chromium.net.CronetEngine;
import org.chromium.net.CronetException;
import org.chromium.net.UploadDataProviders;
import org.chromium.net.UrlRequest;
import org.chromium.net.UrlResponseInfo;
import org.json.JSONArray;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * HTTP-запросы через Cronet (сетевой стек Chrome), чтобы TLS/HTTP2-отпечаток был как у настоящего браузера.
 * Cronet сам не ведёт куки, поэтому здесь простое хранилище кук по хосту (в памяти).
 */
@CapacitorPlugin(name = "Cronet")
public class CronetPlugin extends Plugin {

    private static final String UA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) "
            + "Chrome/119.0.0.0 Mobile Safari/537.36";

    private CronetEngine engine;
    private final Executor executor = Executors.newCachedThreadPool();
    private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor();
    private final Map<String, Map<String, String>> jar = new ConcurrentHashMap<>();

    @Override
    public void load() {
        engine = new CronetEngine.Builder(getContext())
                .enableHttp2(true)
                .enableQuic(false)      // curl_cffi на ПК тоже ходит по HTTP/2 поверх TCP
                .enableBrotli(true)
                .setUserAgent(UA)
                .build();
    }

    @PluginMethod
    public void clearCookies(PluginCall call) {
        jar.clear();
        call.resolve();
    }

    @PluginMethod
    public void request(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("url is required");
            return;
        }
        try {
            String method = call.getString("method", "GET").toUpperCase(Locale.ROOT);
            JSObject headers = call.getObject("headers", new JSObject());
            String body = call.getString("body");
            int timeoutMs = call.getInt("timeoutMs", 30000);
            int maxBody = call.getInt("maxBody", 262144);

            Cb cb = new Cb(call, maxBody);
            UrlRequest.Builder b = engine.newUrlRequestBuilder(url, cb, executor);
            b.setHttpMethod(method);

            Iterator<String> keys = headers.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                String v = headers.getString(k);
                if (v != null) b.addHeader(k, v);
            }
            String cookie = cookieHeader(url);
            if (cookie != null) b.addHeader("Cookie", cookie);

            if (body != null) {
                b.setUploadDataProvider(UploadDataProviders.create(body.getBytes(StandardCharsets.UTF_8)), executor);
            }

            UrlRequest req = b.build();
            cb.timeoutTask = timer.schedule(() -> {
                cb.timedOut.set(true);
                req.cancel();
            }, timeoutMs, TimeUnit.MILLISECONDS);
            req.start();
        } catch (Exception e) {
            call.reject("request setup failed: " + e);
        }
    }

    // ------------------------------------------------------------ куки

    private static String hostOf(String url) {
        try {
            return URI.create(url).getHost();
        } catch (Exception e) {
            return null;
        }
    }

    private String cookieHeader(String url) {
        String host = hostOf(url);
        if (host == null) return null;
        Map<String, String> c = jar.get(host);
        if (c == null || c.isEmpty()) return null;
        StringBuilder sb = new StringBuilder();
        synchronized (c) {
            for (Map.Entry<String, String> e : c.entrySet()) {
                if (sb.length() > 0) sb.append("; ");
                sb.append(e.getKey()).append('=').append(e.getValue());
            }
        }
        return sb.toString();
    }

    /** Разбирает Set-Cookie из ответа. Имена найденных кук добавляет в names (значения наружу не отдаём). */
    private void storeCookies(UrlResponseInfo info, List<String> names) {
        String host = hostOf(info.getUrl());
        if (host == null) return;
        Map<String, String> c = jar.computeIfAbsent(host, h -> java.util.Collections.synchronizedMap(new LinkedHashMap<>()));
        for (Map.Entry<String, String> h : info.getAllHeadersAsList()) {
            if (!"set-cookie".equalsIgnoreCase(h.getKey())) continue;
            String[] parts = h.getValue().split(";");
            int eq = parts[0].indexOf('=');
            if (eq <= 0) continue;
            String name = parts[0].substring(0, eq).trim();
            String val = parts[0].substring(eq + 1).trim();
            boolean expired = val.isEmpty();
            for (int i = 1; i < parts.length; i++) {
                String a = parts[i].trim().toLowerCase(Locale.ROOT);
                if (a.equals("max-age=0") || a.startsWith("max-age=-") || (a.startsWith("expires=") && a.contains("1970"))) {
                    expired = true;
                }
            }
            if (expired) c.remove(name);
            else c.put(name, val);
            if (!names.contains(name)) names.add(name);
        }
    }

    // ------------------------------------------------------------ колбэки Cronet

    private class Cb extends UrlRequest.Callback {
        final PluginCall call;
        final int maxBody;
        final ByteArrayOutputStream out = new ByteArrayOutputStream();
        final AtomicBoolean timedOut = new AtomicBoolean(false);
        final List<String> cookieNames = new ArrayList<>();
        volatile ScheduledFuture<?> timeoutTask;
        long total = 0;
        int redirects = 0;

        Cb(PluginCall call, int maxBody) {
            this.call = call;
            this.maxBody = maxBody;
        }

        private void stopTimer() {
            ScheduledFuture<?> t = timeoutTask;
            if (t != null) t.cancel(false);
        }

        @Override
        public void onRedirectReceived(UrlRequest r, UrlResponseInfo info, String newUrl) {
            storeCookies(info, cookieNames);
            if (++redirects > 10) {
                r.cancel();
                return;
            }
            r.followRedirect();
        }

        @Override
        public void onResponseStarted(UrlRequest r, UrlResponseInfo info) {
            storeCookies(info, cookieNames);
            r.read(ByteBuffer.allocateDirect(32 * 1024));
        }

        @Override
        public void onReadCompleted(UrlRequest r, UrlResponseInfo info, ByteBuffer buf) {
            buf.flip();
            int n = buf.remaining();
            total += n;
            int room = maxBody - out.size();
            if (room > 0) {
                byte[] chunk = new byte[Math.min(n, room)];
                buf.get(chunk);
                out.write(chunk, 0, chunk.length);
            }
            buf.clear();
            r.read(buf);
        }

        @Override
        public void onSucceeded(UrlRequest r, UrlResponseInfo info) {
            stopTimer();
            JSObject res = new JSObject();
            res.put("status", info.getHttpStatusCode());
            res.put("url", info.getUrl());
            res.put("protocol", info.getNegotiatedProtocol());
            JSObject hs = new JSObject();
            for (Map.Entry<String, String> h : info.getAllHeadersAsList()) {
                String k = h.getKey().toLowerCase(Locale.ROOT);
                if (k.equals("set-cookie")) continue;
                String prev = hs.getString(k);
                hs.put(k, prev == null ? h.getValue() : prev + ", " + h.getValue());
            }
            res.put("headers", hs);
            res.put("setCookieNames", new JSONArray(cookieNames));
            res.put("body", new String(out.toByteArray(), StandardCharsets.UTF_8));
            res.put("bodyBytes", total);
            res.put("truncated", total > out.size());
            call.resolve(res);
        }

        @Override
        public void onFailed(UrlRequest r, UrlResponseInfo info, CronetException error) {
            stopTimer();
            call.reject("network error: " + error);
        }

        @Override
        public void onCanceled(UrlRequest r, UrlResponseInfo info) {
            stopTimer();
            call.reject(timedOut.get() ? "timeout" : "canceled (too many redirects?)");
        }
    }
}
