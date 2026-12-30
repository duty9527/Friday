package local.friday.tvagent;

import android.content.ComponentName;
import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.AudioPlaybackConfiguration;
import android.media.MediaMetadata;
import android.media.session.MediaController;
import android.media.session.MediaSessionManager;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.SystemClock;
import android.util.Log;
import android.view.KeyEvent;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.List;
import java.util.Locale;

/**
 * Native AudioManager volume/mute control and real playback-state / transport control
 * backed by MediaSessionManager (via TvAgentNotificationListenerService) + AudioManager.
 */
public final class TvAgentMediaMonitor {
    private TvAgentMediaMonitor() {
    }

    public static JSONObject getAudioState(Context context) throws Exception {
        JSONObject out = new JSONObject();
        int volume = 0;
        int maxVolume = 100;
        boolean muted = false;
        boolean audioActive = false;
        int activePlaybackCount = 0;

        if (context != null) {
            try {
                AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
                if (am != null) {
                    volume = am.getStreamVolume(AudioManager.STREAM_MUSIC);
                    maxVolume = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
                    muted = am.isStreamMute(AudioManager.STREAM_MUSIC);
                    audioActive = am.isMusicActive();
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        try {
                            List<AudioPlaybackConfiguration> configs = am.getActivePlaybackConfigurations();
                            if (configs != null) {
                                for (AudioPlaybackConfiguration cfg : configs) {
                                    if (cfg == null) continue;
                                    AudioAttributes attrs = cfg.getAudioAttributes();
                                    int usage = attrs != null ? attrs.getUsage() : AudioAttributes.USAGE_UNKNOWN;
                                    if (usage == AudioAttributes.USAGE_MEDIA
                                            || usage == AudioAttributes.USAGE_GAME
                                            || usage == AudioAttributes.USAGE_UNKNOWN) {
                                        activePlaybackCount++;
                                    }
                                }
                            }
                        } catch (Throwable ignored) {
                        }
                    }
                }
            } catch (Throwable t) {
                Log.w(TvAgentSelfHealer.TAG, "getAudioState warning: " + t.getMessage());
            }
        }

