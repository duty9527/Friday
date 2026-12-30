package local.friday.tvagent;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.media.tv.TvInputInfo;
import android.media.tv.TvInputManager;
import android.os.IBinder;
import android.os.Parcel;
import android.provider.Settings;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.reflect.Method;
import java.util.List;
import java.util.Locale;

/**
 * Native zero-root hardware control bridge for Xiaomi / Redmi Amlogic Android TVs:
 * - Xiaomi TvService Binder ("mitv.internal.ITvService"):
 *     tx 88   : getDisplayResolution()
 *     tx 4301 : screen power off/on with automatic backlight save/restore (息屏听歌)
 *     tx 5002 : audio output device switch (HDMI ARC vs internal speaker)
 *     tx 5500 : front power LED mode & frequency
 *     tx 5600 : native STR sleep (MITV_SERVICE_GOTO_SLEEP)
 * - Amlogic SystemControlManager ("com.droidlogic.app.SystemControlManager"):
 *     GetBacklight / SetBacklight
 *     GetPQMode / SetPQMode
 *     GetColorTemperature / SetColorTemperature
 *     GetEyeProtectionMode / SetEyeProtectionMode
 *     GetSourceHdrType
 * - Xiaomi MiTVTVPlayer direct HDMI / AV input source switching via EXTSRC_PLAY intent.
 */
public final class TvAgentHardwareBridge {
    private static final String TV_SERVICE_NAME = "TvService";
    private static final String TV_SERVICE_INTERFACE = "mitv.internal.ITvService";
    private static final int TX_GET_RESOLUTION = 88;
    private static final int TX_SET_LCD_ENABLE = 4300;
    private static final int TX_SCREEN_POWER = 4301;
    private static final int TX_AUDIO_SET_OUTPUT = 5002;
    private static final int TX_SET_LED_MODE = 5500;
    private static final int TX_GOTO_SLEEP = 5600;

    private static final String SCM_CLASS = "com.droidlogic.app.SystemControlManager";
    private static final String SETTING_CURRENT_INPUT_ID = "mitv_current_inputid";
    private static final String SETTING_SOUND_OUTPUT_DEVICE = "sound_output_device";

    public static final int INPUT_AV1 = 2;
    public static final int INPUT_HDMI1 = 23;
    public static final int INPUT_HDMI2 = 24;
    public static final int INPUT_HDMI3 = 25;
    public static final int INPUT_ANDROID = 34;

    private static volatile boolean screenOffTracked = false;

    private TvAgentHardwareBridge() {
    }

