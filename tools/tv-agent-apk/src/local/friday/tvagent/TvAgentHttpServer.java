package local.friday.tvagent;

import android.accessibilityservice.AccessibilityService;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

import org.json.JSONException;

public final class TvAgentHttpServer {
    public static final int PORT = 8989;
    public static final String VERSION = "3.2.1";
    private static final int MAX_HEADER_LINE_BYTES = 8192;
    private static final int MAX_HEADER_COUNT = 64;
    private static final int MAX_BODY_BYTES = 262_144;
    private static final int MAX_KEY_COUNT = 20;
    private static final int MAX_SEQUENCE_PRESSES = 20;
    private static final int MAX_KEEPALIVE_REQUESTS = 500;
    private static final int KEEPALIVE_IDLE_TIMEOUT_MS = 15_000;
    private static final int ACTIVE_READ_TIMEOUT_MS = 8_000;
    private static final char[] HEX_DIGITS = "0123456789abcdef".toCharArray();

    private static final Object LOCK = new Object();
    private static final Object TOKEN_LOCK = new Object();
    private static volatile ServerSocket serverSocket;
    private static volatile Context appContext;
    private static final ExecutorService WORKER_POOL = new ThreadPoolExecutor(
            4,
            24,
            60L,
            TimeUnit.SECONDS,
            new ArrayBlockingQueue<Runnable>(48),
            new ThreadPoolExecutor.AbortPolicy()
    );

    private static final class HeaderTooLargeException extends IOException {
        HeaderTooLargeException(String message) {
            super(message);
        }
    }

    private TvAgentHttpServer() {
    }

    public static void ensureStarted(Context context) {
        if (context != null && appContext == null) {
            appContext = context.getApplicationContext() != null
                    ? context.getApplicationContext()
                    : context;
        }
        ensureTokenInitialized(appContext != null ? appContext : context);
        synchronized (LOCK) {
            if (serverSocket != null && !serverSocket.isClosed() && serverSocket.isBound()) {
                return;
            }
            try {
                ServerSocket ss = new ServerSocket();
                ss.setReuseAddress(true);
                ss.bind(new InetSocketAddress("0.0.0.0", PORT), 32);
                serverSocket = ss;
                Log.i(TvAgentSelfHealer.TAG, "TvAgentHttpServer listening on 0.0.0.0:" + PORT);
                Thread acceptThread = new Thread(new Runnable() {
                    @Override
                    public void run() {
                        acceptLoop(ss);
                    }
                }, "friday-tv-http-accept");
                acceptThread.setDaemon(true);
                acceptThread.start();
            } catch (Throwable t) {
                Log.w(TvAgentSelfHealer.TAG, "TvAgentHttpServer bind failed: " + t.getMessage());
            }
        }
    }

    private static void acceptLoop(ServerSocket ss) {
        while (!ss.isClosed()) {
            try {
                final Socket client = ss.accept();
                try {
                    WORKER_POOL.execute(new Runnable() {
                        @Override
                        public void run() {
                            handleClient(client);
                        }
                    });
                } catch (RejectedExecutionException rex) {
                    try {
                        sendJson(client, 503, new JSONObject().put("ok", false).put("error", "Server busy"));
                    } catch (Throwable ignored) {
                    } finally {
                        try {
                            client.close();
                        } catch (Throwable ignored) {
                        }
                    }
                }
            } catch (Throwable t) {
                if (ss.isClosed()) break;
                Log.w(TvAgentSelfHealer.TAG, "acceptLoop error: " + t.getMessage());
                SystemClock.sleep(150L);
            }
        }
    }

    private static void handleClient(Socket client) {
        try {
            client.setTcpNoDelay(true);
            client.setSoTimeout(ACTIVE_READ_TIMEOUT_MS);
            InetAddress remoteAddr = client.getInetAddress();
            if (!isAllowedClientAddress(remoteAddr)) {
                sendJson(client, 403, new JSONObject()
                        .put("ok", false)
                        .put("error", "Forbidden client address"), false);
                return;
            }

            BufferedInputStream in = new BufferedInputStream(client.getInputStream());
            for (int reqIdx = 0; reqIdx < MAX_KEEPALIVE_REQUESTS; reqIdx++) {
                client.setSoTimeout(reqIdx == 0 ? ACTIVE_READ_TIMEOUT_MS : KEEPALIVE_IDLE_TIMEOUT_MS);
                String requestLine;
                try {
                    requestLine = readLine(in, MAX_HEADER_LINE_BYTES);
                } catch (java.net.SocketTimeoutException ste) {
                    if (reqIdx > 0) return;
                    throw ste;
                }
                if (requestLine == null || requestLine.isEmpty()) {
                    return;
                }
                client.setSoTimeout(ACTIVE_READ_TIMEOUT_MS);
                String[] parts = requestLine.split(" ");
                if (parts.length < 2) {
                    sendJson(client, 400, new JSONObject().put("ok", false).put("error", "Bad request line"), false);
                    return;
                }
                String method = parts[0].toUpperCase(Locale.ROOT);
                String rawTarget = parts[1];
                String httpVersion = parts.length >= 3 ? parts[2].toUpperCase(Locale.ROOT) : "HTTP/1.0";

                Map<String, String> headers = new HashMap<>();
                int headerCount = 0;
                int contentLength = 0;
                boolean hasContentLength = false;
                while (true) {
                    String line = readLine(in, MAX_HEADER_LINE_BYTES);
                    if (line == null || line.isEmpty()) break;
                    headerCount++;
                    if (headerCount > MAX_HEADER_COUNT) {
                        sendJson(client, 431, new JSONObject().put("ok", false).put("error", "Too many headers"), false);
                        return;
                    }
                    int colon = line.indexOf(':');
                    if (colon > 0) {
                        String k = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                        String v = line.substring(colon + 1).trim();
                        headers.put(k, v);
                        if ("content-length".equals(k)) {
                            hasContentLength = true;
                            try {
                                contentLength = Integer.parseInt(v);
                            } catch (NumberFormatException nfe) {
                                sendJson(client, 400, new JSONObject().put("ok", false).put("error", "Invalid Content-Length"), false);
                                return;
                            }
                            if (contentLength < 0) {
                                sendJson(client, 400, new JSONObject().put("ok", false).put("error", "Negative Content-Length"), false);
                                return;
                            }
                        }
                    }
                }

                // Anti-DNS-Rebinding & anti-CSRF checks: block browser Origin and non-IP/localhost Host.
                if (headers.containsKey("origin")) {
                    sendJson(client, 403, new JSONObject().put("ok", false).put("error", "Browser Origin not permitted"), false);
                    return;
                }
                if (!isValidHostHeader(headers.get("host"))) {
                    sendJson(client, 403, new JSONObject().put("ok", false).put("error", "Invalid Host header"), false);
                    return;
                }

                if ("OPTIONS".equals(method)) {
                    sendOptions204(client);
                    return;
                }

                String configuredToken = ensureTokenInitialized(appContext);
                String reqToken = headers.get("x-tv-token");
                if (configuredToken == null || configuredToken.isEmpty() || reqToken == null
                        || !MessageDigest.isEqual(
                                configuredToken.getBytes(StandardCharsets.UTF_8),
                                reqToken.getBytes(StandardCharsets.UTF_8))) {
                    sendJson(client, 401, new JSONObject().put("ok", false).put("error", "Unauthorized X-TV-Token"), false);
                    return;
                }

                if (hasContentLength && contentLength > MAX_BODY_BYTES) {
                    sendJson(client, 413, new JSONObject().put("ok", false).put("error", "Payload too large"), false);
                    return;
                }

                String bodyStr = "";
                if (contentLength > 0) {
                    byte[] bodyBytes = readExact(in, contentLength);
                    bodyStr = new String(bodyBytes, StandardCharsets.UTF_8);
                }

                String connHdr = headers.get("connection");
                boolean wantKeepAlive = reqIdx + 1 < MAX_KEEPALIVE_REQUESTS
                        && ("HTTP/1.1".equals(httpVersion)
                                ? (connHdr == null || !connHdr.toLowerCase(Locale.ROOT).contains("close"))
                                : (connHdr != null && connHdr.toLowerCase(Locale.ROOT).contains("keep-alive")));

                Uri parsedUri = Uri.parse("http://localhost" + (rawTarget.startsWith("/") ? rawTarget : "/" + rawTarget));
                String path = parsedUri.getPath() != null ? parsedUri.getPath() : "/";

                if ("GET".equals(method) && "/status".equals(path)) {
                    sendJson(client, 200, handleStatus(), wantKeepAlive);
                } else if ("GET".equals(method) && "/media".equals(path)) {
                    sendJson(client, 200, handleMedia(), wantKeepAlive);
                } else if ("GET".equals(method) && "/display".equals(path)) {
                    sendJson(client, 200, handleDisplay(), wantKeepAlive);
                } else if ("GET".equals(method) && "/tree".equals(path)) {
                    int maxNodes = parseIntParam(parsedUri, "maxNodes", 80);
                    sendJson(client, 200, handleTree(maxNodes), wantKeepAlive);
                } else if ("GET".equals(method) && "/screenshot".equals(path)) {
                    int maxWidth = parseIntParam(parsedUri, "maxWidth", 960);
                    int quality = parseIntParam(parsedUri, "quality", 70);
                    String savePath = parsedUri.getQueryParameter("savePath");
                    String sourcePref = parsedUri.getQueryParameter("source");
                    sendJson(client, 200, handleScreenshot(maxWidth, quality, savePath, sourcePref), wantKeepAlive);
                } else if ("POST".equals(method) && "/act".equals(path)) {
                    JSONObject reqJson = bodyStr.trim().isEmpty() ? new JSONObject() : new JSONObject(bodyStr);
                    sendJson(client, 200, handleAct(reqJson), wantKeepAlive);
                } else {
                    sendJson(client, 404, new JSONObject()
                            .put("ok", false)
                            .put("error", "Not found: " + method + " " + path), false);
                    return;
                }

                if (!wantKeepAlive) {
                    return;
                }
            }
        } catch (HeaderTooLargeException htle) {
            try {
                sendJson(client, 431, new JSONObject()
                        .put("ok", false)
                        .put("error", String.valueOf(htle.getMessage())));
            } catch (Throwable ignored) {
            }
        } catch (EOFException | JSONException badReq) {
            try {
                sendJson(client, 400, new JSONObject()
                        .put("ok", false)
                        .put("error", String.valueOf(badReq.getMessage())));
            } catch (Throwable ignored) {
            }
        } catch (SecurityException se) {
            try {
                sendJson(client, 403, new JSONObject()
                        .put("ok", false)
                        .put("error", String.valueOf(se.getMessage())));
            } catch (Throwable ignored) {
            }
        } catch (Throwable t) {
            try {
                sendJson(client, 500, new JSONObject()
                        .put("ok", false)
                        .put("error", String.valueOf(t.getMessage())));
            } catch (Throwable ignored) {
            }
        } finally {
            try {
                client.close();
            } catch (Throwable ignored) {
            }
        }
    }