        int percent = maxVolume > 0 ? Math.round((volume * 100f) / maxVolume) : 0;
        out.put("volume", volume);
        out.put("maxVolume", maxVolume);
        out.put("volumePercent", clamp(percent, 0, 100));
        out.put("muted", muted);
        out.put("audioActive", audioActive || activePlaybackCount > 0);
        out.put("activePlaybackCount", activePlaybackCount);
        return out;
    }

    public static JSONObject setVolume(
            Context context,
            Integer level,
            Integer percent,
            Integer delta,
            Boolean mute,
            boolean showUi) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "set_volume");
        res.put("via", "audio_manager");

        if (context == null) {
            res.put("ok", false);
            res.put("detail", "no_context");
            return res;
        }
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (am == null) {
            res.put("ok", false);
            res.put("detail", "audio_manager_unavailable");
            return res;
        }

        int maxVolume = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
        int beforeVolume = am.getStreamVolume(AudioManager.STREAM_MUSIC);
        boolean beforeMuted = am.isStreamMute(AudioManager.STREAM_MUSIC);
        int flags = showUi ? AudioManager.FLAG_SHOW_UI : 0;

        try {
            if (mute != null) {
                am.adjustStreamVolume(
                        AudioManager.STREAM_MUSIC,
                        mute ? AudioManager.ADJUST_MUTE : AudioManager.ADJUST_UNMUTE,
                        flags);
            }
            if (percent != null) {
                int clampedPct = clamp(percent, 0, 100);
                int target = maxVolume > 0 ? Math.round((clampedPct * maxVolume) / 100f) : 0;
                am.setStreamVolume(AudioManager.STREAM_MUSIC, clamp(target, 0, maxVolume), flags);
            } else if (level != null) {
                int target = clamp(level, 0, maxVolume);
                am.setStreamVolume(AudioManager.STREAM_MUSIC, target, flags);
            } else if (delta != null) {
                int target = clamp(beforeVolume + delta, 0, maxVolume);
                am.setStreamVolume(AudioManager.STREAM_MUSIC, target, flags);
            }

            int afterVolume = am.getStreamVolume(AudioManager.STREAM_MUSIC);
            boolean afterMuted = am.isStreamMute(AudioManager.STREAM_MUSIC);
            int afterPercent = maxVolume > 0 ? Math.round((afterVolume * 100f) / maxVolume) : 0;

            res.put("ok", true);
            res.put("before", beforeVolume);
            res.put("volume", afterVolume);
            res.put("maxVolume", maxVolume);
            res.put("volumePercent", clamp(afterPercent, 0, 100));
            res.put("beforeMuted", beforeMuted);
            res.put("muted", afterMuted);
            res.put("detail", "volume:" + beforeVolume + "->" + afterVolume + (afterMuted ? "(muted)" : ""));
            return res;
        } catch (Throwable t) {
            res.put("ok", false);
            res.put("detail", "audio_manager_error:" + t.getMessage());
            return res;
        }
    }

    public static JSONObject getPlaybackState(Context context) throws Exception {
        JSONObject audio = getAudioState(context);
        JSONObject out = new JSONObject();
        out.put("volume", audio.optInt("volume", 0));
        out.put("maxVolume", audio.optInt("maxVolume", 100));
        out.put("volumePercent", audio.optInt("volumePercent", 0));
        out.put("muted", audio.optBoolean("muted", false));
        boolean audioActive = audio.optBoolean("audioActive", false);
        out.put("audioActive", audioActive);
        out.put("activePlaybackCount", audio.optInt("activePlaybackCount", 0));

        String playbackState = "none";
        String mediaPackage = "";
        String mediaTitle = "";
        String mediaSubtitle = "";
        long positionMs = -1L;
        long durationMs = -1L;
        JSONArray sessionsArr = new JSONArray();

        List<MediaController> controllers = getActiveControllers(context);
        MediaController best = pickBestController(controllers);

        if (controllers != null) {
            int count = 0;
            for (MediaController mc : controllers) {
                if (mc == null || count >= 4) continue;
                JSONObject item = summarizeController(mc);
                sessionsArr.put(item);
                count++;
            }
        }

        if (best != null) {
            JSONObject summary = summarizeController(best);
            playbackState = summary.optString("state", "none");
            mediaPackage = summary.optString("package", "");
            mediaTitle = summary.optString("title", "");
            mediaSubtitle = summary.optString("subtitle", "");
            positionMs = summary.optLong("positionMs", -1L);
            durationMs = summary.optLong("durationMs", -1L);
        }

        boolean isPlaying = "playing".equals(playbackState)
                || (audioActive && !"paused".equals(playbackState) && !"stopped".equals(playbackState));

        out.put("playbackState", playbackState);
        out.put("isPlaying", isPlaying);
        out.put("mediaPackage", mediaPackage);
        out.put("mediaTitle", mediaTitle);
        out.put("mediaSubtitle", mediaSubtitle);
        if (positionMs >= 0L) out.put("positionMs", positionMs);
        if (durationMs > 0L) out.put("durationMs", durationMs);
        out.put("mediaSessions", sessionsArr);
        return out;
    }

    public static JSONObject controlMedia(
            Context context,
            String rawOp,
            Long positionMs,
            Long deltaMs) throws Exception {
        JSONObject res = new JSONObject();
        res.put("action", "media");
        String op = rawOp != null ? rawOp.trim().toLowerCase(Locale.ROOT) : "";
        res.put("op", op);

        if (context == null) {
            res.put("ok", false);
            res.put("detail", "no_context");
            return res;
        }

        if ("status".equals(op) || "info".equals(op) || op.isEmpty()) {
            JSONObject state = getPlaybackState(context);
            res.put("ok", true);
            res.put("via", "media_session");
            res.put("detail", "media_status:" + state.optString("playbackState", "none"));
            copyPlaybackFields(state, res);
            return res;
        }

        List<MediaController> controllers = getActiveControllers(context);
        MediaController best = pickBestController(controllers);
        boolean dispatched = false;
        String via = "";

        if (best != null) {
            try {
                MediaController.TransportControls tc = best.getTransportControls();
                PlaybackState ps = best.getPlaybackState();
                long currentPos = computeExtrapolatedPosition(ps);
                switch (op) {
                    case "play":
                    case "resume":
                        tc.play();
                        dispatched = true;
                        break;
                    case "pause":
                        tc.pause();
                        dispatched = true;
                        break;
                    case "play_pause":
                    case "toggle":
                        if (ps != null && ps.getState() == PlaybackState.STATE_PLAYING) {
                            tc.pause();
                        } else {
                            tc.play();
                        }
                        dispatched = true;
                        break;
                    case "stop":
                        tc.stop();
                        dispatched = true;
                        break;
                    case "next":
                        tc.skipToNext();
                        dispatched = true;
                        break;
                    case "previous":
                    case "prev":
                        tc.skipToPrevious();
                        dispatched = true;
                        break;
                    case "fast_forward":
                    case "ff":
                        if (deltaMs != null && deltaMs > 0L && currentPos >= 0L) {
                            tc.seekTo(currentPos + deltaMs);
                        } else {
                            tc.fastForward();
                        }
                        dispatched = true;
                        break;
                    case "rewind":
                    case "rw":
                        if (deltaMs != null && deltaMs > 0L && currentPos >= 0L) {
                            tc.seekTo(Math.max(0L, currentPos - deltaMs));
                        } else {
                            tc.rewind();
                        }
                        dispatched = true;
                        break;
                    case "seek":
                        if (positionMs != null && positionMs >= 0L) {
                            tc.seekTo(positionMs);
                            dispatched = true;
                        } else if (deltaMs != null && currentPos >= 0L) {
                            tc.seekTo(Math.max(0L, currentPos + deltaMs));
                            dispatched = true;
                        } else {
                            res.put("ok", false);
                            res.put("detail", "seek requires positionMs or deltaMs with active position");
                            return res;
                        }
                        break;
                    default:
                        res.put("ok", false);
                        res.put("detail", "Unsupported media op: " + op);
                        return res;
                }
                if (dispatched) {
                    via = "media_session:" + best.getPackageName();
                }
            } catch (Throwable t) {
                Log.w(TvAgentSelfHealer.TAG, "MediaController control failed: " + t.getMessage());
            }
        }

        if (!dispatched) {
            if ("seek".equals(op)) {
                res.put("ok", false);
                res.put("detail", "No active MediaSession available for seek");
                return res;
            }
            int keyCode = mapMediaKeyCode(op);
            if (keyCode == -1) {
                res.put("ok", false);
                res.put("detail", "Unsupported media op: " + op);
                return res;
            }
            dispatched = dispatchMediaKey(context, keyCode);
            via = dispatched ? "audio_manager_media_key" : "media_key_failed";
        }

        if (dispatched) {
            SystemClock.sleep(220L);
        }

        JSONObject postState = getPlaybackState(context);
        res.put("ok", dispatched);
        res.put("via", via);
        res.put("detail", (dispatched ? "media_ok:" : "media_failed:") + op + " (" + via + ")");
        copyPlaybackFields(postState, res);
        return res;
    }

    public static boolean dispatchMediaKey(Context context, int keyCode) {
        if (context == null || keyCode <= 0) return false;
        try {
            AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return false;
            long now = SystemClock.uptimeMillis();
            am.dispatchMediaKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0));
            am.dispatchMediaKeyEvent(new KeyEvent(now, now + 15L, KeyEvent.ACTION_UP, keyCode, 0));
            return true;
        } catch (Throwable t) {
            Log.w(TvAgentSelfHealer.TAG, "dispatchMediaKey failed: " + t.getMessage());
            return false;
        }
    }

    private static int mapMediaKeyCode(String op) {
        if ("play".equals(op) || "resume".equals(op)) return KeyEvent.KEYCODE_MEDIA_PLAY;
        if ("pause".equals(op)) return KeyEvent.KEYCODE_MEDIA_PAUSE;
        if ("play_pause".equals(op) || "toggle".equals(op)) return KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE;
        if ("stop".equals(op)) return KeyEvent.KEYCODE_MEDIA_STOP;
        if ("next".equals(op)) return KeyEvent.KEYCODE_MEDIA_NEXT;
        if ("previous".equals(op) || "prev".equals(op)) return KeyEvent.KEYCODE_MEDIA_PREVIOUS;
        if ("fast_forward".equals(op) || "ff".equals(op)) return KeyEvent.KEYCODE_MEDIA_FAST_FORWARD;
        if ("rewind".equals(op) || "rw".equals(op)) return KeyEvent.KEYCODE_MEDIA_REWIND;
        return -1;
    }

    private static List<MediaController> getActiveControllers(Context context) {
        if (context == null) return null;
        try {
            MediaSessionManager msm = (MediaSessionManager) context.getSystemService(Context.MEDIA_SESSION_SERVICE);
            if (msm == null) return null;
            ComponentName listener = new ComponentName(context, TvAgentNotificationListenerService.class);
            return msm.getActiveSessions(listener);
        } catch (SecurityException se) {
            // NotificationListenerService not bound/granted yet
            return null;
        } catch (Throwable t) {
            Log.w(TvAgentSelfHealer.TAG, "getActiveSessions warning: " + t.getMessage());
            return null;
        }
    }

    private static MediaController pickBestController(List<MediaController> controllers) {
        if (controllers == null || controllers.isEmpty()) return null;
        MediaController best = null;
        int bestScore = -1;
        for (MediaController mc : controllers) {
            if (mc == null) continue;
            PlaybackState ps = mc.getPlaybackState();
            int score = 1;
            if (ps != null) {
                switch (ps.getState()) {
                    case PlaybackState.STATE_PLAYING:
                        score = 100;
                        break;
                    case PlaybackState.STATE_BUFFERING:
                    case PlaybackState.STATE_CONNECTING:
                        score = 80;
                        break;
                    case PlaybackState.STATE_PAUSED:
                        score = 60;
                        break;
                    case PlaybackState.STATE_FAST_FORWARDING:
                    case PlaybackState.STATE_REWINDING:
                        score = 70;
                        break;
                    case PlaybackState.STATE_STOPPED:
                        score = 20;
                        break;
                    default:
                        score = 10;
                        break;
                }
            }
            if (score > bestScore) {
                bestScore = score;
                best = mc;
            }
        }
        return best;
    }

    private static JSONObject summarizeController(MediaController mc) throws Exception {
        JSONObject item = new JSONObject();
        item.put("package", mc.getPackageName() != null ? mc.getPackageName() : "");
        PlaybackState ps = mc.getPlaybackState();
        String stateStr = playbackStateName(ps != null ? ps.getState() : PlaybackState.STATE_NONE);
        item.put("state", stateStr);
        long pos = computeExtrapolatedPosition(ps);
        if (pos >= 0L) item.put("positionMs", pos);

        MediaMetadata meta = mc.getMetadata();
        String title = "";
        String subtitle = "";
        long duration = -1L;
        if (meta != null) {
            title = firstNonEmpty(
                    meta.getString(MediaMetadata.METADATA_KEY_TITLE),
                    meta.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE));
            subtitle = firstNonEmpty(
                    meta.getString(MediaMetadata.METADATA_KEY_ARTIST),
                    meta.getString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE),
                    meta.getString(MediaMetadata.METADATA_KEY_ALBUM));
            duration = meta.getLong(MediaMetadata.METADATA_KEY_DURATION);
        }
        item.put("title", title);
        item.put("subtitle", subtitle);
        if (duration > 0L) item.put("durationMs", duration);
        return item;
    }

    private static long computeExtrapolatedPosition(PlaybackState ps) {
        if (ps == null) return -1L;
        long pos = ps.getPosition();
        if (pos < 0L) return -1L;
        if (ps.getState() == PlaybackState.STATE_PLAYING && ps.getLastPositionUpdateTime() > 0L) {
            long delta = Math.max(0L, SystemClock.elapsedRealtime() - ps.getLastPositionUpdateTime());
            float speed = ps.getPlaybackSpeed() > 0f ? ps.getPlaybackSpeed() : 1.0f;
            return pos + (long) (delta * speed);
        }
        return pos;
    }

    private static String playbackStateName(int state) {
        switch (state) {
            case PlaybackState.STATE_PLAYING: return "playing";
            case PlaybackState.STATE_PAUSED: return "paused";
            case PlaybackState.STATE_BUFFERING: return "buffering";
            case PlaybackState.STATE_CONNECTING: return "connecting";
            case PlaybackState.STATE_STOPPED: return "stopped";
            case PlaybackState.STATE_FAST_FORWARDING: return "fast_forwarding";
            case PlaybackState.STATE_REWINDING: return "rewinding";
            case PlaybackState.STATE_ERROR: return "error";
            default: return "none";
        }
    }

    private static void copyPlaybackFields(JSONObject src, JSONObject dst) throws Exception {
        String[] keys = {
                "playbackState", "isPlaying", "audioActive", "activePlaybackCount",
                "mediaPackage", "mediaTitle", "mediaSubtitle", "positionMs", "durationMs",
                "volume", "maxVolume", "volumePercent", "muted", "mediaSessions"
        };
        for (String k : keys) {
            if (src.has(k)) {
                dst.put(k, src.get(k));
            }
        }
    }

    private static String firstNonEmpty(String... values) {
        if (values == null) return "";
        for (String v : values) {
            if (v != null && !v.trim().isEmpty()) return v.trim();
        }
        return "";
    }

    private static int clamp(int value, int min, int max) {
        return Math.max(min, Math.min(max, value));
    }
}
