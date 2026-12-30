package local.friday.tvagent;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.ContentResolver;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.IBinder;
import android.os.Looper;
import android.os.Parcel;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;

import java.net.InetSocketAddress;
import java.net.Socket;

/**
 * Self-heals network ADB on Xiaomi / Redmi Android TV across boots and STR wakeups:
 * - Monitors Settings.Global.adb_enabled and restores it via Xiaomi's native TvService
 *   transaction 4004 (which also sets sys.mitv.adb.default=true) with Settings.Global fallback.
 * - Checks `init.svc.adbd` (zero main-thread network I/O, never falsely flaps running adbd).
 * - Persists periodic, boot, and chained JobScheduler jobs to survive cold reboots.
 */
public final class TvAgentAdbKeeper {
    public static final String KEY_ADB_ENABLED = "adb_enabled";
    public static final int JOB_ID_PERIODIC = 41001;
    public static final int JOB_ID_BOOT = 41002;
    public static final int JOB_ID_CHAIN = 41003;

    private static final int TV_SERVICE_TX_ENABLE_ADB = 4004;
    private static final String TV_SERVICE_INTERFACE = "mitv.internal.ITvService";
    private static final long SVC_RECOVERY_COOLDOWN_MS = 120_000L;

    private static final Object HEAL_LOCK = new Object();
    private static volatile long lastSvcRecoveryMs = 0L;

    private TvAgentAdbKeeper() {
    }

    public static boolean hasWriteSecureSettings(Context ctx) {
        if (ctx == null) return false;
        try {
            return ctx.checkSelfPermission(android.Manifest.permission.WRITE_SECURE_SETTINGS)
                    == PackageManager.PERMISSION_GRANTED;
        } catch (Throwable ignored) {
            return false;
        }
    }

    public static boolean isAdbEnabled(Context ctx) {
        if (ctx == null) return false;
        try {
            return Settings.Global.getInt(ctx.getContentResolver(), KEY_ADB_ENABLED, 0) != 0;
        } catch (Throwable ignored) {
            return false;
        }
    }

    public static String getSystemProperty(String key, String def) {
        try {
            Class<?> sp = Class.forName("android.os.SystemProperties");
            Object val = sp.getMethod("get", String.class, String.class).invoke(null, key, def);
            return val instanceof String ? ((String) val).trim() : def;
        } catch (Throwable ignored) {
            return def;
        }
    }

    public static boolean isAdbdRunning() {
        return "running".equals(getSystemProperty("init.svc.adbd", ""));
    }