    private static JSONObject handleStatus() throws Exception {
        Context ctx = appContext;
        TvAgentSelfHealer.ensureAccessibilityEnabled(ctx);
        TvAgentAccessibilityService svc = waitForServiceIfHealing(ctx, 250L);

        boolean awake = isScreenAwake(ctx);
        boolean a11yBound = (svc != null);
        boolean guardedLauncherEnabled = TvAgentSelfHealer.isGuardedLauncherEnabled(ctx);

        String pkg = "";
        String cls = "";
        String focusedText = "";
        String focusedViewId = "";
        if (svc != null) {
            String[] pc = svc.getCurrentPackageAndClass();
            pkg = pc[0];
            cls = pc[1];
            JSONObject focused = svc.getFocusedSummary();
            focusedText = focused.optString("focusedText", "");
            focusedViewId = focused.optString("focusedViewId", "");
        } else {
            pkg = TvAgentAccessibilityService.getLastPackageName();
            cls = TvAgentAccessibilityService.getLastClassName();
            focusedText = TvAgentAccessibilityService.getLastFocusedText();
            focusedViewId = TvAgentAccessibilityService.getLastFocusedViewId();
        }

        JSONObject media = TvAgentMediaMonitor.getPlaybackState(ctx);
        JSONArray apps = TvAgentSelfHealer.getLaunchableApps(ctx);
        JSONObject hw = TvAgentHardwareBridge.getHardwareState(ctx, false);
        JSONObject helperHealth = TvAgentHelperClient.probeHealth(ctx, false);

        JSONObject res = new JSONObject();
        res.put("ok", true);
        res.put("version", VERSION);
        res.put("awake", awake);
        res.put("a11yBound", a11yBound);
        res.put("guardedLauncherEnabled", guardedLauncherEnabled);
        res.put("imeBridgeReady", TvAgentImeService.isBridgeAvailable(ctx));
        res.put("adbEnabled", TvAgentAdbKeeper.isAdbEnabled(ctx));
        res.put("adbPortOpen", TvAgentAdbKeeper.isAdbPortOpen());
        res.put("helperReady", helperHealth.optBoolean("ok", false));
        res.put("uinputReady", helperHealth.optBoolean("uinputReady", false));
        copyHardwareInto(hw, res);
        res.put("packageName", pkg != null ? pkg : "");
        res.put("className", cls != null ? cls : "");
        res.put("focusedText", focusedText);
        res.put("focusedViewId", focusedViewId);
        res.put("uiVersion", TvAgentAccessibilityService.getUiVersion());
        copyMediaInto(media, res);
        res.put("apps", apps);
        return res;
    }

    private static JSONObject handleDisplay() throws Exception {
        Context ctx = appContext;
        JSONObject res = new JSONObject();
        res.put("ok", true);
        res.put("version", VERSION);
        res.put("awake", isScreenAwake(ctx));
        JSONObject hw = TvAgentHardwareBridge.getHardwareState(ctx, true);
        copyHardwareInto(hw, res);
        if (hw.has("tvInputs")) {
            res.put("tvInputs", hw.get("tvInputs"));
        }
        JSONObject helperHealth = TvAgentHelperClient.probeHealth(ctx, true);
        res.put("helperReady", helperHealth.optBoolean("ok", false));
        res.put("uinputReady", helperHealth.optBoolean("uinputReady", false));
        if (helperHealth.optBoolean("ok", false)) {
            JSONObject sysInfo = TvAgentHelperClient.getSysInfo(ctx);
            if (sysInfo != null && sysInfo.optBoolean("ok", false)) {
                res.put("sysInfo", sysInfo);
            }
        }
        return res;
    }

    private static void copyHardwareInto(JSONObject hw, JSONObject dst) throws Exception {
        if (hw == null || dst == null) return;
        String[] fields = {
                "tvServiceReady", "systemControlReady", "screenOff", "resolution",
                "backlight", "pictureModeCode", "pictureMode",
                "colorTempCode", "colorTemp", "eyeProtection", "hdrType",
                "inputSourceId", "inputSource", "audioOutputId", "audioOutput"
        };
        for (String key : fields) {
            if (hw.has(key)) {
                dst.put(key, hw.get(key));
            }
        }
    }

    private static JSONObject handleMedia() throws Exception {
        Context ctx = appContext;
        TvAgentSelfHealer.ensureAccessibilityEnabled(ctx);
        TvAgentAccessibilityService svc = waitForServiceIfHealing(ctx, 200L);
        JSONObject res = new JSONObject();
        res.put("ok", true);
        res.put("version", VERSION);
        res.put("awake", isScreenAwake(ctx));
        res.put("a11yBound", svc != null);
        attachUiSnapshot(svc, res);
        copyMediaInto(TvAgentMediaMonitor.getPlaybackState(ctx), res);
        return res;
    }

