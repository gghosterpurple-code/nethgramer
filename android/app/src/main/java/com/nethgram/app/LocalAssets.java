package com.nethgram.app;

import android.content.res.AssetManager;
import android.net.Uri;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * Отдаёт файлы без ожидания сети:
 * 1) картинки, подарки и стикеры, встроенные в APK;
 * 2) то, что уже скачивалось раньше (дисковый кэш приложения);
 * 3) остальное скачивает один раз и кладёт в кэш.
 * Библиотека анимаций (lottie) встроена в APK, шрифт Roboto берётся системный.
 */
final class LocalAssets {
    private static final Pattern PATH = Pattern.compile("^/(assets|gifts|stickers|ustickers)/([A-Za-z0-9._-]+)$");
    private static final String LOTTIE_URL = "https://cdnjs.cloudflare.com/ajax/libs/lottie-web/5.12.2/lottie.min.js";
    private static final long REFRESH_MS = 3L * 24 * 3600 * 1000;   // подарки и картинки перепроверяем раз в 3 дня
    private static final long MAX_FILE = 8L * 1024 * 1024;
    private static final long CACHE_LIMIT = 150L * 1024 * 1024, CACHE_TRIM_TO = 100L * 1024 * 1024;

    private final AssetManager manager;
    private final String host, server;
    private final File cacheDir;
    private final OkHttpClient http;
    private final Map<String, Set<String>> index = new HashMap<>();
    private final Set<String> refreshing = new HashSet<>();
    private final ExecutorService background = Executors.newSingleThreadExecutor();

    LocalAssets(AssetManager manager, String serverUrl, File cacheRoot, OkHttpClient http) {
        this.manager = manager;
        this.server = serverUrl.replaceAll("/+$", "");
        this.host = Uri.parse(serverUrl).getHost();
        this.cacheDir = new File(cacheRoot, "web");
        this.http = http;
    }

    WebResourceResponse open(Uri url, String method) {
        if (!"GET".equalsIgnoreCase(method)) return null;
        String s = url.toString();
        if (s.equals(LOTTIE_URL)) return asset("web/lib/lottie.min.js", "application/javascript");
        // Roboto есть в Android: стиль Google Fonts не нужен, страница не ждёт сеть
        if ("fonts.googleapis.com".equals(url.getHost())) {
            return response("text/css", new ByteArrayInputStream(new byte[0]));
        }
        if (!"https".equals(url.getScheme()) || !host.equals(url.getHost())) return null;
        String path = url.getPath();
        if (path == null) return null;
        Matcher m = PATH.matcher(path);
        if (!m.matches()) return null;
        String dir = m.group(1), file = m.group(2), mime = mimeOf(file);

        if (!dir.equals("ustickers") && files(dir).contains(file)) {
            WebResourceResponse r = asset("web/" + dir + "/" + file, mime);
            if (r != null) return r;
        }
        File cached = new File(new File(cacheDir, dir), file);
        if (cached.isFile() && cached.length() > 0) {
            // пользовательские стикеры не меняются, остальное изредка обновляем в фоне
            if (!dir.equals("ustickers") && System.currentTimeMillis() - cached.lastModified() > REFRESH_MS) refreshLater(path, cached);
            try {
                return response(mime, new FileInputStream(cached));
            } catch (IOException ignored) {
                // файл пропал — скачаем заново
            }
        }
        // Метод вызывается не в главном потоке, поэтому можно скачать прямо здесь
        byte[] data = download(path, cached);
        return data == null ? null : response(mime, new ByteArrayInputStream(data));
    }

    private byte[] download(String path, File target) {
        try (Response r = http.newCall(new Request.Builder().url(server + path).build()).execute()) {
            ResponseBody body = r.body();
            if (!r.isSuccessful() || body == null || body.contentLength() > MAX_FILE) return null;
            byte[] data = body.bytes();
            if (data.length == 0 || data.length > MAX_FILE) return null;
            save(target, data);
            return data;
        } catch (Exception e) {
            return null; // пусть WebView попробует сам
        }
    }

    private void refreshLater(String path, File target) {
        synchronized (refreshing) {
            if (!refreshing.add(path)) return;
        }
        background.execute(() -> {
            download(path, target);
            synchronized (refreshing) {
                refreshing.remove(path);
            }
        });
    }

    private static void save(File target, byte[] data) {
        File dir = target.getParentFile();
        if (dir != null && !dir.isDirectory() && !dir.mkdirs()) return;
        File tmp = new File(target.getPath() + ".tmp" + Thread.currentThread().getId());
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(data);
        } catch (IOException e) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            return;
        }
        if (!tmp.renameTo(target)) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
        }
    }

    /** Кэш не растёт бесконечно: больше 150 МБ — удаляем самые старые файлы до 100 МБ */
    void trimCache() {
        background.execute(() -> {
            List<File> all = new ArrayList<>();
            collect(cacheDir, all);
            long total = 0;
            for (File f : all) total += f.length();
            if (total <= CACHE_LIMIT) return;
            all.sort((a, b) -> Long.compare(a.lastModified(), b.lastModified()));
            for (File f : all) {
                if (total <= CACHE_TRIM_TO) break;
                total -= f.length();
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        });
    }

    private static void collect(File dir, List<File> out) {
        File[] list = dir.listFiles();
        if (list == null) return;
        for (File f : list) {
            if (f.isDirectory()) collect(f, out);
            else out.add(f);
        }
    }

    private WebResourceResponse asset(String name, String mime) {
        try {
            return response(mime, manager.open(name));
        } catch (IOException e) {
            return null;
        }
    }

    private static WebResourceResponse response(String mime, InputStream in) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Cache-Control", "public, max-age=86400");
        return new WebResourceResponse(mime, mime.startsWith("image/") ? null : "UTF-8", 200, "OK", headers, in);
    }

    private synchronized Set<String> files(String dir) {
        Set<String> names = index.get(dir);
        if (names == null) {
            names = new HashSet<>();
            try {
                String[] list = manager.list("web/" + dir);
                if (list != null) names.addAll(Arrays.asList(list));
            } catch (IOException ignored) {
                // папки нет — всё загрузится с сервера
            }
            index.put(dir, names);
        }
        return names;
    }

    private static String mimeOf(String file) {
        String f = file.toLowerCase(Locale.ROOT);
        if (f.endsWith(".png")) return "image/png";
        if (f.endsWith(".jpg") || f.endsWith(".jpeg")) return "image/jpeg";
        if (f.endsWith(".webp")) return "image/webp";
        if (f.endsWith(".gif")) return "image/gif";
        if (f.endsWith(".svg")) return "image/svg+xml";
        if (f.endsWith(".json")) return "application/json";
        return "application/octet-stream";
    }
}
