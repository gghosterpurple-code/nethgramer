package com.nethgram.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;

import org.json.JSONObject;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * Новая версия самого APK (нужна редко: интерфейс обновляется без переустановки).
 * Сервер отдаёт /app/android.json: {"versionCode":2,"versionName":"1.1","url":"/app/Nethgram.apk","notes":"…"}.
 * Если там версия новее установленной, показываем окно со ссылкой на скачивание.
 */
final class AppUpdate {
    private static final long CHECK_EVERY_MS = 12L * 3600 * 1000;

    private AppUpdate() {}

    /** Блокирует поток — вызывать в фоне. Окно показывается через runOnUiThread. */
    static void check(Activity activity, OkHttpClient http, String serverUrl) {
        SharedPreferences prefs = activity.getSharedPreferences("app_update", Context.MODE_PRIVATE);
        long now = System.currentTimeMillis();
        if (now - prefs.getLong("checked", 0) < CHECK_EVERY_MS) return;
        String server = serverUrl.replaceAll("/+$", "");
        try (Response r = http.newCall(new Request.Builder().url(server + "/app/android.json").build()).execute()) {
            ResponseBody body = r.body();
            if (!r.isSuccessful() || body == null) return;
            prefs.edit().putLong("checked", now).apply();
            JSONObject j = new JSONObject(body.string());
            int code = j.optInt("versionCode", 0);
            if (code <= BuildConfig.VERSION_CODE) return;
            String name = j.optString("versionName", String.valueOf(code));
            String notes = j.optString("notes", "");
            String url = j.optString("url", "/app/Nethgram.apk");
            Uri link = Uri.parse(url.startsWith("http") ? url : server + (url.startsWith("/") ? "" : "/") + url);
            if (!"https".equals(link.getScheme())) return;
            activity.runOnUiThread(() -> {
                if (activity.isFinishing() || activity.isDestroyed()) return;
                new AlertDialog.Builder(activity)
                        .setTitle("Доступна версия " + name)
                        .setMessage(notes.isEmpty() ? "Скачайте и установите её поверх текущей — чаты и вход сохранятся." : notes)
                        .setPositiveButton("Скачать", (d, w) -> {
                            try {
                                activity.startActivity(new Intent(Intent.ACTION_VIEW, link).addCategory(Intent.CATEGORY_BROWSABLE));
                            } catch (ActivityNotFoundException ignored) {
                                // браузера нет
                            }
                        })
                        .setNegativeButton("Позже", null)
                        .show();
            });
        } catch (Exception ignored) {
            // нет сети — проверим в следующий раз
        }
    }
}
