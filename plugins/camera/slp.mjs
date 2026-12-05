const SLP_KEY = 'RDpbLfCPsJZ7fiv';
const SLP_DICT =
  'yLwVl0zKqws7LgKPRQ84Mdt708T1qQ3Ha7xv3H7NyU84p21BriUWBU43odz3iP4rBL3cD02KZciXTysVXiV8ngg6vL48rPJyAUw0HurW20xqxv9aYb4M9wK1Ae0wlro510qXeU07kV57fQMc8L6aLgMLwygtc0F10a0Dg70TOoouyFhdysuRMO51yY5ZlOZZLEal1h0t9YQW0Ko7oBwmCAHoic4HYbUyVeU3sfQ1xtXcPcf1aT303wAQhv66qzW';

const DEFAULT_TIMEOUT_MS = 4500;

/**
 * Encode password using TP-LINK SLP XOR-dictionary cipher.
 * @param {string} password
 * @returns {string}
 */
export function encodeSlpPassword(password) {
  const pwd = String(password ?? '');
  const lp = pwd.length;
  const lk = SLP_KEY.length;
  const ld = SLP_DICT.length;
  const maxLen = Math.max(lp, lk);
  let out = '';
  for (let i = 0; i < maxLen; i += 1) {
    const cp = i < lp ? pwd.charCodeAt(i) : 187;
    const ck = i < lk ? SLP_KEY.charCodeAt(i) : 187;
    out += SLP_DICT.charAt((cp ^ ck) % ld);
  }
  return out;
}

/**
 * @param {{ host: string; username?: string; password?: string }} cam
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 * @returns {Promise<string>}
 */