    /**
     * Probes TCP 127.0.0.1:5555 safely (only from background threads to avoid
     * NetworkOnMainThreadException; falls back to `init.svc.adbd` if called on main thread).
     */
    public static boolean isAdbPortOpen() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return isAdbdRunning();
        }
        Socket s = null;
        try {
            s = new Socket();
            s.connect(new InetSocketAddress("127.0.0.1", 5555), 250);
            return true;
        } catch (Throwable ignored) {
            return false;
        } finally {
            if (s != null) {
                try {
                    s.close();
                } catch (Throwable ignored) {
                }
            }
        }
    }

    public static boolean callTvServiceEnableAdb(int action) {
        try {
            Class<?> sm = Class.forName("android.os.ServiceManager");
            Object svc = sm.getMethod("getService", String.class).invoke(null, "TvService");
            if (!(svc instanceof IBinder)) {
                return false;
            }
            IBinder binder = (IBinder) svc;
            Parcel data = Parcel.obtain();
            Parcel reply = Parcel.obtain();
            try {
                data.writeInterfaceToken(TV_SERVICE_INTERFACE);
                data.writeInt(action);
                boolean ok = binder.transact(TV_SERVICE_TX_ENABLE_ADB, data, reply, 0);
                reply.readException();
                return ok;
            } finally {
                reply.recycle();
                data.recycle();
            }
        } catch (Throwable t) {
            Log.w(TvAgentSelfHealer.TAG, "TvService 4004(" + action + ") failed: " + t.getMessage());
            return false;
        }
    }

    public static boolean ensureAdbEnabled(Context ctx, String reason) {
        if (ctx == null) return false;
        synchronized (HEAL_LOCK) {
            try {
                ContentResolver cr = ctx.getContentResolver();
                int cur = Settings.Global.getInt(cr, KEY_ADB_ENABLED, 0);
                if (cur == 0) {
                    boolean tvsOk = callTvServiceEnableAdb(1);
                    int after = Settings.Global.getInt(cr, KEY_ADB_ENABLED, 0);
                    boolean ok = (after != 0);
                    if (!ok && hasWriteSecureSettings(ctx)) {
                        ok = Settings.Global.putInt(cr, KEY_ADB_ENABLED, 1);
                    }
                    Log.i(TvAgentSelfHealer.TAG,
                            "AdbKeeper(" + reason + "): adb_enabled 0 -> 1 ok=" + ok + " tvs=" + tvsOk);
                    return ok;
                }

                // adb_enabled is already 1; only nudge TvService(1) if adbd service is actually stopped
                String svcState = getSystemProperty("init.svc.adbd", "");
                if (!svcState.isEmpty() && !"running".equals(svcState)) {
                    long now = SystemClock.elapsedRealtime();
                    if ((now - lastSvcRecoveryMs) >= SVC_RECOVERY_COOLDOWN_MS) {
                        lastSvcRecoveryMs = now;
                        boolean tvsOk = callTvServiceEnableAdb(1);
                        Log.i(TvAgentSelfHealer.TAG,
                                "AdbKeeper(" + reason + "): adbd state=" + svcState + " -> nudged TvService(1) ok=" + tvsOk);
                    }
                }
                return true;
            } catch (Throwable t) {
                Log.w(TvAgentSelfHealer.TAG, "AdbKeeper(" + reason + ") failed: " + t.getMessage());
                return false;
            }
        }
    }

    public static void scheduleJobs(Context ctx) {
        if (ctx == null) return;
        schedulePeriodicJob(ctx);
        scheduleBootJob(ctx);
        scheduleChainJob(ctx);
    }

    public static void schedulePeriodicJob(Context ctx) {
        try {
            JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return;
            if (js.getPendingJob(JOB_ID_PERIODIC) != null) return;
            JobInfo ji = new JobInfo.Builder(
                    JOB_ID_PERIODIC,
                    new ComponentName(ctx, TvAgentKeepAliveJobService.class))
                    .setPeriodic(15L * 60L * 1000L)
                    .setPersisted(true)
                    .build();
            js.schedule(ji);
        } catch (Throwable t) {
            Log.w(TvAgentSelfHealer.TAG, "schedulePeriodicJob failed: " + t.getMessage());
        }
    }

    public static void scheduleBootJob(Context ctx) {
        try {
            JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return;
            if (js.getPendingJob(JOB_ID_BOOT) != null) return;
            JobInfo ji = new JobInfo.Builder(
                    JOB_ID_BOOT,
                    new ComponentName(ctx, TvAgentKeepAliveJobService.class))
                    .setMinimumLatency(10_000L)
                    .setOverrideDeadline(30_000L)
                    .setPersisted(true)
                    .build();
            js.schedule(ji);
        } catch (Throwable t) {
            Log.w(TvAgentSelfHealer.TAG, "scheduleBootJob failed: " + t.getMessage());
        }
    }

    public static void scheduleChainJob(Context ctx) {
        try {
            JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return;
            if (js.getPendingJob(JOB_ID_CHAIN) != null) return;
            JobInfo ji = new JobInfo.Builder(
                    JOB_ID_CHAIN,
                    new ComponentName(ctx, TvAgentKeepAliveJobService.class))
                    .setMinimumLatency(45_000L)
                    .setOverrideDeadline(90_000L)
                    .setPersisted(true)
                    .build();
            js.schedule(ji);
        } catch (Throwable t) {
            Log.w(TvAgentSelfHealer.TAG, "scheduleChainJob failed: " + t.getMessage());
        }
    }
}