    private static void copyMediaInto(JSONObject media, JSONObject dst) throws Exception {
        if (media == null || dst == null) return;
        String[] fields = {
                "volume", "maxVolume", "volumePercent", "muted",
                "audioActive", "activePlaybackCount",
                "playbackState", "isPlaying",
                "mediaPackage", "mediaTitle", "mediaSubtitle",
                "positionMs", "durationMs", "mediaSessions"
        };
        for (String key : fields) {
            if (media.has(key)) {
                dst.put(key, media.get(key));
            }
        }
    }

    private static void attachUiSnapshot(TvAgentAccessibilityService svc, JSONObject dst) throws Exception {
        String pkg = "";
        String cls = "";
        String focusedText = "";
        String focusedViewId = "";
        if (svc != null) {
            String[] pc = svc.getCurrentPackageAndClass();
            pkg = pc[0];
            cls = pc[1];
            JSONObject focused = svc.getFocusedSummary();
            focusedText = focused.optString("focusedText", "");
            focusedViewId = focused.optString("focusedViewId", "");
        } else {
            pkg = TvAgentAccessibilityService.getLastPackageName();
            cls = TvAgentAccessibilityService.getLastClassName();
            focusedText = TvAgentAccessibilityService.getLastFocusedText();
            focusedViewId = TvAgentAccessibilityService.getLastFocusedViewId();
        }
        dst.put("packageName", pkg != null ? pkg : "");
        dst.put("className", cls != null ? cls : "");
        dst.put("focusedText", focusedText);
        dst.put("focusedViewId", focusedViewId);
        dst.put("uiVersion", TvAgentAccessibilityService.getUiVersion());
    }

    private static void attachPostState(
            Context ctx,
            TvAgentAccessibilityService svc,
            TvAgentAccessibilityService.UiWaitResult waitRes,
            JSONObject dst) throws Exception {
        if (waitRes != null) {
            dst.put("changed", waitRes.changed);
            dst.put("navChanged", waitRes.navChanged);
            dst.put("contentChanged", waitRes.contentChanged);
            dst.put("elapsedMs", waitRes.elapsedMs);
        }
        attachUiSnapshot(svc, dst);
        JSONObject media = TvAgentMediaMonitor.getPlaybackState(ctx);
        dst.put("volume", media.optInt("volume", 0));
        dst.put("maxVolume", media.optInt("maxVolume", 100));
        dst.put("volumePercent", media.optInt("volumePercent", 0));
        dst.put("muted", media.optBoolean("muted", false));
        dst.put("audioActive", media.optBoolean("audioActive", false));
        dst.put("playbackState", media.optString("playbackState", "none"));
        dst.put("isPlaying", media.optBoolean("isPlaying", false));
        if (!media.optString("mediaTitle", "").isEmpty()) {
            dst.put("mediaTitle", media.optString("mediaTitle", ""));
        }
    }

    private static JSONObject handleTree(int maxNodes) throws Exception {
        Context ctx = appContext;
        TvAgentSelfHealer.ensureAccessibilityEnabled(ctx);
        TvAgentAccessibilityService svc = waitForServiceIfHealing(ctx, 900L);
        boolean awake = isScreenAwake(ctx);
        if (svc == null) {
            JSONObject err = new JSONObject();
            err.put("ok", false);
            err.put("awake", awake);
            err.put("a11yBound", false);
            err.put("packageName", TvAgentAccessibilityService.getLastPackageName());
            err.put("windowCount", 0);
            err.put("nodes", new JSONArray());
            err.put("error", "AccessibilityService is not bound");
            return err;
        }
        return svc.dumpTreeJson(maxNodes, awake);
    }

    private static JSONObject handleScreenshot(int maxWidth, int quality, String savePath, String sourcePref) throws Exception {
        Context ctx = appContext;
        TvAgentSelfHealer.ensureAccessibilityEnabled(ctx);
        TvAgentAccessibilityService svc = waitForServiceIfHealing(ctx, 900L);
        Context storageCtx = ctx != null ? ctx : svc;
        File validatedOut = null;
        if (savePath != null && !savePath.trim().isEmpty()) {
            validatedOut = resolveSafeAppStoragePath(storageCtx, savePath.trim());
            if (validatedOut == null) {
                throw new SecurityException("savePath must stay within app filesDir or cacheDir");
            }
        }
        JSONObject result = null;
        boolean forceA11y = "a11y".equalsIgnoreCase(sourcePref != null ? sourcePref.trim() : "");
        if (!forceA11y && TvAgentHelperClient.isHelperReady(ctx)) {
            result = TvAgentHelperClient.captureScreenshotJpeg(ctx, maxWidth, quality);
        }
        if (result == null || !result.optBoolean("ok", false)) {
            if (svc == null) {
                JSONObject err = new JSONObject();
                err.put("ok", false);
                err.put("error", "AccessibilityService is not bound and helper screencap unavailable");
                return err;
            }
            result = svc.takeScreenshotJson(maxWidth, quality);
            if (result.optBoolean("ok", false) && !result.has("source")) {
                result.put("source", "a11y");
            }
        }
        if (validatedOut != null && result.optBoolean("ok", true) && result.has("base64")) {
            byte[] jpeg = Base64.decode(result.getString("base64"), Base64.DEFAULT);
            File parent = validatedOut.getParentFile();
            if (parent != null && !parent.exists()) {
                parent.mkdirs();
            }
            try (FileOutputStream fos = new FileOutputStream(validatedOut)) {
                fos.write(jpeg);
            }
            result.put("savedTo", validatedOut.getCanonicalPath());
        }
        return result;
    }

    private static File resolveSafeAppStoragePath(Context ctx, String rawSavePath) throws IOException {
        if (ctx == null || rawSavePath == null || rawSavePath.isEmpty()) return null;
        File filesDir = ctx.getFilesDir();
        File cacheDir = ctx.getCacheDir();
        File requested = new File(rawSavePath);
        if (!requested.isAbsolute()) {
            requested = new File(new File(filesDir, "screenshots"), rawSavePath);
        }
        if (Files.isSymbolicLink(requested.toPath())) {
            return null;
        }
        String canonicalTarget = requested.getCanonicalPath();
        File canonicalFile = new File(canonicalTarget);
        if (Files.isSymbolicLink(canonicalFile.toPath())) {
            return null;
        }
        if (filesDir != null) {
            String filesPrefix = filesDir.getCanonicalPath() + File.separator;
            if (canonicalTarget.startsWith(filesPrefix)) return canonicalFile;
        }
        if (cacheDir != null) {
            String cachePrefix = cacheDir.getCanonicalPath() + File.separator;
            if (canonicalTarget.startsWith(cachePrefix)) return canonicalFile;
        }
        return null;
    }