export async function slpLogin(cam, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(`http://${cam.host}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'do',
        login: {
          username: cam.username || 'admin',
          password: encodeSlpPassword(cam.password || ''),
        },
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`SLP login HTTP ${res.status} (${cam.host})`);
    }
    const data = /** @type {Record<string, any>} */ (await res.json());
    if (data?.error_code !== 0) {
      throw new Error(`SLP login failed (error_code=${String(data?.error_code ?? 'unknown')})`);
    }
    const stok = String(data?.stok || data?.result?.stok || '').trim();
    if (!stok) {
      throw new Error('SLP login returned empty stok');
    }
    return stok;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`SLP login timeout after ${timeoutMs}ms (${cam.host})`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send an authenticated request to TP-LINK SLP `/stok=<stok>/ds`.
 * @param {{ host: string; username?: string; password?: string }} cam
 * @param {Record<string, unknown>} payload
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number; stok?: string }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function slpRequest(cam, payload, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const stok = options.stok || (await slpLogin(cam, { fetchFn, timeoutMs }));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(`http://${cam.host}/stok=${encodeURIComponent(stok)}/ds`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`SLP request HTTP ${res.status} (${cam.host})`);
    }
    const data = /** @type {Record<string, any>} */ (await res.json());
    if (data?.error_code !== 0) {
      throw new Error(`SLP error_code=${String(data?.error_code ?? 'unknown')}`);
    }
    return data;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`SLP request timeout after ${timeoutMs}ms (${cam.host})`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalize SLP get response into clean device feature state.
 * @param {Record<string, any>} raw
 */
export function parseDeviceFeatures(raw) {
  const lens = raw?.lens_mask?.lens_mask_info;
  const track = raw?.target_track?.target_track_info;
  const led = raw?.led?.config;
  const reboot = raw?.timing_reboot?.reboot;
  const imgCommon = raw?.image?.common;
  const imgSwitch = raw?.image?.switch;

  return {
    privacy: lens ? lens.enabled === 'on' : null,
    autoTrack: track ? track.enabled === 'on' : null,
    autoTrackPeopleOnly: track ? track.people_enabled === 'on' : null,
    trackMode: track?.track_mode ?? null,
    backTimeSec: track?.back_time !== undefined ? Number(track.back_time) : null,
    led: led ? led.enabled === 'on' : null,
    timingReboot: reboot
      ? {
          enabled: reboot.enabled === 'on',
          day: String(reboot.day ?? '7'),
          time: decodeURIComponent(String(reboot.time ?? '03%3a00%3a00')),
        }
      : null,
    wideDynamic: imgCommon ? imgCommon.wide_dynamic === 'on' : null,
    noiseReduce3d: imgCommon ? imgCommon.noise_reduce_3d === 'on' : null,
    ldc: imgSwitch ? imgSwitch.ldc_dynamic_mode === 'on' : null,
    nightVisionMode: imgSwitch?.night_vision_mode ?? null,
  };
}

/**
 * Read camera built-in features via TP-LINK SLP.
 * @param {{ host: string; username?: string; password?: string }} cam
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number; stok?: string }} [options]
 */
export async function getDeviceFeatures(cam, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const stok = options.stok || (await slpLogin(cam, { fetchFn, timeoutMs }));

  const sections = {
    lens_mask: { name: ['lens_mask_info'] },
    target_track: { name: ['target_track_info'] },
    led: { name: ['config'] },
    timing_reboot: { name: ['reboot'] },
    image: { name: ['common', 'switch'] },
  };

  try {
    const batch = await slpRequest(cam, { method: 'get', ...sections }, { fetchFn, timeoutMs, stok });
    return parseDeviceFeatures(batch);
  } catch {
    /** @type {Record<string, any>} */
    const merged = {};
    for (const [mod, spec] of Object.entries(sections)) {
      try {
        const part = await slpRequest(cam, { method: 'get', [mod]: spec }, { fetchFn, timeoutMs, stok });
        merged[mod] = part[mod];
      } catch {
        /* ignore unsupported module on fallback */
      }
    }
    return parseDeviceFeatures(merged);
  }
}

/**
 * Toggle physical lens privacy mask (`lens_mask`).
 * @param {{ host: string; username?: string; password?: string }} cam
 * @param {boolean} enabled
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number; stok?: string }} [options]
 */
export async function setPrivacyMask(cam, enabled, options = {}) {
  const stok = options.stok || (await slpLogin(cam, options));
  await slpRequest(
    cam,
    {
      method: 'set',
      lens_mask: {
        lens_mask_info: {
          enabled: enabled ? 'on' : 'off',
        },
      },
    },
    { ...options, stok },
  );
  return getDeviceFeatures(cam, { ...options, stok });
}

/**
 * Toggle human auto-tracking (`target_track`).
 * @param {{ host: string; username?: string; password?: string }} cam
 * @param {{ enabled: boolean; peopleOnly?: boolean }} params
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number; stok?: string }} [options]
 */
export async function setAutoTrack(cam, params, options = {}) {
  const stok = options.stok || (await slpLogin(cam, options));
  const enabled = Boolean(params.enabled);
  const peopleOnly = params.peopleOnly !== false;
  await slpRequest(
    cam,
    {
      method: 'set',
      target_track: {
        target_track_info: {
          enabled: enabled ? 'on' : 'off',
          people_enabled: enabled && peopleOnly ? 'on' : 'off',
        },
      },
    },
    { ...options, stok },
  );
  return getDeviceFeatures(cam, { ...options, stok });
}

/**
 * Toggle status LED (`led`).
 * @param {{ host: string; username?: string; password?: string }} cam
 * @param {boolean} enabled
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number; stok?: string }} [options]
 */
export async function setLed(cam, enabled, options = {}) {
  const stok = options.stok || (await slpLogin(cam, options));
  await slpRequest(
    cam,
    {
      method: 'set',
      led: {
        config: {
          enabled: enabled ? 'on' : 'off',
        },
      },
    },
    { ...options, stok },
  );
  return getDeviceFeatures(cam, { ...options, stok });
}

/**
 * Configure weekly scheduled reboot (`timing_reboot`).
 * @param {{ host: string; username?: string; password?: string }} cam
 * @param {{ enabled: boolean; day?: string; time?: string }} params
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number; stok?: string }} [options]
 */
export async function setTimingReboot(cam, params, options = {}) {
  const stok = options.stok || (await slpLogin(cam, options));
  const day = /^[1-7]$/.test(String(params.day ?? '7')) ? String(params.day ?? '7') : '7';
  const rawTime = String(params.time ?? '03:00:00').trim();
  const normalizedTime = /^\d{2}:\d{2}(:\d{2})?$/.test(rawTime)
    ? (rawTime.length === 5 ? `${rawTime}:00` : rawTime)
    : '03:00:00';
  const encodedTime = normalizedTime.replace(/:/g, '%3a');

  await slpRequest(
    cam,
    {
      method: 'set',
      timing_reboot: {
        reboot: {
          enabled: params.enabled ? 'on' : 'off',
          day,
          time: encodedTime,
        },
      },
    },
    { ...options, stok },
  );
  return getDeviceFeatures(cam, { ...options, stok });
}

/**
 * Apply a partial patch of camera built-in features per module and read back verified state.
 * @param {{ host: string; username?: string; password?: string }} cam
 * @param {{
 *   privacy?: boolean;
 *   autoTrack?: boolean;
 *   autoTrackPeopleOnly?: boolean;
 *   led?: boolean;
 *   timingReboot?: boolean;
 *   rebootDay?: string;
 *   rebootTime?: string;
 *   wideDynamic?: boolean;
 *   noiseReduce3d?: boolean;
 *   ldc?: boolean;
 * }} patch
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 */
export async function setDeviceFeatures(cam, patch, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const stok = await slpLogin(cam, { fetchFn, timeoutMs });
  const reqOpts = { fetchFn, timeoutMs, stok };

  /** @type {string[]} */
  const applied = [];
  /** @type {Record<string, string>} */
  const errors = {};

  const applyOne = async (key, fn) => {
    try {
      await fn();
      applied.push(key);
    } catch (err) {
      errors[key] = err instanceof Error ? err.message : String(err);
    }
  };

  if (patch.privacy !== undefined) {
    await applyOne('privacy', () =>
      slpRequest(cam, { method: 'set', lens_mask: { lens_mask_info: { enabled: patch.privacy ? 'on' : 'off' } } }, reqOpts),
    );
  }
  if (patch.autoTrack !== undefined) {
    const en = Boolean(patch.autoTrack);
    const peopleOnly = patch.autoTrackPeopleOnly !== false;
    await applyOne('autoTrack', () =>
      slpRequest(
        cam,
        {
          method: 'set',
          target_track: {
            target_track_info: {
              enabled: en ? 'on' : 'off',
              people_enabled: en && peopleOnly ? 'on' : 'off',
            },
          },
        },
        reqOpts,
      ),
    );
  }
  if (patch.led !== undefined) {
    await applyOne('led', () =>
      slpRequest(cam, { method: 'set', led: { config: { enabled: patch.led ? 'on' : 'off' } } }, reqOpts),
    );
  }
  if (patch.timingReboot !== undefined) {
    const day = /^[1-7]$/.test(String(patch.rebootDay ?? '7')) ? String(patch.rebootDay ?? '7') : '7';
    const rawTime = String(patch.rebootTime ?? '03:00:00').trim();
    const normalizedTime = /^\d{2}:\d{2}(:\d{2})?$/.test(rawTime)
      ? (rawTime.length === 5 ? `${rawTime}:00` : rawTime)
      : '03:00:00';
    await applyOne('timingReboot', () =>
      slpRequest(
        cam,
        {
          method: 'set',
          timing_reboot: {
            reboot: {
              enabled: patch.timingReboot ? 'on' : 'off',
              day,
              time: normalizedTime.replace(/:/g, '%3a'),
            },
          },
        },
        reqOpts,
      ),
    );
  }
  if (patch.wideDynamic !== undefined) {
    await applyOne('wideDynamic', () =>
      slpRequest(
        cam,
        {
          method: 'set',
          image: {
            common: {
              wide_dynamic: patch.wideDynamic ? 'on' : 'off',
            },
          },
        },
        reqOpts,
      ),
    );
  }
  if (patch.noiseReduce3d !== undefined) {
    await applyOne('noiseReduce3d', () =>
      slpRequest(
        cam,
        {
          method: 'set',
          image: {
            common: {
              noise_reduce_3d: patch.noiseReduce3d ? 'on' : 'off',
              ...(patch.noiseReduce3d ? { noise_reduce_3d_level: '50' } : {}),
            },
          },
        },
        reqOpts,
      ),
    );
  }
  if (patch.ldc !== undefined) {
    await applyOne('ldc', () =>
      slpRequest(
        cam,
        {
          method: 'set',
          image: {
            switch: {
              ldc_dynamic_mode: patch.ldc ? 'on' : 'off',
            },
          },
        },
        reqOpts,
      ),
    );
  }

  const features = await getDeviceFeatures(cam, reqOpts);
  return { applied, errors, features };
}
