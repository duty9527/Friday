package local.friday.tvagent;

import android.content.Context;
import android.graphics.Bitmap;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

/**
 * Local loopback HTTP client for the lightweight resident `friday-tv-helper` daemon
 * listening strictly on 127.0.0.1:8990 (authenticated with the same X-TV-Token).
 *
 * All methods degrade gracefully when the helper is not running (e.g. before first
 * ADB/rootnow bootstrap after a cold reboot).
 */
public final class TvAgentHelperClient {
    public static final int HELPER_PORT = 8990;
    private static final String BASE_URL = "http://127.0.0.1:" + HELPER_PORT;
    private static final int CONNECT_TIMEOUT_MS = 350;
    private static final int READ_TIMEOUT_MS = 3000;
    private static final long HEALTH_CACHE_MS = 3000L;

    private static volatile long lastHealthCheckMs = 0L;
    private static volatile boolean cachedReady = false;
    private static volatile boolean cachedUinputReady = false;
    private static volatile int cachedPid = -1;

    private TvAgentHelperClient() {
    }

    public static JSONObject probeHealth(Context ctx, boolean force) {
        long now = SystemClock.elapsedRealtime();
        if (!force && (now - lastHealthCheckMs) < HEALTH_CACHE_MS) {
            return buildCachedHealthJson();
        }
        try {
            JSONObject resp = requestJson(ctx, "GET", "/health", null, 800);
            boolean ok = resp != null && resp.optBoolean("ok", false);
            cachedReady = ok;
            cachedUinputReady = ok && resp.optBoolean("uinputReady", false);
            cachedPid = ok ? resp.optInt("pid", -1) : -1;
            lastHealthCheckMs = SystemClock.elapsedRealtime();
            return ok ? resp : buildCachedHealthJson();
        } catch (Throwable ignored) {
            cachedReady = false;
            cachedUinputReady = false;
            cachedPid = -1;
            lastHealthCheckMs = SystemClock.elapsedRealtime();
            return buildCachedHealthJson();
        }
    }