    private static JSONObject handleAct(JSONObject body) throws Exception {
        Context ctx = appContext;
        String action = body.optString("action", "").trim().toLowerCase(Locale.ROOT);
        boolean fast = body.optBoolean("fast", false);
        if (!fast) {
            TvAgentSelfHealer.ensureAccessibilityEnabled(ctx);
        }
        JSONObject res = new JSONObject();
        res.put("action", action);

        if ("wake".equals(action)) {
            boolean ok = TvAgentSelfHealer.wakeScreen(ctx);
            if (TvAgentHardwareBridge.isScreenOffTracked()) {
                TvAgentHardwareBridge.setScreenPower(true);
            }
            res.put("ok", ok);
            res.put("detail", ok ? "wake_lock_acquired" : "wake_failed");
            return res;
        }

        if ("sleep".equals(action)) {
            return TvAgentHardwareBridge.sleepNow();
        }

        if ("screen_power".equals(action)) {
            boolean on = body.optBoolean("on", true);
            return TvAgentHardwareBridge.setScreenPower(on);
        }

        if ("display".equals(action)) {
            return handleDisplayAct(ctx, body);
        }

        if ("force_stop".equals(action)) {
            String pkg = body.optString("package", body.optString("pkg", "")).trim();
            if (pkg.isEmpty()) {
                res.put("ok", false);
                res.put("detail", "force_stop requires package");
                return res;
            }
            JSONObject helperRes = TvAgentHelperClient.forceStopPackage(ctx, pkg);
            if (helperRes != null) {
                return helperRes;
            }
            res.put("ok", false);
            res.put("detail", "friday-tv-helper is not running on 127.0.0.1:8990");
            return res;
        }

        if ("heal_adb".equals(action)) {
            boolean ok = TvAgentAdbKeeper.ensureAdbEnabled(ctx, "http_api");
            res.put("ok", ok);
            res.put("adbEnabled", TvAgentAdbKeeper.isAdbEnabled(ctx));
            res.put("adbPortOpen", TvAgentAdbKeeper.isAdbPortOpen());
            return res;
        }

        if ("set_volume".equals(action) || "volume".equals(action)) {
            Integer level = body.has("level") && !body.isNull("level") ? Integer.valueOf(body.optInt("level")) : null;
            Integer percent = body.has("percent") && !body.isNull("percent") ? Integer.valueOf(body.optInt("percent")) : null;
            Integer delta = body.has("delta") && !body.isNull("delta") ? Integer.valueOf(body.optInt("delta")) : null;
            Boolean mute = body.has("mute") && !body.isNull("mute") ? Boolean.valueOf(body.optBoolean("mute")) : null;
            boolean showUi = body.optBoolean("showUi", true);
            return TvAgentMediaMonitor.setVolume(ctx, level, percent, delta, mute, showUi);
        }

        if ("media".equals(action)) {
            String op = body.optString("op", body.optString("command", "status")).trim();
            Long positionMs = body.has("positionMs") && !body.isNull("positionMs") ? Long.valueOf(body.optLong("positionMs")) : null;
            Long deltaMs = body.has("deltaMs") && !body.isNull("deltaMs") ? Long.valueOf(body.optLong("deltaMs")) : null;
            return TvAgentMediaMonitor.controlMedia(ctx, op, positionMs, deltaMs);
        }

        if ("launch_app".equals(action)) {
            String pkg = body.optString("package", body.optString("pkg", "")).trim();
            boolean restart = body.optBoolean("restart", false);
            long waitFgMs = clampLong(body.optLong("waitForegroundMs", 0L), 0L, 8000L);
            long settleMs = clampLong(body.optLong("settleMs", 300L), 0L, 2000L);
            if (restart && !pkg.isEmpty()) {
                JSONObject stopRes = TvAgentHelperClient.forceStopPackage(ctx, pkg);
                res.put("forceStopped", stopRes != null && stopRes.optBoolean("ok", false));
                if (stopRes != null && stopRes.optBoolean("ok", false)) {
                    SystemClock.sleep(300L);
                }
            }
            boolean ok = TvAgentSelfHealer.launchApp(ctx, pkg);
            res.put("ok", ok);
            res.put("detail", (ok ? "launched:" : "launch_failed:") + pkg);
            if (ok && waitFgMs > 0L) {
                TvAgentAccessibilityService svcWait = waitForServiceIfHealing(ctx, 500L);
                if (svcWait != null) {
                    TvAgentAccessibilityService.UiWaitResult wr =
                            svcWait.waitForForegroundPackage(pkg, waitFgMs, settleMs);
                    res.put("foregroundMatched", wr.changed);
                    res.put("elapsedMs", wr.elapsedMs);
                }
                attachUiSnapshot(svcWait, res);
            }
            return res;
        }

        if ("open_uri".equals(action)) {
            String uri = body.optString("uri", body.optString("url", "")).trim();
            String pkg = body.optString("package", body.optString("pkg", "")).trim();
            boolean ok = TvAgentSelfHealer.openUri(ctx, uri, pkg);
            res.put("ok", ok);
            res.put("detail", (ok ? "opened:" : "open_uri_failed:") + uri);
            return res;
        }

        if ("key".equals(action) && fast && body.optLong("waitChangeMs", 0L) == 0L) {
            return handleKeyAct(ctx, TvAgentAccessibilityService.getInstance(), body);
        }

        TvAgentAccessibilityService svc = waitForServiceIfHealing(ctx, 800L);

        if ("key".equals(action)) {
            return handleKeyAct(ctx, svc, body);
        }

        if ("sequence".equals(action)) {
            return handleSequenceAct(ctx, svc, body);
        }

        if ("global".equals(action)) {
            String name = body.optString("name", body.optString("key", "")).trim().toLowerCase(Locale.ROOT);
            long waitChangeMs = clampLong(body.optLong("waitChangeMs", 0L), 0L, 5000L);
            long settleMs = clampLong(body.optLong("settleMs", 220L), 0L, 2000L);
            long beforeVer = TvAgentAccessibilityService.getUiVersion();
            long beforeNavVer = TvAgentAccessibilityService.getNavEventVersion();
            String[] beforePc = svc != null ? svc.getCurrentPackageAndClass() : new String[]{"", ""};
            String beforeFocused = TvAgentAccessibilityService.getLastFocusedText();
            boolean navOnly = isDirectionalKey(name);

            int globalId = mapGlobalAction(name);
            boolean ok = false;
            if (svc != null && globalId != -1) {
                ok = svc.performGlobalAction(globalId);
            }
            if (!ok && "home".equals(name)) {
                ok = TvAgentSelfHealer.launchHomeFallback(ctx);
                res.put("ok", ok);
                res.put("detail", ok ? "home_intent_fallback" : "home_failed");
                if (ok && waitChangeMs > 0L && svc != null) {
                    TvAgentAccessibilityService.UiWaitResult wr =
                            svc.waitForUiChange(beforeVer, beforeNavVer, beforePc[0], beforePc[1], beforeFocused, waitChangeMs, settleMs, false);
                    attachPostState(ctx, svc, wr, res);
                }
                return res;
            }
            res.put("ok", ok);
            res.put("detail", (ok ? "global:" : "global_failed:") + name);
            if (ok && waitChangeMs > 0L && svc != null) {
                boolean requirePkg = "home".equals(name) && beforePc[0] != null && !beforePc[0].isEmpty();
                TvAgentAccessibilityService.UiWaitResult wr =
                        svc.waitForUiChange(beforeVer, beforeNavVer, beforePc[0], beforePc[1], beforeFocused, waitChangeMs, settleMs, true, requirePkg);
                attachPostState(ctx, svc, wr, res);
            }
            return res;
        }

        if (svc == null) {
            res.put("ok", false);
            res.put("detail", "AccessibilityService is not bound");
            return res;
        }

        if ("click".equals(action)) {
            String id = body.optString("id", body.optString("nodeId", "")).trim();
            boolean hasCoords = body.has("x") && body.has("y");
            int x = body.optInt("x", 0);
            int y = body.optInt("y", 0);
            long waitChangeMs = clampLong(body.optLong("waitChangeMs", 0L), 0L, 5000L);
            long settleMs = clampLong(body.optLong("settleMs", 220L), 0L, 2000L);
            long beforeVer = TvAgentAccessibilityService.getUiVersion();
            long beforeNavVer = TvAgentAccessibilityService.getNavEventVersion();
            String[] beforePc = svc.getCurrentPackageAndClass();
            String beforeFocused = TvAgentAccessibilityService.getLastFocusedText();
            TvAgentAccessibilityService.NodeSnapshot snapBefore =
                    (id != null && !id.isEmpty()) ? svc.getCachedNodeSnapshot(id) : null;
            JSONObject clickRes = svc.performClickAction(id, x, y, hasCoords);
            if (clickRes.optBoolean("ok", false) && waitChangeMs > 0L) {
                // Use navOnly=true so background video/clock content ticks never fake changed=true.
                TvAgentAccessibilityService.UiWaitResult wr =
                        svc.waitForUiChange(beforeVer, beforeNavVer, beforePc[0], beforePc[1], beforeFocused, waitChangeMs, settleMs, true, false);
                // If A11y ACTION_CLICK had no navigation effect (common on Flutter/TV custom cards like Bilibili),
                // automatically retry once with helper `input tap` at node center.
                if (!wr.changed
                        && "a11y_click".equals(clickRes.optString("via", ""))
                        && snapBefore != null
                        && TvAgentHelperClient.isHelperReady(ctx)) {
                    long retryVer = TvAgentAccessibilityService.getUiVersion();
                    long retryNavVer = TvAgentAccessibilityService.getNavEventVersion();
                    String[] retryPc = svc.getCurrentPackageAndClass();
                    String retryFocused = TvAgentAccessibilityService.getLastFocusedText();
                    JSONObject tapRes = TvAgentHelperClient.tap(ctx, snapBefore.cx, snapBefore.cy);
                    if (tapRes != null && tapRes.optBoolean("ok", false)) {
                        TvAgentAccessibilityService.UiWaitResult retryWr = svc.waitForUiChange(
                                retryVer, retryNavVer, retryPc[0], retryPc[1], retryFocused,
                                Math.min(waitChangeMs, 700L), settleMs, true, false);
                        wr = new TvAgentAccessibilityService.UiWaitResult(
                                retryWr.changed,
                                retryWr.navChanged,
                                wr.contentChanged || retryWr.contentChanged,
                                wr.elapsedMs + retryWr.elapsedMs,
                                retryWr.uiVersion);
                        clickRes.put("via", "a11y_click+helper_input_tap");
                        clickRes.put("detail", "action_click_then_helper_tap:" + id + "@(" + snapBefore.cx + "," + snapBefore.cy + ")");
                    }
                }
                attachPostState(ctx, svc, wr, clickRes);
            }
            return clickRes;
        }

        if ("focus".equals(action)) {
            String id = body.optString("id", body.optString("nodeId", "")).trim();
            return svc.performFocusAction(id);
        }

        if ("set_text".equals(action)) {
            String id = body.optString("id", body.optString("nodeId", "")).trim();
            String text = body.optString("text", body.optString("value", ""));
            boolean submit = body.optBoolean("submit", false);
            boolean clear = body.optBoolean("clear", true);
            boolean useIme = body.optBoolean("useIme", true);
            boolean forceIme = "ime".equalsIgnoreCase(body.optString("method", "").trim());
            long waitChangeMs = clampLong(body.optLong("waitChangeMs", 0L), 0L, 5000L);
            long settleMs = clampLong(body.optLong("settleMs", 220L), 0L, 2000L);
            long beforeVer = TvAgentAccessibilityService.getUiVersion();
            long beforeNavVer = TvAgentAccessibilityService.getNavEventVersion();
            String[] beforePc = svc.getCurrentPackageAndClass();
            String beforeFocused = TvAgentAccessibilityService.getLastFocusedText();
            JSONObject textRes = svc.performSetTextAction(id, text, submit, clear, useIme, forceIme);
            if (textRes.optBoolean("ok", false) && waitChangeMs > 0L) {
                TvAgentAccessibilityService.UiWaitResult wr =
                        svc.waitForUiChange(beforeVer, beforeNavVer, beforePc[0], beforePc[1], beforeFocused, waitChangeMs, settleMs, false);
                attachPostState(ctx, svc, wr, textRes);
            }
            return textRes;
        }

        if ("scroll".equals(action)) {
            String id = body.optString("id", body.optString("nodeId", "")).trim();
            String direction = body.optString("direction", body.optString("dir", "down")).trim();
            long waitChangeMs = clampLong(body.optLong("waitChangeMs", 0L), 0L, 5000L);
            long settleMs = clampLong(body.optLong("settleMs", 220L), 0L, 2000L);
            long beforeVer = TvAgentAccessibilityService.getUiVersion();
            long beforeNavVer = TvAgentAccessibilityService.getNavEventVersion();
            String[] beforePc = svc.getCurrentPackageAndClass();
            String beforeFocused = TvAgentAccessibilityService.getLastFocusedText();
            JSONObject scrollRes = svc.performScrollAction(id, direction);
            if (scrollRes.optBoolean("ok", false) && waitChangeMs > 0L) {
                TvAgentAccessibilityService.UiWaitResult wr =
                        svc.waitForUiChange(beforeVer, beforeNavVer, beforePc[0], beforePc[1], beforeFocused, waitChangeMs, settleMs, false);
                attachPostState(ctx, svc, wr, scrollRes);
            }
            return scrollRes;
        }

        res.put("ok", false);
        res.put("detail", "Unsupported action: " + action);
        return res;
    }