    private static IBinder getTvServiceBinder() {
        try {
            Class<?> sm = Class.forName("android.os.ServiceManager");
            Object svc = sm.getMethod("getService", String.class).invoke(null, TV_SERVICE_NAME);
            return svc instanceof IBinder ? (IBinder) svc : null;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static Object getSystemControlManager() {
        try {
            Class<?> cls = Class.forName(SCM_CLASS);
            Method m = cls.getMethod("getInstance");
            return m.invoke(null);
        } catch (Throwable ignored) {
            return null;
        }
    }

    public static boolean isTvServiceAvailable() {
        return getTvServiceBinder() != null;
    }

    public static boolean isSystemControlAvailable() {
        return getSystemControlManager() != null;
    }

    public static boolean isScreenOffTracked() {
        return screenOffTracked;
    }

    public static String getDisplayResolution() {
        IBinder binder = getTvServiceBinder();
        if (binder == null) return "";
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(TV_SERVICE_INTERFACE);
            if (binder.transact(TX_GET_RESOLUTION, data, reply, 0)) {
                reply.readException();
                String res = reply.readString();
                return res != null ? res.trim() : "";
            }
        } catch (Throwable ignored) {
        } finally {
            reply.recycle();
            data.recycle();
        }
        return "";
    }

    /**
     * Native Xiaomi STR sleep via TvService tx 5600 (MITV_SERVICE_GOTO_SLEEP).
     * Does not require IR or root.
     */
    public static JSONObject sleepNow() throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "sleep");
        res.put("via", "tvservice_5600");
        IBinder binder = getTvServiceBinder();
        if (binder == null) {
            res.put("ok", false);
            res.put("detail", "TvService binder unavailable");
            return res;
        }
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(TV_SERVICE_INTERFACE);
            boolean ok = binder.transact(TX_GOTO_SLEEP, data, reply, 0);
            res.put("ok", ok);
            res.put("detail", ok ? "native_str_sleep_dispatched" : "tvservice_5600_failed");
            return res;
        } catch (Throwable t) {
            res.put("ok", false);
            res.put("detail", "tvservice_5600_error:" + t.getMessage());
            return res;
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    /**
     * Turns only the LCD panel & backlight off (keeping system awake & audio playing)
     * or restores LCD + previously saved backlight via TvService tx 4301.
     */
    public static JSONObject setScreenPower(boolean on) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "screen_power");
        res.put("on", on);
        res.put("via", "tvservice_4301");
        IBinder binder = getTvServiceBinder();
        if (binder == null) {
            res.put("ok", false);
            res.put("detail", "TvService binder unavailable");
            return res;
        }
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(TV_SERVICE_INTERFACE);
            data.writeInt(on ? 1 : 0);
            boolean ok = binder.transact(TX_SCREEN_POWER, data, reply, 0);
            reply.readException();
            if (ok) {
                screenOffTracked = !on;
            }
            res.put("ok", ok);
            res.put("screenOff", screenOffTracked);
            res.put("detail", ok ? (on ? "screen_on_restored" : "screen_off_audio_active") : "tvservice_4301_failed");
            return res;
        } catch (Throwable t) {
            // Fallback to raw TX_SET_LCD_ENABLE (4300) if 4301 failed
            try {
                Parcel d2 = Parcel.obtain();
                Parcel r2 = Parcel.obtain();
                try {
                    d2.writeInterfaceToken(TV_SERVICE_INTERFACE);
                    d2.writeInt(on ? 1 : 0);
                    boolean ok2 = binder.transact(TX_SET_LCD_ENABLE, d2, r2, 0);
                    r2.readException();
                    if (ok2) screenOffTracked = !on;
                    res.put("ok", ok2);
                    res.put("via", "tvservice_4300");
                    res.put("screenOff", screenOffTracked);
                    res.put("detail", ok2 ? (on ? "lcd_on" : "lcd_off") : "tvservice_4300_failed");
                    return res;
                } finally {
                    r2.recycle();
                    d2.recycle();
                }
            } catch (Throwable t2) {
                res.put("ok", false);
                res.put("detail", "screen_power_error:" + t.getMessage());
                return res;
            }
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    public static JSONObject setAudioOutput(String rawMode) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "audio_output");
        res.put("via", "tvservice_5002");
        String norm = normalizeToken(rawMode);
        Boolean isArc;
        if ("arc".equals(norm) || "earc".equals(norm) || "hdmi_arc".equals(norm)
                || "hdmi".equals(norm) || "soundbar".equals(norm) || "外接音响".equals(norm) || "回音壁".equals(norm)) {
            isArc = Boolean.TRUE;
        } else if ("speaker".equals(norm) || "internal".equals(norm) || "tv".equals(norm)
                || "本机".equals(norm) || "扬声器".equals(norm) || "电视扬声器".equals(norm)) {
            isArc = Boolean.FALSE;
        } else {
            res.put("ok", false);
            res.put("detail", "Unsupported audioOutput (use 'speaker' or 'arc'): " + rawMode);
            return res;
        }

        IBinder binder = getTvServiceBinder();
        if (binder == null) {
            res.put("ok", false);
            res.put("detail", "TvService binder unavailable");
            return res;
        }
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(TV_SERVICE_INTERFACE);
            data.writeInt(isArc ? 1 : 0);
            boolean ok = binder.transact(TX_AUDIO_SET_OUTPUT, data, reply, 0);
            reply.readException();
            res.put("ok", ok);
            res.put("audioOutput", isArc ? "arc" : "speaker");
            res.put("detail", ok ? ("audio_output:" + (isArc ? "arc" : "speaker")) : "tvservice_5002_failed");
            return res;
        } catch (Throwable t) {
            res.put("ok", false);
            res.put("detail", "audio_output_error:" + t.getMessage());
            return res;
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    public static JSONObject setLedMode(int mode, int frequency) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "led_mode");
        res.put("via", "tvservice_5500");
        IBinder binder = getTvServiceBinder();
        if (binder == null) {
            res.put("ok", false);
            res.put("detail", "TvService binder unavailable");
            return res;
        }
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(TV_SERVICE_INTERFACE);
            data.writeInt(mode);
            data.writeInt(frequency);
            boolean ok = binder.transact(TX_SET_LED_MODE, data, reply, 0);
            reply.readException();
            res.put("ok", ok);
            res.put("mode", mode);
            res.put("frequency", frequency);
            return res;
        } catch (Throwable t) {
            res.put("ok", false);
            res.put("detail", "led_mode_error:" + t.getMessage());
            return res;
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    public static int getBacklight() {
        Object scm = getSystemControlManager();
        if (scm == null) return -1;
        try {
            Object val = scm.getClass().getMethod("GetBacklight").invoke(scm);
            return val instanceof Integer ? ((Integer) val).intValue() : -1;
        } catch (Throwable ignored) {
            return -1;
        }
    }

    public static JSONObject setBacklight(int rawLevel) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "backlight");
        res.put("via", "system_control");
        Object scm = getSystemControlManager();
        if (scm == null) {
            res.put("ok", false);
            res.put("detail", "SystemControlManager unavailable");
            return res;
        }
        int target = Math.max(0, Math.min(100, rawLevel));
        int before = getBacklight();
        try {
            Object ret = scm.getClass().getMethod("SetBacklight", int.class, int.class).invoke(scm, target, 1);
            int code = ret instanceof Integer ? ((Integer) ret).intValue() : -1;
            int after = getBacklight();
            boolean ok = code >= 0;
            if (ok && target > 0) {
                screenOffTracked = false;
            }
            res.put("ok", ok);
            res.put("before", before);
            res.put("backlight", after >= 0 ? after : target);
            res.put("retCode", code);
            res.put("detail", "backlight:" + before + "->" + (after >= 0 ? after : target));
            return res;
        } catch (Throwable t) {
            res.put("ok", false);
            res.put("detail", "setBacklight_error:" + t.getMessage());
            return res;
        }
    }

    public static int getPictureModeCode() {
        Object scm = getSystemControlManager();
        if (scm == null) return -1;
        try {
            Object val = scm.getClass().getMethod("GetPQMode").invoke(scm);
            return val instanceof Integer ? ((Integer) val).intValue() : -1;
        } catch (Throwable ignored) {
            return -1;
        }
    }

    public static String pictureModeName(int code) {
        switch (code) {
            case 0: return "standard";
            case 1: return "bright";
            case 2: return "soft";
            case 3: return "user";
            case 4: return "movie";
            case 5: return "colorful";
            case 6: return "monitor";
            case 7: return "game";
            case 8: return "sports";
            case 11: return "imax";
            case 13: return "hdr";
            case 14: return "hdr_game";
            case 15: return "hdr_movie";
            default: return code >= 0 ? ("mode_" + code) : "unknown";
        }
    }

    public static int parsePictureMode(String raw) {
        String s = normalizeToken(raw);
        if ("standard".equals(s) || "default".equals(s) || "标准".equals(s) || "默认".equals(s)) return 0;
        if ("bright".equals(s) || "vivid".equals(s) || "鲜艳".equals(s) || "高亮".equals(s) || "明亮".equals(s)) return 1;
        if ("soft".equals(s) || "softness".equals(s) || "柔和".equals(s)) return 2;
        if ("user".equals(s) || "custom".equals(s) || "自定义".equals(s) || "用户".equals(s)) return 3;
        if ("movie".equals(s) || "cinema".equals(s) || "film".equals(s) || "电影".equals(s) || "影院".equals(s)) return 4;
        if ("colorful".equals(s) || "炫彩".equals(s)) return 5;
        if ("monitor".equals(s) || "pc".equals(s) || "显示器".equals(s) || "办公".equals(s)) return 6;
        if ("game".equals(s) || "游戏".equals(s)) return 7;
        if ("sports".equals(s) || "sport".equals(s) || "体育".equals(s) || "运动".equals(s)) return 8;
        try {
            int n = Integer.parseInt(s);
            if (n >= 0 && n <= 19) return n;
        } catch (NumberFormatException ignored) {
        }
        return -1;
    }

    public static JSONObject setPictureMode(String rawMode) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "picture_mode");
        res.put("via", "system_control");
        int code = parsePictureMode(rawMode);
        if (code < 0) {
            res.put("ok", false);
            res.put("detail", "Unsupported pictureMode: " + rawMode + " (use standard/movie/game/bright/soft/colorful/monitor/sports/user)");
            return res;
        }
        Object scm = getSystemControlManager();
        if (scm == null) {
            res.put("ok", false);
            res.put("detail", "SystemControlManager unavailable");
            return res;
        }
        int before = getPictureModeCode();
        try {
            Object ret = scm.getClass()
                    .getMethod("SetPQMode", int.class, int.class, int.class)
                    .invoke(scm, code, 1, 0);
            int rc = ret instanceof Integer ? ((Integer) ret).intValue() : -1;
            int after = getPictureModeCode();
            res.put("ok", rc >= 0);
            res.put("before", pictureModeName(before));
            res.put("pictureModeCode", after >= 0 ? after : code);
            res.put("pictureMode", pictureModeName(after >= 0 ? after : code));
            res.put("retCode", rc);
            res.put("detail", "pictureMode:" + pictureModeName(before) + "->" + pictureModeName(after >= 0 ? after : code));
            return res;
        } catch (Throwable t) {
            res.put("ok", false);
            res.put("detail", "setPictureMode_error:" + t.getMessage());
            return res;
        }
    }

    public static int getColorTempCode() {
        Object scm = getSystemControlManager();
        if (scm == null) return -1;
        try {
            Object val = scm.getClass().getMethod("GetColorTemperature").invoke(scm);
            return val instanceof Integer ? ((Integer) val).intValue() : -1;
        } catch (Throwable ignored) {
            return -1;
        }
    }

    public static String colorTempName(int code) {
        switch (code) {
            case 0: return "standard";
            case 1: return "warm";
            case 2: return "cool";
            case 3: return "user";
            case 4: return "warmer";
            case 5: return "cooler";
            default: return code >= 0 ? ("temp_" + code) : "unknown";
        }
    }

    public static int parseColorTemp(String raw) {
        String s = normalizeToken(raw);
        if ("standard".equals(s) || "default".equals(s) || "标准".equals(s) || "默认".equals(s)) return 0;
        if ("warm".equals(s) || "暖".equals(s) || "暖色".equals(s)) return 1;
        if ("cool".equals(s) || "cold".equals(s) || "冷".equals(s) || "冷色".equals(s)) return 2;
        if ("user".equals(s) || "custom".equals(s) || "自定义".equals(s)) return 3;
        if ("warmer".equals(s) || "偏暖".equals(s)) return 4;
        if ("cooler".equals(s) || "colder".equals(s) || "偏冷".equals(s)) return 5;
        return -1;
    }

    public static JSONObject setColorTemp(String rawTemp) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "color_temp");
        res.put("via", "system_control");
        int code = parseColorTemp(rawTemp);
        if (code < 0) {
            res.put("ok", false);
            res.put("detail", "Unsupported colorTemp: " + rawTemp + " (use standard/warm/cool/warmer/cooler)");
            return res;
        }
        Object scm = getSystemControlManager();
        if (scm == null) {
            res.put("ok", false);
            res.put("detail", "SystemControlManager unavailable");
            return res;
        }
        int before = getColorTempCode();
        try {
            Object ret = scm.getClass().getMethod("SetColorTemperature", int.class, int.class).invoke(scm, code, 1);
            int rc = ret instanceof Integer ? ((Integer) ret).intValue() : -1;
            int after = getColorTempCode();
            res.put("ok", rc >= 0);
            res.put("before", colorTempName(before));
            res.put("colorTemp", colorTempName(after >= 0 ? after : code));
            res.put("retCode", rc);
            return res;
        } catch (Throwable t) {
            res.put("ok", false);
            res.put("detail", "setColorTemp_error:" + t.getMessage());
            return res;
        }
    }

    public static int getEyeProtectionState(Context ctx) {
        Object scm = getSystemControlManager();
        if (scm == null) return -1;
        try {
            // Amlogic source input 0 = MPEG/Android (fallback check current source if needed)
            Object val = scm.getClass().getMethod("GetEyeProtectionMode", int.class).invoke(scm, 0);
            return val instanceof Integer ? ((Integer) val).intValue() : -1;
        } catch (Throwable ignored) {
            return -1;
        }
    }

    public static JSONObject setEyeProtection(Context ctx, boolean enable) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "eye_protection");
        res.put("via", "system_control");
        Object scm = getSystemControlManager();
        if (scm == null) {
            res.put("ok", false);
            res.put("detail", "SystemControlManager unavailable");
            return res;
        }
        try {
            int val = enable ? 1 : 0;
            Object ret = scm.getClass()
                    .getMethod("SetEyeProtectionMode", int.class, int.class, int.class)
                    .invoke(scm, 0, val, 1);
            int rc = ret instanceof Integer ? ((Integer) ret).intValue() : -1;
            int after = getEyeProtectionState(ctx);
            res.put("ok", rc >= 0);
            res.put("eyeProtection", after >= 0 ? (after != 0) : enable);
            res.put("retCode", rc);
            return res;
        } catch (Throwable t) {
            res.put("ok", false);
            res.put("detail", "setEyeProtection_error:" + t.getMessage());
            return res;
        }
    }

    public static int getHdrType() {
        Object scm = getSystemControlManager();
        if (scm == null) return -1;
        try {
            Object val = scm.getClass().getMethod("GetSourceHdrType").invoke(scm);
            return val instanceof Integer ? ((Integer) val).intValue() : -1;
        } catch (Throwable ignored) {
            return -1;
        }
    }

    public static String hdrTypeName(int code) {
        switch (code) {
            case 0: return "sdr";
            case 1: return "hdr10";
            case 2: return "hlg";
            case 3: return "dolby_vision";
            case 5: return "hdr10_plus";
            default: return code >= 0 ? ("hdr_" + code) : "unknown";
        }
    }

    public static String inputSourceName(int id) {
        switch (id) {
            case INPUT_HDMI1: return "hdmi1";
            case INPUT_HDMI2: return "hdmi2";
            case INPUT_HDMI3: return "hdmi3";
            case INPUT_AV1: return "av1";
            case INPUT_ANDROID: return "android";
            case 1: return "atv";
            case 28: return "dtv";
            default: return "source_" + id;
        }
    }

    public static String audioOutputName(int id) {
        switch (id) {
            case 0: return "speaker";
            case 1: return "external_speaker";
            case 2: return "mi_soundbar";
            case 3: return "hdmi_arc";
            case 4: return "mi_port";
            case 5: return "headset";
            case 6: return "bluetooth";
            case 7: return "usb_audio";
            case 8: return "hdmi_earc";
            default: return "device_" + id;
        }
    }

    public static JSONObject switchInputSource(Context ctx, String rawSource) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "input_source");
        String norm = normalizeToken(rawSource);
        if ("home".equals(norm) || "android".equals(norm) || "tv".equals(norm)
                || "桌面".equals(norm) || "主页".equals(norm) || "本机".equals(norm) || "系统".equals(norm)) {
            boolean ok = TvAgentSelfHealer.launchHomeFallback(ctx);
            res.put("ok", ok);
            res.put("inputSource", "android");
            res.put("via", "home_intent");
            res.put("detail", ok ? "switched_to_android_home" : "home_launch_failed");
            return res;
        }

        int sourceId = -1;
        String label = norm;
        if ("hdmi1".equals(norm) || "hdmi_1".equals(norm) || "hdmi-1".equals(norm) || "hdmi".equals(norm)) {
            sourceId = INPUT_HDMI1;
            label = "hdmi1";
        } else if ("hdmi2".equals(norm) || "hdmi_2".equals(norm) || "hdmi-2".equals(norm)) {
            sourceId = INPUT_HDMI2;
            label = "hdmi2";
        } else if ("hdmi3".equals(norm) || "hdmi_3".equals(norm) || "hdmi-3".equals(norm)) {
            sourceId = INPUT_HDMI3;
            label = "hdmi3";
        } else if ("av".equals(norm) || "av1".equals(norm) || "cvbs".equals(norm)) {
            sourceId = INPUT_AV1;
            label = "av1";
        } else {
            res.put("ok", false);
            res.put("detail", "Unsupported inputSource: " + rawSource + " (use hdmi1, hdmi2, av1, or android/home)");
            return res;
        }

        TvAgentSelfHealer.wakeScreen(ctx);
        Intent intent = new Intent("com.xiaomi.mitv.tvplayer.EXTSRC_PLAY");
        intent.setComponent(new ComponentName(
                "com.xiaomi.mitv.tvplayer",
                "com.xiaomi.mitv.tvplayer.ExternalSourceActivity"));
        intent.putExtra("input", sourceId);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        boolean ok = TvAgentSelfHealer.startActivityReliably(ctx, intent);
        res.put("ok", ok);
        res.put("inputSource", label);
        res.put("sourceId", sourceId);
        res.put("via", "mitv_tvplayer_extsrc");
        res.put("detail", ok ? ("switched_to_" + label) : ("switch_failed_" + label));
        return res;
    }

    public static JSONArray getTvInputs(Context ctx) {
        JSONArray arr = new JSONArray();
        if (ctx == null) return arr;
        try {
            TvInputManager tim = (TvInputManager) ctx.getSystemService(Context.TV_INPUT_SERVICE);
            if (tim == null) return arr;
            List<TvInputInfo> list = tim.getTvInputList();
            if (list == null) return arr;
            for (TvInputInfo info : list) {
                if (info == null) continue;
                String id = info.getId();
                int state = tim.getInputState(id);
                JSONObject item = new JSONObject();
                item.put("id", id);
                CharSequence lbl = info.loadLabel(ctx);
                item.put("label", lbl != null ? lbl.toString() : id);
                item.put("state", state == TvInputManager.INPUT_STATE_CONNECTED ? "connected"
                        : state == TvInputManager.INPUT_STATE_CONNECTED_STANDBY ? "standby"
                        : "disconnected");
                arr.put(item);
            }
        } catch (Throwable t) {
            Log.w(TvAgentSelfHealer.TAG, "getTvInputs warning: " + t.getMessage());
        }
        return arr;
    }

    public static JSONObject getHardwareState(Context ctx, boolean includeInputs) throws Exception {
        JSONObject out = new JSONObject();
        out.put("tvServiceReady", isTvServiceAvailable());
        out.put("systemControlReady", isSystemControlAvailable());
        out.put("screenOff", screenOffTracked);

        String res = getDisplayResolution();
        if (!res.isEmpty()) out.put("resolution", res);

        int bl = getBacklight();
        if (bl >= 0) out.put("backlight", bl);

        int pq = getPictureModeCode();
        if (pq >= 0) {
            out.put("pictureModeCode", pq);
            out.put("pictureMode", pictureModeName(pq));
        }

        int ct = getColorTempCode();
        if (ct >= 0) {
            out.put("colorTempCode", ct);
            out.put("colorTemp", colorTempName(ct));
        }

        int eye = getEyeProtectionState(ctx);
        if (eye >= 0) {
            out.put("eyeProtection", eye != 0);
        }

        int hdr = getHdrType();
        if (hdr >= 0) {
            out.put("hdrType", hdrTypeName(hdr));
        }

        if (ctx != null) {
            try {
                int inputId = Settings.Global.getInt(ctx.getContentResolver(), SETTING_CURRENT_INPUT_ID, INPUT_ANDROID);
                out.put("inputSourceId", inputId);
                out.put("inputSource", inputSourceName(inputId));
            } catch (Throwable ignored) {
            }
            try {
                int audioDev = Settings.Global.getInt(ctx.getContentResolver(), SETTING_SOUND_OUTPUT_DEVICE, 0);
                out.put("audioOutputId", audioDev);
                out.put("audioOutput", audioOutputName(audioDev));
            } catch (Throwable ignored) {
            }
            if (includeInputs) {
                out.put("tvInputs", getTvInputs(ctx));
            }
        }
        return out;
    }

    private static String normalizeToken(String raw) {
        if (raw == null) return "";
        return raw.trim().toLowerCase(Locale.ROOT).replace(" ", "");
    }
}
