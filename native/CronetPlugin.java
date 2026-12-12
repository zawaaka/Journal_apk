package app.journalka.test;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.provider.Settings;
import android.net.Uri;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.webkit.MimeTypeMap;

import androidx.core.content.FileProvider;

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

import java.io.File;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.io.FileOutputStream;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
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
            String bodyBase64 = call.getString("bodyBase64");
            boolean binaryResponse = "base64".equals(call.getString("responseType", "text"));
            int timeoutMs = call.getInt("timeoutMs", 30000);
            int maxBody = call.getInt("maxBody", binaryResponse ? 52428800 : 262144);

            Cb cb = new Cb(call, maxBody, binaryResponse);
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

            if (bodyBase64 != null) {
                byte[] raw = java.util.Base64.getDecoder().decode(bodyBase64);
                b.setUploadDataProvider(UploadDataProviders.create(raw), executor);
            } else if (body != null) {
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

    // ------------------------------------------------------------ хранилище ключ/значение

    private SharedPreferences kv() {
        return getContext().getSharedPreferences("journal_kv", Context.MODE_PRIVATE);
    }

    @PluginMethod
    public void kvGet(PluginCall call) {
        String key = call.getString("key");
        if (key == null) { call.reject("key is required"); return; }
        JSObject r = new JSObject();
        r.put("value", kv().getString(key, null));
        call.resolve(r);
    }

    @PluginMethod
    public void kvSet(PluginCall call) {
        String key = call.getString("key");
        String value = call.getString("value");
        if (key == null || value == null) { call.reject("key and value are required"); return; }
        if (!kv().edit().putString(key, value).commit()) { call.reject("не удалось записать"); return; }
        call.resolve();
    }

    @PluginMethod
    public void kvRemove(PluginCall call) {
        String key = call.getString("key");
        if (key == null) { call.reject("key is required"); return; }
        kv().edit().remove(key).commit();
        call.resolve();
    }

    // ------------------------------------------------------------ пароль под защитой Android Keystore (AES-GCM)

    private static final String KS = "AndroidKeyStore";
    private static final String KEY_ALIAS = "journal_secret_key";

    private SharedPreferences secrets() {
        return getContext().getSharedPreferences("journal_secrets", Context.MODE_PRIVATE);
    }

    private SecretKey secretKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(KS);
        ks.load(null);
        if (!ks.containsAlias(KEY_ALIAS)) {
            KeyGenerator g = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KS);
            g.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build());
            return g.generateKey();
        }
        return (SecretKey) ks.getKey(KEY_ALIAS, null);
    }

    @PluginMethod
    public void secretSet(PluginCall call) {
        String name = call.getString("name");
        String value = call.getString("value");
        if (name == null || value == null) { call.reject("name and value are required"); return; }
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, secretKey());
            byte[] ct = c.doFinal(value.getBytes(StandardCharsets.UTF_8));
            java.util.Base64.Encoder enc = java.util.Base64.getEncoder();
            String packed = enc.encodeToString(c.getIV()) + ":" + enc.encodeToString(ct);
            if (!secrets().edit().putString("s:" + name, packed).commit()) { call.reject("не удалось записать"); return; }
            call.resolve();
        } catch (Exception e) {
            call.reject("secretSet: " + e);
        }
    }

    @PluginMethod
    public void secretGet(PluginCall call) {
        String name = call.getString("name");
        if (name == null) { call.reject("name is required"); return; }
        JSObject r = new JSObject();
        String packed = secrets().getString("s:" + name, null);
        if (packed != null) {
            try {
                String[] parts = packed.split(":");
                java.util.Base64.Decoder dec = java.util.Base64.getDecoder();
                Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
                c.init(Cipher.DECRYPT_MODE, secretKey(), new GCMParameterSpec(128, dec.decode(parts[0])));
                r.put("value", new String(c.doFinal(dec.decode(parts[1])), StandardCharsets.UTF_8));
            } catch (Exception e) {
                // ключ пропал (восстановление из резервной копии, смена экрана блокировки): просто просим войти заново
                secrets().edit().remove("s:" + name).commit();
            }
        }
        call.resolve(r);
    }

    @PluginMethod
    public void secretRemove(PluginCall call) {
        String name = call.getString("name");
        if (name == null) { call.reject("name is required"); return; }
        secrets().edit().remove("s:" + name).commit();
        call.resolve();
    }

    // ------------------------------------------------------------ файлы заданий и ссылки

    private static String safeName(String s, String fallback) {
        String n = (s == null ? "" : s).replaceAll("[^\\p{L}\\p{N}._ -]", "_").trim();
        if (n.length() > 120) n = n.substring(n.length() - 120);
        if (n.isEmpty() || n.matches("\\.+")) n = fallback;
        return n;
    }

    private File tasksRoot() {
        return new File(getContext().getFilesDir(), "tasks");
    }

    @PluginMethod
    public void saveFile(PluginCall call) {
        String tid = call.getString("tid");
        String name = call.getString("name");
        String b64 = call.getString("base64");
        if (b64 == null) { call.reject("base64 is required"); return; }
        try {
            File dir = new File(tasksRoot(), safeName(tid, "task"));
            if (!dir.isDirectory() && !dir.mkdirs()) { call.reject("не удалось создать папку"); return; }
            File f = new File(dir, safeName(name, "file"));
            byte[] data = java.util.Base64.getDecoder().decode(b64);
            try (FileOutputStream o = new FileOutputStream(f)) {
                o.write(data);
            }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            JSObject r = new JSObject();
            r.put("path", f.getAbsolutePath());
            r.put("uri", uri.toString());
            r.put("size", data.length);
            call.resolve(r);
        } catch (Exception e) {
            call.reject("saveFile: " + e);
        }
    }

    @PluginMethod
    public void openFile(PluginCall call) {
        String path = call.getString("path");
        String name = call.getString("name", "");
        if (path == null) { call.reject("path is required"); return; }
        try {
            File f = new File(path).getCanonicalFile();
            String root = tasksRoot().getCanonicalPath() + File.separator;
            if (!f.getPath().startsWith(root) || !f.isFile()) { call.reject("файл не найден"); return; }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            String base = name.isEmpty() ? f.getName() : name;
            int dot = base.lastIndexOf('.');
            String mime = dot >= 0 ? MimeTypeMap.getSingleton().getMimeTypeFromExtension(base.substring(dot + 1).toLowerCase(Locale.ROOT)) : null;
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, mime != null ? mime : "*/*");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            JSObject r = new JSObject();
            try {
                getContext().startActivity(i);
                r.put("opened", true);
            } catch (ActivityNotFoundException e) {
                r.put("opened", false);
            }
            call.resolve(r);
        } catch (Exception e) {
            call.reject("openFile: " + e);
        }
    }

    // ------------------------------------------------------------ обновление приложения (APK с GitHub Releases)

    private File updatesDir() {
        File d = new File(getContext().getFilesDir(), "updates");
        if (!d.isDirectory()) d.mkdirs();
        return d;
    }

    @PluginMethod
    public void appInfo(PluginCall call) {
        try {
            PackageInfo pi = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            JSObject r = new JSObject();
            r.put("versionName", pi.versionName);
            r.put("versionCode", Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode);
            call.resolve(r);
        } catch (Exception e) {
            call.reject("appInfo: " + e);
        }
    }

    /** Качает APK в filesDir/updates/Journal.apk, шлёт событие updateProgress {got,total}, проверяет sha256 (если передан). */
    @PluginMethod
    public void downloadApk(PluginCall call) {
        final String url = call.getString("url");
        final String shaWant = call.getString("sha256", "").toLowerCase(Locale.ROOT).replace("sha256:", "").trim();
        if (url == null || !url.startsWith("https://github.com/")) { call.reject("недопустимая ссылка обновления"); return; }
        new Thread(() -> {
            File part = new File(updatesDir(), "Journal.apk.part"), out = new File(updatesDir(), "Journal.apk");
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(url).openConnection();
                c.setInstanceFollowRedirects(true);
                c.setConnectTimeout(15000);
                c.setReadTimeout(30000);
                c.setRequestProperty("User-Agent", "Journal-updater");
                if (c.getResponseCode() != 200) throw new Exception("сервер ответил " + c.getResponseCode());
                long total = c.getContentLengthLong(), got = 0, lastEmit = 0;
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                byte[] head = new byte[2];
                try (InputStream in = c.getInputStream(); FileOutputStream o = new FileOutputStream(part)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        if (got == 0 && n >= 2) { head[0] = buf[0]; head[1] = buf[1]; }
                        o.write(buf, 0, n);
                        md.update(buf, 0, n);
                        got += n;
                        long now = System.currentTimeMillis();
                        if (now - lastEmit > 250) {
                            lastEmit = now;
                            JSObject ev = new JSObject();
                            ev.put("got", got);
                            ev.put("total", total);
                            notifyListeners("updateProgress", ev);
                        }
                    }
                }
                if (got < 1_000_000 || (total > 0 && got != total) || head[0] != 'P' || head[1] != 'K') throw new Exception("файл повреждён или скачался не полностью");
                StringBuilder hex = new StringBuilder();
                for (byte b : md.digest()) hex.append(String.format("%02x", b));
                if (!shaWant.isEmpty() && !hex.toString().equals(shaWant)) throw new Exception("контрольная сумма не совпала");
                if (out.exists()) out.delete();
                if (!part.renameTo(out)) throw new Exception("не удалось сохранить файл");
                JSObject r = new JSObject();
                r.put("path", out.getAbsolutePath());
                r.put("size", got);
                call.resolve(r);
            } catch (Exception e) {
                part.delete();
                call.reject("Не вышло скачать: " + e.getMessage());
            } finally {
                if (c != null) c.disconnect();
            }
        }).start();
    }

    /** Открывает системный установщик. Если у приложения нет права ставить пакеты, ведёт в нужный экран настроек. */
    @PluginMethod
    public void installApk(PluginCall call) {
        try {
            File f = new File(updatesDir(), "Journal.apk");
            if (!f.isFile()) { call.reject("файл обновления не найден"); return; }
            JSObject r = new JSObject();
            if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) {
                Intent s = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()));
                s.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(s);
                r.put("needPermission", true);
                call.resolve(r);
                return;
            }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            r.put("started", true);
            call.resolve(r);
        } catch (Exception e) {
            call.reject("installApk: " + e);
        }
    }

    @PluginMethod
    public void clearUpdates(PluginCall call) {
        File[] fs = updatesDir().listFiles();
        if (fs != null) for (File x : fs) x.delete();
        call.resolve();
    }

    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
            call.reject("нужна ссылка http(s)");
            return;
        }
        JSObject r = new JSObject();
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            r.put("opened", true);
        } catch (ActivityNotFoundException e) {
            r.put("opened", false);
        } catch (Exception e) {
            call.reject("openUrl: " + e);
            return;
        }
        call.resolve(r);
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
        final boolean binary;
        final ByteArrayOutputStream out = new ByteArrayOutputStream();
        final AtomicBoolean timedOut = new AtomicBoolean(false);
        final List<String> cookieNames = new ArrayList<>();
        volatile ScheduledFuture<?> timeoutTask;
        long total = 0;
        int redirects = 0;

        Cb(PluginCall call, int maxBody, boolean binary) {
            this.call = call;
            this.maxBody = maxBody;
            this.binary = binary;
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
            if (binary) {
                res.put("body", java.util.Base64.getEncoder().encodeToString(out.toByteArray()));
                res.put("bodyEncoding", "base64");
            } else {
                res.put("body", new String(out.toByteArray(), StandardCharsets.UTF_8));
                res.put("bodyEncoding", "utf8");
            }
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
