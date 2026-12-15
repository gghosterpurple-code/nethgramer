package com.nethgram.app;

import android.content.Context;
import android.content.res.AssetManager;
import android.net.Uri;
import android.webkit.WebResourceResponse;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.Map;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * Клиент мессенджера (client.html) лежит на телефоне, а не скачивается при каждом запуске.
 * Сначала берётся последняя скачанная версия, если её нет — версия, встроенная в APK.
 * В фоне приложение спрашивает у сервера sha1 текущего клиента и, если он новее,
 * тихо скачивает его. Страница показывает «Доступна новая версия», при следующем запуске
 * новая версия откроется сама.
 */
final class ClientShell {
    private static final String BUNDLED = "web/client.html";
    private static final int MIN_BYTES = 50_000;
    private static final int MAX_BYTES = 20 * 1024 * 1024;

    private final AssetManager assets;
    private final OkHttpClient http;
    private final String server, host;
    private final File file, hashFile;
    private String bundledHash;

    ClientShell(Context context, String serverUrl, OkHttpClient http) {
        this.assets = context.getAssets();
        this.http = http;
        this.server = serverUrl.replaceAll("/+$", "");
        this.host = Uri.parse(serverUrl).getHost();
        File dir = new File(context.getFilesDir(), "shell");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        file = new File(dir, "client.html");
        hashFile = new File(dir, "client.sha1");
    }

    /** Запрос самой страницы мессенджера: https://сервер/ или /index.html (с любыми ?параметрами) */
    boolean isShell(Uri url, String method) {
        if (!"GET".equalsIgnoreCase(method) || !"https".equals(url.getScheme()) || !host.equals(url.getHost())) return false;
        String p = url.getPath();
        return p == null || p.isEmpty() || p.equals("/") || p.equals("/index.html");
    }

    WebResourceResponse open() {
        InputStream in = null;
        try {
            if (file.length() >= MIN_BYTES) in = new FileInputStream(file);
        } catch (IOException ignored) {
            in = null;
        }
        if (in == null) {
            try {
                in = assets.open(BUNDLED);
            } catch (IOException e) {
                return null; // клиента в APK нет — страница загрузится с сервера, как раньше
            }
        }
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse("text/html", "UTF-8", 200, "OK", headers, in);
    }

    /** sha1 той версии, что сейчас открывается */
    private synchronized String currentHash() {
        if (file.length() >= MIN_BYTES) {
            String h = readText(hashFile);
            if (h != null && h.matches("[0-9a-f]{40}")) return h;
            try (InputStream in = new FileInputStream(file)) {
                return sha1(readAll(in));
            } catch (IOException e) {
                return "";
            }
        }
        if (bundledHash == null) {
            try (InputStream in = assets.open(BUNDLED)) {
                bundledHash = sha1(readAll(in));
            } catch (IOException e) {
                bundledHash = "";
            }
        }
        return bundledHash;
    }

    /**
     * Проверяет и скачивает новую версию. Блокирует поток — вызывать только в фоне.
     * @return true, если скачана новая версия
     */
    boolean update() {
        try {
            String remote;
            try (Response r = http.newCall(new Request.Builder().url(server + "/app/client-version").build()).execute()) {
                ResponseBody body = r.body();
                if (!r.isSuccessful() || body == null) return false;
                remote = new JSONObject(body.string()).optString("v");
            }
            if (!remote.matches("[0-9a-f]{40}") || remote.equals(currentHash())) return false;

            byte[] data;
            try (Response r = http.newCall(new Request.Builder().url(server + "/").header("Cache-Control", "no-cache").build()).execute()) {
                ResponseBody body = r.body();
                if (!r.isSuccessful() || body == null) return false;
                if (body.contentLength() > MAX_BYTES) return false;
                data = body.bytes();
            }
            // защита от обрезанной или чужой страницы (например, заглушки хостинга)
            if (data.length < MIN_BYTES || data.length > MAX_BYTES || !remote.equals(sha1(data))) return false;
            String tail = new String(data, Math.max(0, data.length - 2048), Math.min(2048, data.length), StandardCharsets.UTF_8);
            if (!tail.contains("</html>")) return false;

            synchronized (this) {
                File tmp = new File(file.getPath() + ".tmp");
                try (FileOutputStream out = new FileOutputStream(tmp)) {
                    out.write(data);
                    out.getFD().sync();
                }
                if (!tmp.renameTo(file)) {
                    //noinspection ResultOfMethodCallIgnored
                    tmp.delete();
                    return false;
                }
                writeText(hashFile, remote);
            }
            return true;
        } catch (Exception e) {
            return false; // нет сети или сервер ещё просыпается — проверим позже
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        return out.toByteArray();
    }

    private static String sha1(byte[] data) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-1").digest(data);
            StringBuilder sb = new StringBuilder(40);
            for (byte b : d) sb.append(String.format("%02x", b));
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            return "";
        }
    }

    private static String readText(File f) {
        try (InputStream in = new FileInputStream(f)) {
            return new String(readAll(in), StandardCharsets.UTF_8).trim();
        } catch (IOException e) {
            return null;
        }
    }

    private static void writeText(File f, String s) {
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(s.getBytes(StandardCharsets.UTF_8));
        } catch (IOException ignored) {
            // без файла хэш просто посчитается заново
        }
    }
}