    private static JSONObject handleKeyAct(
            Context ctx,
            TvAgentAccessibilityService svc,
            JSONObject body) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "key");
        String rawKey = body.optString("key", body.optString("name", "")).trim().toLowerCase(Locale.ROOT);
        if (rawKey.isEmpty()) {
            res.put("ok", false);
            res.put("detail", "key action requires key");
            return res;
        }
        boolean fast = body.optBoolean("fast", false);
        int count = (int) clampLong(body.optLong("count", 1L), 1L, MAX_KEY_COUNT);
        long intervalMs = clampLong(body.optLong("intervalMs", fast ? 35L : 110L), 0L, 2000L);
        long waitChangeMs = clampLong(body.optLong("waitChangeMs", 0L), 0L, 5000L);
        long settleMs = clampLong(body.optLong("settleMs", 200L), 0L, 2000L);
        boolean longPress = body.optBoolean("longPress", false);
        int durationMs = (int) clampLong(body.optLong("durationMs", longPress ? 800L : 0L), 0L, 5000L);

        res.put("key", rawKey);
        res.put("count", count);
        if (longPress) res.put("longPress", true);

        boolean skipPostState = fast && waitChangeMs == 0L;
        long beforeVer = 0L;
        long beforeNavVer = 0L;
        String[] beforePc = new String[]{"", ""};
        String beforeFocused = "";
        boolean navOnly = false;
        boolean requirePkgChange = false;
        if (!skipPostState) {
            beforeVer = TvAgentAccessibilityService.getUiVersion();
            beforeNavVer = TvAgentAccessibilityService.getNavEventVersion();
            beforePc = svc != null ? svc.getCurrentPackageAndClass() : new String[]{"", ""};
            beforeFocused = TvAgentAccessibilityService.getLastFocusedText();
            navOnly = isNavigationKey(rawKey) && !longPress;
            requirePkgChange = "home".equals(rawKey) && !longPress && beforePc[0] != null && !beforePc[0].isEmpty();
        }

        boolean allOk = true;
        String lastDetail = "";
        String lastVia = "agent_native";
        boolean useFastUinputVolume = fast && !longPress
                && ("vol_up".equals(rawKey) || "volume_up".equals(rawKey)
                        || "vol_down".equals(rawKey) || "volume_down".equals(rawKey)
                        || "mute".equals(rawKey))
                && TvAgentHelperClient.isUinputReady(ctx);
        if (!useFastUinputVolume && !longPress && ("vol_up".equals(rawKey) || "volume_up".equals(rawKey)
                || "vol_down".equals(rawKey) || "volume_down".equals(rawKey)) && count > 1) {
            int delta = ("vol_up".equals(rawKey) || "volume_up".equals(rawKey)) ? count : -count;
            JSONObject volRes = TvAgentMediaMonitor.setVolume(ctx, null, null, delta, null, true);
            allOk = volRes.optBoolean("ok", false);
            lastDetail = volRes.optString("detail", "");
            lastVia = volRes.optString("via", "audio_manager");
        } else {
            for (int i = 0; i < count; i++) {
                JSONObject single = useFastUinputVolume
                        ? TvAgentHelperClient.injectKey(ctx, normalizeHelperVolumeKey(rawKey), false, durationMs)
                        : dispatchSingleNativeKey(ctx, svc, rawKey, longPress, durationMs);
                if (single == null) {
                    single = dispatchSingleNativeKey(ctx, svc, rawKey, longPress, durationMs);
                }
                lastDetail = single.optString("detail", "");
                if (!single.optString("via", "").isEmpty()) {
                    lastVia = single.optString("via", lastVia);
                }
                if (!single.optBoolean("ok", false)) {
                    allOk = false;
                    break;
                }
                if (i + 1 < count && intervalMs > 0L) {
                    SystemClock.sleep(intervalMs);
                }
            }
        }

        TvAgentAccessibilityService.UiWaitResult wr = null;
        if (allOk && waitChangeMs > 0L && svc != null) {
            wr = svc.waitForUiChange(beforeVer, beforeNavVer, beforePc[0], beforePc[1], beforeFocused, waitChangeMs, settleMs, navOnly, requirePkgChange);
        }
        res.put("ok", allOk);
        res.put("via", lastVia);
        res.put("detail", allOk ? ("key_ok:" + rawKey + "x" + count + "(" + lastDetail + ")") : ("key_failed:" + rawKey + ":" + lastDetail));
        if (!skipPostState) {
            attachPostState(ctx, svc, wr, res);
        }
        return res;
    }

    private static JSONObject handleSequenceAct(
            Context ctx,
            TvAgentAccessibilityService svc,
            JSONObject body) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "sequence");
        JSONArray rawKeys = body.optJSONArray("keys");
        if (rawKeys == null || rawKeys.length() == 0) {
            res.put("ok", false);
            res.put("detail", "sequence requires non-empty keys array");
            return res;
        }
        long defaultIntervalMs = clampLong(body.optLong("intervalMs", 150L), 0L, 2000L);
        boolean hasGlobalWait = body.has("waitChangeMs") && !body.isNull("waitChangeMs");
        long globalWaitChangeMs = clampLong(body.optLong("waitChangeMs", 1100L), 0L, 5000L);
        long defaultSettleMs = clampLong(body.optLong("settleMs", 220L), 0L, 2000L);
        boolean stopOnNoChange = body.optBoolean("stopOnNoChange", false);

        JSONArray stepResults = new JSONArray();
        int totalPresses = 0;
        boolean allOk = true;
        String failReason = "";

        for (int i = 0; i < rawKeys.length(); i++) {
            Object item = rawKeys.get(i);
            String stepKey;
            int stepCount = 1;
            long stepWaitChangeMs;
            long stepDelayMs = -1L;
            boolean stepLongPress = false;
            int stepDurationMs = 0;

            if (item instanceof String) {
                stepKey = ((String) item).trim().toLowerCase(Locale.ROOT);
                stepWaitChangeMs = hasGlobalWait ? globalWaitChangeMs : defaultWaitForSequenceKey(stepKey);
            } else if (item instanceof JSONObject) {
                JSONObject obj = (JSONObject) item;
                stepKey = obj.optString("key", obj.optString("name", "")).trim().toLowerCase(Locale.ROOT);
                stepCount = (int) clampLong(obj.optLong("count", 1L), 1L, MAX_KEY_COUNT);
                stepLongPress = obj.optBoolean("longPress", false);
                stepDurationMs = (int) clampLong(obj.optLong("durationMs", stepLongPress ? 800L : 0L), 0L, 5000L);
                if (obj.has("waitChangeMs") && !obj.isNull("waitChangeMs")) {
                    stepWaitChangeMs = clampLong(obj.optLong("waitChangeMs", 0L), 0L, 5000L);
                } else {
                    stepWaitChangeMs = hasGlobalWait ? globalWaitChangeMs : defaultWaitForSequenceKey(stepKey);
                }
                if (obj.has("delayMs") && !obj.isNull("delayMs")) {
                    stepDelayMs = clampLong(obj.optLong("delayMs", 0L), 0L, 5000L);
                }
            } else {
                continue;
            }

            if (stepKey.isEmpty()) continue;
            if (totalPresses + stepCount > MAX_SEQUENCE_PRESSES) {
                allOk = false;
                failReason = "sequence exceeds max " + MAX_SEQUENCE_PRESSES + " presses";
                break;
            }

            for (int c = 0; c < stepCount; c++) {
                totalPresses++;
                long beforeVer = TvAgentAccessibilityService.getUiVersion();
                long beforeNavVer = TvAgentAccessibilityService.getNavEventVersion();
                String[] beforePc = svc != null ? svc.getCurrentPackageAndClass() : new String[]{"", ""};
                String beforeFocused = TvAgentAccessibilityService.getLastFocusedText();
                boolean navOnly = isNavigationKey(stepKey) && !stepLongPress;
                boolean requirePkgChange = "home".equals(stepKey) && !stepLongPress && beforePc[0] != null && !beforePc[0].isEmpty();

                JSONObject single = dispatchSingleNativeKey(ctx, svc, stepKey, stepLongPress, stepDurationMs);
                boolean stepOk = single.optBoolean("ok", false);

                JSONObject stepLog = new JSONObject();
                stepLog.put("index", totalPresses - 1);
                stepLog.put("key", stepKey);
                stepLog.put("ok", stepOk);
                stepLog.put("detail", single.optString("detail", ""));

                if (!stepOk) {
                    stepResults.put(stepLog);
                    allOk = false;
                    failReason = single.optString("detail", "step_failed:" + stepKey);
                    break;
                }

                boolean isLast = (i == rawKeys.length() - 1) && (c == stepCount - 1);
                long effectiveWait = stepWaitChangeMs;
                if (effectiveWait > 0L && svc != null) {
                    TvAgentAccessibilityService.UiWaitResult wr = svc.waitForUiChange(
                            beforeVer, beforeNavVer, beforePc[0], beforePc[1], beforeFocused, effectiveWait, defaultSettleMs, navOnly, requirePkgChange);
                    stepLog.put("changed", wr.changed);
                    stepLog.put("navChanged", wr.navChanged);
                    stepLog.put("elapsedMs", wr.elapsedMs);
                    if (stopOnNoChange && !wr.changed && !isLast) {
                        stepResults.put(stepLog);
                        allOk = false;
                        failReason = "no_ui_change_after:" + stepKey;
                        break;
                    }
                } else if (!isLast) {
                    long pause = stepDelayMs >= 0L ? stepDelayMs : defaultIntervalMs;
                    if (pause > 0L) SystemClock.sleep(pause);
                }

                if (stepDelayMs > 0L && effectiveWait > 0L && !isLast) {
                    SystemClock.sleep(stepDelayMs);
                }

                stepResults.put(stepLog);
            }
            if (!allOk) break;
        }

        res.put("ok", allOk);
        res.put("via", "agent_native");
        res.put("stepCount", totalPresses);
        res.put("steps", stepResults);
        res.put("detail", allOk ? ("sequence_ok:" + totalPresses + "_steps") : ("sequence_failed:" + failReason));
        attachPostState(ctx, svc, null, res);
        return res;
    }

    private static boolean isDirectionalKey(String key) {
        return "up".equals(key) || "down".equals(key) || "left".equals(key) || "right".equals(key)
                || "dpad_up".equals(key) || "dpad_down".equals(key) || "dpad_left".equals(key) || "dpad_right".equals(key);
    }

    private static boolean isNavigationKey(String key) {
        return isDirectionalKey(key)
                || "ok".equals(key) || "enter".equals(key) || "center".equals(key) || "dpad_center".equals(key)
                || "back".equals(key) || "home".equals(key) || "recents".equals(key) || "menu".equals(key);
    }

    private static long defaultWaitForSequenceKey(String key) {
        if ("ok".equals(key) || "enter".equals(key) || "center".equals(key) || "dpad_center".equals(key)
                || "back".equals(key) || "home".equals(key)) {
            return 1200L;
        }
        if ("up".equals(key) || "down".equals(key) || "left".equals(key) || "right".equals(key)
                || "dpad_up".equals(key) || "dpad_down".equals(key) || "dpad_left".equals(key) || "dpad_right".equals(key)) {
            return 450L;
        }
        return 200L;
    }

    private static JSONObject handleDisplayAct(Context ctx, JSONObject body) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "display");
        JSONArray ops = new JSONArray();
        boolean anyApplied = false;
        boolean allOk = true;

        if (body.has("screenOff") && !body.isNull("screenOff")) {
            anyApplied = true;
            boolean screenOff = body.optBoolean("screenOff", false);
            JSONObject r = TvAgentHardwareBridge.setScreenPower(!screenOff);
            ops.put(r);
            if (!r.optBoolean("ok", false)) allOk = false;
        }
        if (body.has("backlight") && !body.isNull("backlight")) {
            anyApplied = true;
            JSONObject r = TvAgentHardwareBridge.setBacklight(body.optInt("backlight", 50));
            ops.put(r);
            if (!r.optBoolean("ok", false)) allOk = false;
        }
        if (body.has("pictureMode") && !body.isNull("pictureMode")) {
            anyApplied = true;
            JSONObject r = TvAgentHardwareBridge.setPictureMode(body.optString("pictureMode", ""));
            ops.put(r);
            if (!r.optBoolean("ok", false)) allOk = false;
        }
        if (body.has("colorTemp") && !body.isNull("colorTemp")) {
            anyApplied = true;
            JSONObject r = TvAgentHardwareBridge.setColorTemp(body.optString("colorTemp", ""));
            ops.put(r);
            if (!r.optBoolean("ok", false)) allOk = false;
        }
        if (body.has("eyeProtection") && !body.isNull("eyeProtection")) {
            anyApplied = true;
            JSONObject r = TvAgentHardwareBridge.setEyeProtection(ctx, body.optBoolean("eyeProtection", false));
            ops.put(r);
            if (!r.optBoolean("ok", false)) allOk = false;
        }
        if (body.has("audioOutput") && !body.isNull("audioOutput")) {
            anyApplied = true;
            JSONObject r = TvAgentHardwareBridge.setAudioOutput(body.optString("audioOutput", ""));
            ops.put(r);
            if (!r.optBoolean("ok", false)) allOk = false;
        }
        if (body.has("inputSource") && !body.isNull("inputSource")) {
            anyApplied = true;
            JSONObject r = TvAgentHardwareBridge.switchInputSource(ctx, body.optString("inputSource", ""));
            ops.put(r);
            if (!r.optBoolean("ok", false)) allOk = false;
        }
        if (body.has("ledMode") && !body.isNull("ledMode")) {
            anyApplied = true;
            JSONObject r = TvAgentHardwareBridge.setLedMode(
                    body.optInt("ledMode", 0),
                    body.optInt("ledFrequency", 0));
            ops.put(r);
            if (!r.optBoolean("ok", false)) allOk = false;
        }

        if (!anyApplied) {
            return handleDisplay();
        }
        res.put("ok", allOk);
        res.put("ops", ops);
        copyHardwareInto(TvAgentHardwareBridge.getHardwareState(ctx, false), res);
        return res;
    }

    private static String normalizeHelperVolumeKey(String rawKey) {
        if ("volume_up".equals(rawKey)) return "vol_up";
        if ("volume_down".equals(rawKey)) return "vol_down";
        return rawKey;
    }

    private static JSONObject dispatchSingleNativeKey(
            Context ctx,
            TvAgentAccessibilityService svc,
            String key,
            boolean longPress,
            int durationMs) throws Exception {
        JSONObject out = new JSONObject();
        if (!longPress) {
            if ("vol_up".equals(key) || "volume_up".equals(key)) {
                return TvAgentMediaMonitor.setVolume(ctx, null, null, 1, null, true);
            }
            if ("vol_down".equals(key) || "volume_down".equals(key)) {
                return TvAgentMediaMonitor.setVolume(ctx, null, null, -1, null, true);
            }
            if ("mute".equals(key)) {
                return TvAgentMediaMonitor.setVolume(ctx, null, null, null, Boolean.TRUE, true);
            }
            if ("unmute".equals(key)) {
                return TvAgentMediaMonitor.setVolume(ctx, null, null, null, Boolean.FALSE, true);
            }
            if ("play".equals(key) || "pause".equals(key) || "play_pause".equals(key)
                    || "stop".equals(key) || "next".equals(key) || "previous".equals(key) || "prev".equals(key)) {
                return TvAgentMediaMonitor.controlMedia(ctx, key, null, null);
            }
        }

        int globalId = mapGlobalAction(key);
        boolean preferHelper = longPress || globalId == -1 || TvAgentHelperClient.isUinputReady(ctx);
        if (preferHelper && TvAgentHelperClient.isHelperReady(ctx)) {
            JSONObject helperRes = TvAgentHelperClient.injectKey(ctx, key, longPress, durationMs);
            if (helperRes != null && helperRes.optBoolean("ok", false)) {
                return helperRes;
            }
            if (globalId == -1 || longPress) {
                out.put("ok", false);
                out.put("via", "helper_failed");
                out.put("detail", helperRes != null
                        ? helperRes.optString("detail", "helper_key_failed:" + key)
                        : ("helper_unavailable_for:" + key + (longPress ? ":longPress" : "")));
                return out;
            }
        }

        if (globalId == -1 || longPress) {
            out.put("ok", false);
            out.put("detail", longPress
                    ? ("longPress requires friday-tv-helper:" + key)
                    : ("unsupported_native_key:" + key));
            return out;
        }
        boolean ok = false;
        if (svc != null) {
            ok = svc.performGlobalAction(globalId);
        }
        if (!ok && "home".equals(key)) {
            ok = TvAgentSelfHealer.launchHomeFallback(ctx);
        }
        out.put("ok", ok);
        out.put("via", "a11y_global");
        out.put("detail", (ok ? "global:" : "global_failed:") + key);
        return out;
    }

    private static long clampLong(long value, long min, long max) {
        return Math.max(min, Math.min(max, value));
    }

    private static int mapGlobalAction(String name) {
        if ("back".equals(name)) return AccessibilityService.GLOBAL_ACTION_BACK;
        if ("home".equals(name)) return AccessibilityService.GLOBAL_ACTION_HOME;
        if ("recents".equals(name) || "recent".equals(name)) return AccessibilityService.GLOBAL_ACTION_RECENTS;
        if ("notifications".equals(name)) return AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS;
        if ("quick_settings".equals(name)) return AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS;
        if ("dpad_up".equals(name) || "up".equals(name)) return 16; // AccessibilityService.GLOBAL_ACTION_DPAD_UP (API 33+)
        if ("dpad_down".equals(name) || "down".equals(name)) return 17; // AccessibilityService.GLOBAL_ACTION_DPAD_DOWN (API 33+)
        if ("dpad_left".equals(name) || "left".equals(name)) return 18; // AccessibilityService.GLOBAL_ACTION_DPAD_LEFT (API 33+)
        if ("dpad_right".equals(name) || "right".equals(name)) return 19; // AccessibilityService.GLOBAL_ACTION_DPAD_RIGHT (API 33+)
        if ("dpad_center".equals(name) || "center".equals(name) || "enter".equals(name) || "ok".equals(name)) return 20; // AccessibilityService.GLOBAL_ACTION_DPAD_CENTER (API 33+)
        return -1;
    }

    private static TvAgentAccessibilityService waitForServiceIfHealing(Context ctx, long maxWaitMs) {
        TvAgentAccessibilityService svc = TvAgentAccessibilityService.getInstance();
        if (svc != null) return svc;
        long deadline = SystemClock.elapsedRealtime() + maxWaitMs;
        while (SystemClock.elapsedRealtime() < deadline) {
            SystemClock.sleep(60L);
            svc = TvAgentAccessibilityService.getInstance();
            if (svc != null) return svc;
        }
        return TvAgentAccessibilityService.getInstance();
    }

    private static boolean isScreenAwake(Context ctx) {
        if (ctx == null) return true;
        try {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            return pm == null || pm.isInteractive();
        } catch (Throwable ignored) {
            return true;
        }
    }

    private static boolean isAllowedClientAddress(InetAddress addr) {
        if (addr == null) return false;
        if (addr.isLoopbackAddress() || addr.isSiteLocalAddress() || addr.isLinkLocalAddress()) {
            return true;
        }
        String host = addr.getHostAddress();
        if (host == null) return false;
        if (host.startsWith("::ffff:")) {
            host = host.substring(7);
        }
        if (host.startsWith("127.") || host.startsWith("192.168.") || host.startsWith("10.")
                || "::1".equals(host) || host.startsWith("fd") || host.startsWith("fc") || host.startsWith("fe80:")) {
            return true;
        }
        if (host.startsWith("172.")) {
            String[] octets = host.split("\\.");
            if (octets.length >= 2) {
                try {
                    int second = Integer.parseInt(octets[1]);
                    return second >= 16 && second <= 31;
                } catch (NumberFormatException ignored) {
                }
            }
        }
        return false;
    }

    public static String ensureTokenInitialized(Context ctx) {
        if (ctx == null) return "";
        synchronized (TOKEN_LOCK) {
            try {
                Context dp = ctx.createDeviceProtectedStorageContext();
                Context storage = dp != null ? dp : ctx;
                SharedPreferences prefs = storage.getSharedPreferences("tv_agent_prefs", Context.MODE_PRIVATE);
                String existing = prefs.getString("x_tv_token", "");
                if (existing != null && existing.trim().length() >= 16) {
                    return existing.trim();
                }
                byte[] randomBytes = new byte[32];
                new SecureRandom().nextBytes(randomBytes);
                char[] hex = new char[64];
                for (int i = 0; i < 32; i++) {
                    int v = randomBytes[i] & 0xFF;
                    hex[i * 2] = HEX_DIGITS[v >>> 4];
                    hex[i * 2 + 1] = HEX_DIGITS[v & 0x0F];
                }
                String generated = new String(hex);
                prefs.edit().putString("x_tv_token", generated).commit();
                return generated;
            } catch (Throwable ignored) {
                return "";
            }
        }
    }

    public static String syncTokenIfValid(Context ctx, String token) {
        if (ctx == null) return "";
        if (token == null) return ensureTokenInitialized(ctx);
        String trimmed = token.trim().toLowerCase(Locale.ROOT);
        if (!trimmed.matches("^[0-9a-f]{32,128}$")) {
            return ensureTokenInitialized(ctx);
        }
        synchronized (TOKEN_LOCK) {
            try {
                Context dp = ctx.createDeviceProtectedStorageContext();
                Context storage = dp != null ? dp : ctx;
                SharedPreferences prefs = storage.getSharedPreferences("tv_agent_prefs", Context.MODE_PRIVATE);
                prefs.edit().putString("x_tv_token", trimmed).commit();
                return trimmed;
            } catch (Throwable ignored) {
                return "";
            }
        }
    }

    private static boolean isValidHostHeader(String rawHost) {
        if (rawHost == null) return false;
        String h = rawHost.trim().toLowerCase(Locale.ROOT);
        if (h.isEmpty() || h.length() > 128) return false;
        String hostname;
        if (h.startsWith("[")) {
            int closeIdx = h.indexOf(']');
            if (closeIdx <= 1) return false;
            hostname = h.substring(1, closeIdx);
            if (closeIdx + 1 < h.length()) {
                String portPart = h.substring(closeIdx + 1);
                if (!portPart.matches("^:\\d{1,5}$")) return false;
            }
            return hostname.matches("^[0-9a-f:]+$");
        }
        int colonIdx = h.indexOf(':');
        if (colonIdx >= 0) {
            String portPart = h.substring(colonIdx + 1);
            if (!portPart.matches("^\\d{1,5}$")) return false;
            hostname = h.substring(0, colonIdx);
        } else {
            hostname = h;
        }
        if ("localhost".equals(hostname)) return true;
        if (!hostname.matches("^\\d{1,3}(?:\\.\\d{1,3}){3}$")) return false;
        String[] octets = hostname.split("\\.");
        if (octets.length != 4) return false;
        for (String oct : octets) {
            try {
                int v = Integer.parseInt(oct);
                if (v < 0 || v > 255) return false;
            } catch (NumberFormatException nfe) {
                return false;
            }
        }
        return true;
    }

    private static int parseIntParam(Uri uri, String key, int defaultValue) {
        if (uri == null) return defaultValue;
        try {
            String v = uri.getQueryParameter(key);
            if (v != null && !v.trim().isEmpty()) {
                return Integer.parseInt(v.trim());
            }
        } catch (Throwable ignored) {
        }
        return defaultValue;
    }

    private static String readLine(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(128);
        int b;
        boolean sawByte = false;
        while ((b = in.read()) != -1) {
            sawByte = true;
            if (b == '\n') break;
            if (b != '\r') {
                baos.write(b);
            }
            if (baos.size() > maxBytes) {
                throw new HeaderTooLargeException("HTTP header line exceeds " + maxBytes + " bytes");
            }
        }
        if (!sawByte && baos.size() == 0) return null;
        return new String(baos.toByteArray(), StandardCharsets.UTF_8);
    }

    private static byte[] readExact(InputStream in, int length) throws IOException {
        byte[] buf = new byte[length];
        int offset = 0;
        while (offset < length) {
            int n = in.read(buf, offset, length - offset);
            if (n == -1) {
                throw new EOFException("Unexpected EOF after " + offset + " of " + length + " bytes");
            }
            offset += n;
        }
        return buf;
    }

    private static void sendOptions204(Socket client) throws IOException {
        OutputStream out = client.getOutputStream();
        String headers = "HTTP/1.1 204 No Content\r\n"
                + "Content-Length: 0\r\n"
                + "Connection: close\r\n\r\n";
        out.write(headers.getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private static void sendJson(Socket client, int statusCode, JSONObject json) throws IOException {
        sendJson(client, statusCode, json, false);
    }

    private static void sendJson(Socket client, int statusCode, JSONObject json, boolean keepAlive) throws IOException {
        byte[] body = json.toString().getBytes(StandardCharsets.UTF_8);
        String statusText = statusCode == 200 ? "OK"
                : statusCode == 400 ? "Bad Request"
                : statusCode == 401 ? "Unauthorized"
                : statusCode == 403 ? "Forbidden"
                : statusCode == 404 ? "Not Found"
                : statusCode == 413 ? "Payload Too Large"
                : statusCode == 431 ? "Request Header Fields Too Large"
                : statusCode == 503 ? "Service Unavailable"
                : "Internal Server Error";
        String connHeader = keepAlive
                ? "Connection: keep-alive\r\nKeep-Alive: timeout=15, max=" + MAX_KEEPALIVE_REQUESTS + "\r\n"
                : "Connection: close\r\n";
        String headers = "HTTP/1.1 " + statusCode + " " + statusText + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + connHeader
                + "\r\n";
        OutputStream out = client.getOutputStream();
        out.write(headers.getBytes(StandardCharsets.UTF_8));
        out.write(body);
        out.flush();
    }
}