    private static JSONObject buildCachedHealthJson() {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", cachedReady);
            out.put("helperReady", cachedReady);
            out.put("uinputReady", cachedUinputReady);
            if (cachedPid > 0) out.put("pid", cachedPid);
        } catch (Throwable ignored) {
        }
        return out;
    }

    public static boolean isHelperReady(Context ctx) {
        probeHealth(ctx, false);
        return cachedReady;
    }

    public static boolean isUinputReady(Context ctx) {
        probeHealth(ctx, false);
        return cachedReady && cachedUinputReady;
    }

    public static JSONObject injectKey(Context ctx, String key, boolean longPress, int durationMs) {
        try {
            JSONObject body = new JSONObject();
            body.put("key", key);
            if (longPress) {
                body.put("longPress", true);
            }
            if (durationMs > 0) {
                body.put("durationMs", durationMs);
            }
            JSONObject resp = requestJson(ctx, "POST", "/key", body, 3500);
            if (resp != null && resp.optBoolean("ok", false)) {
                cachedReady = true;
                return resp;
            }
            return resp;
        } catch (Throwable t) {
            cachedReady = false;
            return null;
        }
    }

    public static JSONObject tap(Context ctx, int x, int y) {
        if (x < 0 || y < 0 || x > 4096 || y > 4096) return null;
        try {
            JSONObject body = new JSONObject();
            body.put("x", x);
            body.put("y", y);
            JSONObject resp = requestJson(ctx, "POST", "/tap", body, 3500);
            if (resp != null && resp.optBoolean("ok", false)) {
                cachedReady = true;
            }
            return resp;
        } catch (Throwable t) {
            cachedReady = false;
            return null;
        }
    }

    public static JSONObject forceStopPackage(Context ctx, String pkg) {
        try {
            JSONObject body = new JSONObject();
            body.put("package", pkg);
            return requestJson(ctx, "POST", "/force_stop", body, 3500);
        } catch (Throwable t) {
            cachedReady = false;
            return null;
        }
    }

    public static JSONObject getSysInfo(Context ctx) {
        try {
            return requestJson(ctx, "GET", "/sysinfo", null, 2500);
        } catch (Throwable ignored) {
            return null;
        }
    }

    /**
     * Captures raw RGBA framebuffer via helper's `/screencap` (bypasses Accessibility 1s
     * screenshot cooldown) and encodes a downscaled JPEG directly in-process.
     */
    public static JSONObject captureScreenshotJpeg(Context ctx, int maxWidth, int quality) {
        int targetMaxW = Math.max(320, Math.min(maxWidth, 1920));
        int jpegQuality = Math.max(30, Math.min(quality, 95));
        HttpURLConnection conn = null;
        Bitmap rawBitmap = null;
        Bitmap scaledBitmap = null;
        try {
            String token = TvAgentHttpServer.ensureTokenInitialized(ctx);
            URL url = new URL(BASE_URL + "/screencap");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(4500);
            if (token != null && !token.isEmpty()) {
                conn.setRequestProperty("X-TV-Token", token);
            }
            int code = conn.getResponseCode();
            if (code != 200) {
                return null;
            }
            byte[] raw;
            try (InputStream is = conn.getInputStream()) {
                raw = readAllBytes(is, 16 * 1024 * 1024);
            }
            if (raw.length < 16) {
                return null;
            }
            ByteBuffer hdr = ByteBuffer.wrap(raw, 0, 16).order(ByteOrder.LITTLE_ENDIAN);
            int width = hdr.getInt(0);
            int height = hdr.getInt(4);
            int format = hdr.getInt(8);
            // Android screencap raw header is 12 bytes (Android <=8) or 16 bytes (Android 9+, includes colorspace)
            int expectedPixels = width * height * 4;
            int headerLen = (raw.length == expectedPixels + 16) ? 16
                    : (raw.length == expectedPixels + 12) ? 12 : -1;
            if (width <= 0 || height <= 0 || width > 4096 || height > 2160 || format != 1 || headerLen < 0) {
                return null;
            }

            rawBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
            rawBitmap.copyPixelsFromBuffer(ByteBuffer.wrap(raw, headerLen, expectedPixels));

            if (width > targetMaxW) {
                int dstH = Math.max(1, Math.round((float) height * targetMaxW / width));
                scaledBitmap = Bitmap.createScaledBitmap(rawBitmap, targetMaxW, dstH, true);
            } else {
                scaledBitmap = rawBitmap;
            }

            ByteArrayOutputStream baos = new ByteArrayOutputStream(32768);
            scaledBitmap.compress(Bitmap.CompressFormat.JPEG, jpegQuality, baos);
            String b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);

            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("source", "helper_screencap");
            out.put("mimeType", "image/jpeg");
            out.put("width", scaledBitmap.getWidth());
            out.put("height", scaledBitmap.getHeight());
            out.put("base64", b64);
            return out;
        } catch (Throwable t) {
            Log.d(TvAgentSelfHealer.TAG, "helper screencap unavailable: " + t.getMessage());
            return null;
        } finally {
            if (scaledBitmap != null && scaledBitmap != rawBitmap) {
                try { scaledBitmap.recycle(); } catch (Throwable ignored) {}
            }
            if (rawBitmap != null) {
                try { rawBitmap.recycle(); } catch (Throwable ignored) {}
            }
            if (conn != null) {
                try { conn.disconnect(); } catch (Throwable ignored) {}
            }
        }
    }

    private static JSONObject requestJson(
            Context ctx,
            String method,
            String path,
            JSONObject body,
            int readTimeoutMs) throws Exception {
        HttpURLConnection conn = null;
        try {
            String token = TvAgentHttpServer.ensureTokenInitialized(ctx);
            URL url = new URL(BASE_URL + path);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod(method);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(readTimeoutMs > 0 ? readTimeoutMs : READ_TIMEOUT_MS);
            if (token != null && !token.isEmpty()) {
                conn.setRequestProperty("X-TV-Token", token);
            }
            if (body != null) {
                byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setFixedLengthStreamingMode(payload.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(payload);
                }
            }
            int status = conn.getResponseCode();
            InputStream is = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (is == null) return null;
            byte[] respBytes;
            try (InputStream stream = is) {
                respBytes = readAllBytes(stream, 256 * 1024);
            }
            String text = new String(respBytes, StandardCharsets.UTF_8).trim();
            if (text.isEmpty()) return null;
            return new JSONObject(text);
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Throwable ignored) {}
            }
        }
    }

    private static byte[] readAllBytes(InputStream is, int maxBytes) throws Exception {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(8192);
        byte[] buf = new byte[16384];
        int total = 0;
        int n;
        while ((n = is.read(buf)) != -1) {
            total += n;
            if (total > maxBytes) {
                throw new IllegalStateException("Helper response exceeded " + maxBytes + " bytes");
            }
            baos.write(buf, 0, n);
        }
        return baos.toByteArray();
    }
}
