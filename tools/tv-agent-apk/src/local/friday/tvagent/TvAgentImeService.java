package local.friday.tvagent;

import android.content.ComponentName;
import android.content.ContentResolver;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.inputmethodservice.InputMethodService;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;

import org.json.JSONObject;

import java.util.LinkedHashSet;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Minimal invisible InputMethodService bridge for TV apps (e.g. Flutter/custom EditViews)
 * where Accessibility ACTION_SET_TEXT does not work.
 *
 * Temporarily switches DEFAULT_INPUT_METHOD via WRITE_SECURE_SETTINGS, commits the text
 * (and optional submit/search action), and always restores the user's previous IME in finally.
 */
public final class TvAgentImeService extends InputMethodService {
    public static final String IME_SHORT_ID = "local.friday.tvagent/.TvAgentImeService";
    public static final ComponentName IME_COMPONENT =
            new ComponentName(TvAgentSelfHealer.PACKAGE_NAME, "local.friday.tvagent.TvAgentImeService");

    private static final String PREFS_NAME = "tv_agent_prefs";
    private static final String PREF_SAVED_PREV_IME = "saved_prev_default_ime";

    private static final Object IME_OP_LOCK = new Object();
    private static final Object BIND_LOCK = new Object();
    private static volatile TvAgentImeService instance;

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        notifyBound();
    }

    @Override
    public void onDestroy() {
        if (instance == this) {
            instance = null;
        }
        super.onDestroy();
    }

    @Override
    public boolean onEvaluateFullscreenMode() {
        return false;
    }

    @Override
    public View onCreateInputView() {
        View empty = new View(this);
        empty.setLayoutParams(new ViewGroup.LayoutParams(0, 0));
        empty.setVisibility(View.GONE);
        return empty;
    }

    @Override
    public void onBindInput() {
        super.onBindInput();
        instance = this;
        notifyBound();
    }

    @Override
    public void onStartInput(EditorInfo attribute, boolean restarting) {
        super.onStartInput(attribute, restarting);
        instance = this;
        notifyBound();
    }

    @Override
    public void onStartInputView(EditorInfo info, boolean restarting) {
        super.onStartInputView(info, restarting);
        instance = this;
        notifyBound();
    }

    private static void notifyBound() {
        synchronized (BIND_LOCK) {
            BIND_LOCK.notifyAll();
        }
    }

    private static SharedPreferences getPrefs(Context context) {
        if (context == null) return null;
        Context storage = context;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                Context dp = context.createDeviceProtectedStorageContext();
                if (dp != null) storage = dp;
            } catch (Throwable ignored) {
            }
        }
        return storage.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public static boolean isBridgeAvailable(Context context) {
        if (context == null) return false;
        try {
            int perm = context.checkSelfPermission(android.Manifest.permission.WRITE_SECURE_SETTINGS);
            return perm == PackageManager.PERMISSION_GRANTED;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean isSelfImeId(String rawId) {
        if (rawId == null || rawId.trim().isEmpty()) return false;
        return TvAgentSelfHealer.isSameComponent(rawId.trim(), IME_COMPONENT);
    }

    /**
     * Safety net on boot / self-heal: if the process previously died mid-input leaving
     * DEFAULT_INPUT_METHOD stuck on TvAgentImeService, restore the saved previous IME.
     */
    public static void restoreDefaultImeIfStuck(Context context) {
        if (context == null || !isBridgeAvailable(context)) return;
        synchronized (IME_OP_LOCK) {
            try {
                ContentResolver cr = context.getContentResolver();
                String currentDefault = Settings.Secure.getString(cr, Settings.Secure.DEFAULT_INPUT_METHOD);
                if (!isSelfImeId(currentDefault)) {
                    return;
                }
                SharedPreferences prefs = getPrefs(context);
                String savedPrev = prefs != null ? prefs.getString(PREF_SAVED_PREV_IME, "") : "";
                if (savedPrev != null && !savedPrev.trim().isEmpty() && !isSelfImeId(savedPrev)) {
                    Settings.Secure.putString(cr, Settings.Secure.DEFAULT_INPUT_METHOD, savedPrev.trim());
                    prefs.edit().remove(PREF_SAVED_PREV_IME).apply();
                    Log.i(TvAgentSelfHealer.TAG, "Restored stuck default IME -> " + savedPrev.trim());
                    return;
                }
                // Fallback: pick first non-self enabled IME
                String enabled = Settings.Secure.getString(cr, Settings.Secure.ENABLED_INPUT_METHODS);
                if (enabled != null && !enabled.trim().isEmpty()) {
                    for (String part : enabled.split(":")) {
                        String id = part.split(";")[0].trim();
                        if (!id.isEmpty() && !isSelfImeId(id)) {
                            Settings.Secure.putString(cr, Settings.Secure.DEFAULT_INPUT_METHOD, id);
                            Log.i(TvAgentSelfHealer.TAG, "Restored stuck default IME (fallback) -> " + id);
                            return;
                        }
                    }
                }
            } catch (Throwable t) {
                Log.w(TvAgentSelfHealer.TAG, "restoreDefaultImeIfStuck warning: " + t.getMessage());
            }
        }
    }

    public static JSONObject inputTextViaBridge(
            Context context,
            final String text,
            final boolean clearFirst,
            final boolean submit) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "set_text");
        res.put("method", "ime_bridge");
        if (context == null) {
            res.put("ok", false);
            res.put("detail", "ime_bridge_no_context");
            return res;
        }
        if (!isBridgeAvailable(context)) {
            res.put("ok", false);
            res.put("detail", "ime_bridge_missing_write_secure_settings");
            return res;
        }

        synchronized (IME_OP_LOCK) {
            ContentResolver cr = context.getContentResolver();
            SharedPreferences prefs = getPrefs(context);
            String prevDefault = Settings.Secure.getString(cr, Settings.Secure.DEFAULT_INPUT_METHOD);
            String restoreTarget = prevDefault;
            if (isSelfImeId(prevDefault) && prefs != null) {
                String saved = prefs.getString(PREF_SAVED_PREV_IME, "");
                if (saved != null && !saved.trim().isEmpty() && !isSelfImeId(saved)) {
                    restoreTarget = saved.trim();
                }
            } else if (prevDefault != null && !prevDefault.trim().isEmpty() && prefs != null) {
                prefs.edit().putString(PREF_SAVED_PREV_IME, prevDefault.trim()).commit();
            }

            try {
                // 1. Ensure our IME is in ENABLED_INPUT_METHODS (preserving all existing IMEs)
                String enabledRaw = Settings.Secure.getString(cr, Settings.Secure.ENABLED_INPUT_METHODS);
                Set<String> enabledEntries = new LinkedHashSet<>();
                boolean selfEnabled = false;
                if (enabledRaw != null && !enabledRaw.trim().isEmpty()) {
                    for (String part : enabledRaw.split(":")) {
                        String trimmed = part.trim();
                        if (trimmed.isEmpty()) continue;
                        enabledEntries.add(trimmed);
                        String idOnly = trimmed.split(";")[0].trim();
                        if (isSelfImeId(idOnly)) {
                            selfEnabled = true;
                        }
                    }
                }
                if (!selfEnabled) {
                    enabledEntries.add(IME_SHORT_ID);
                    StringBuilder sb = new StringBuilder();
                    for (String entry : enabledEntries) {
                        if (sb.length() > 0) sb.append(':');
                        sb.append(entry);
                    }
                    Settings.Secure.putString(cr, Settings.Secure.ENABLED_INPUT_METHODS, sb.toString());
                }

                // 2. Temporarily switch DEFAULT_INPUT_METHOD to TvAgentImeService
                boolean switched = Settings.Secure.putString(
                        cr, Settings.Secure.DEFAULT_INPUT_METHOD, IME_SHORT_ID);
                if (!switched) {
                    res.put("ok", false);
                    res.put("detail", "ime_bridge_switch_failed");
                    return res;
                }

                // 3. Wait for Android IMS to bind & attach InputConnection to focused editor
                TvAgentImeService svc = waitForInputConnection(1800L);
                if (svc == null) {
                    res.put("ok", false);
                    res.put("detail", "ime_bridge_no_input_connection");
                    return res;
                }

                // 4. Commit text on main thread
                final TvAgentImeService boundSvc = svc;
                final String value = text != null ? text : "";
                final CountDownLatch latch = new CountDownLatch(1);
                final AtomicBoolean committed = new AtomicBoolean(false);
                final AtomicBoolean submitted = new AtomicBoolean(false);
                final String[] errHolder = new String[1];

                new Handler(Looper.getMainLooper()).post(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            InputConnection ic = boundSvc.getCurrentInputConnection();
                            if (ic == null) {
                                errHolder[0] = "input_connection_lost";
                                return;
                            }
                            if (clearFirst) {
                                boolean selected = ic.performContextMenuAction(android.R.id.selectAll);
                                if (selected) {
                                    ic.commitText("", 1);
                                } else {
                                    ic.deleteSurroundingText(1000, 1000);
                                }
                            }
                            boolean ok = ic.commitText(value, 1);
                            committed.set(ok);
                            if (ok && submit) {
                                EditorInfo ei = boundSvc.getCurrentInputEditorInfo();
                                int action = ei != null ? (ei.imeOptions & EditorInfo.IME_MASK_ACTION) : EditorInfo.IME_ACTION_NONE;
                                boolean actionOk = false;
                                if (action != EditorInfo.IME_ACTION_NONE && action != EditorInfo.IME_ACTION_UNSPECIFIED) {
                                    actionOk = ic.performEditorAction(action);
                                }
                                if (!actionOk) {
                                    actionOk = ic.performEditorAction(EditorInfo.IME_ACTION_SEARCH);
                                }
                                if (!actionOk) {
                                    long now = SystemClock.uptimeMillis();
                                    ic.sendKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER, 0));
                                    ic.sendKeyEvent(new KeyEvent(now, now + 10, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER, 0));
                                    actionOk = true;
                                }
                                submitted.set(actionOk);
                            }
                        } catch (Throwable t) {
                            errHolder[0] = String.valueOf(t.getMessage());
                        } finally {
                            latch.countDown();
                        }
                    }
                });

                boolean done = latch.await(2000L, TimeUnit.MILLISECONDS);
                if (!done) {
                    res.put("ok", false);
                    res.put("detail", "ime_bridge_commit_timeout");
                    return res;
                }
                if (committed.get()) {
                    // Brief pause so the target app finishes handling commitText before IME switches back
                    SystemClock.sleep(120L);
                    res.put("ok", true);
                    res.put("submitted", submitted.get());
                    res.put("detail", submitted.get() ? "ime_bridge_committed_and_submitted" : "ime_bridge_committed");
                } else {
                    res.put("ok", false);
                    res.put("detail", "ime_bridge_commit_failed:" + (errHolder[0] != null ? errHolder[0] : "false"));
                }
                return res;
            } finally {
                if (restoreTarget != null && !restoreTarget.trim().isEmpty() && !isSelfImeId(restoreTarget)) {
                    try {
                        Settings.Secure.putString(
                                cr, Settings.Secure.DEFAULT_INPUT_METHOD, restoreTarget.trim());
                        if (prefs != null) {
                            prefs.edit().remove(PREF_SAVED_PREV_IME).apply();
                        }
                    } catch (Throwable t) {
                        Log.w(TvAgentSelfHealer.TAG, "Failed restoring previous IME: " + t.getMessage());
                    }
                }
            }
        }
    }

    private static TvAgentImeService waitForInputConnection(long timeoutMs) {
        long deadline = SystemClock.elapsedRealtime() + timeoutMs;
        while (SystemClock.elapsedRealtime() < deadline) {
            TvAgentImeService svc = instance;
            if (svc != null && svc.getCurrentInputConnection() != null) {
                return svc;
            }
            long remain = deadline - SystemClock.elapsedRealtime();
            if (remain <= 0) break;
            synchronized (BIND_LOCK) {
                try {
                    BIND_LOCK.wait(Math.min(80L, remain));
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }
        TvAgentImeService svc = instance;
        return (svc != null && svc.getCurrentInputConnection() != null) ? svc : null;
    }
}
