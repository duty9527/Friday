import { createHash, randomBytes } from 'node:crypto';

const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Escape XML text nodes and attributes.
 * @param {unknown} raw
 * @returns {string}
 */
export function escapeXml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Build a WS-Security UsernameToken PasswordDigest header for ONVIF SOAP calls.
 * @param {string} username
 * @param {string} password
 * @param {Date} [now]
 * @returns {string}
 */
export function buildWsseHeader(username, password, now = new Date()) {
  const nonceRaw = randomBytes(16);
  const nonceB64 = nonceRaw.toString('base64');
  const created = now.toISOString().replace(/\.\d{3}Z$/, '.000Z');
  const digest = createHash('sha1')
    .update(Buffer.concat([nonceRaw, Buffer.from(created, 'utf8'), Buffer.from(String(password ?? ''), 'utf8')]))
    .digest('base64');
  return `<wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">
    <wsse:UsernameToken>
      <wsse:Username>${escapeXml(username)}</wsse:Username>
      <wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</wsse:Password>
      <wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonceB64}</wsse:Nonce>
      <wsu:Created>${created}</wsu:Created>
    </wsse:UsernameToken>
  </wsse:Security>`;
}

/**
 * Extract the text content of the first matching XML tag (ignoring namespace prefix).
 * @param {string} xml
 * @param {string} localName
 * @returns {string}
 */
function xmlText(xml, localName) {
  const re = new RegExp(`<(?:[\\w-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${localName}>`, 'i');
  const m = re.exec(xml);
  return m ? m[1].trim() : '';
}

/**
 * Parse XML attribute value by attribute name inside a tag opening.
 * @param {string} attrs
 * @param {string} name
 * @returns {string}
 */
function xmlAttr(attrs, name) {
  const re = new RegExp(`\\b${name}=["']([^"']*)["']`, 'i');
  const m = re.exec(attrs);
  return m ? m[1] : '';
}

/**
 * Build the ONVIF service endpoint URL for a camera.
 * @param {{ host: string; onvifPort?: number }} cam
 * @returns {string}
 */
export function buildOnvifEndpoint(cam) {
  const port = Number.isInteger(cam.onvifPort) && cam.onvifPort > 0 ? cam.onvifPort : 2020;
  return `http://${cam.host}:${port}/onvif/service`;
}

/**
 * Send an authenticated ONVIF SOAP 1.2 request.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {string} bodyXml
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number; now?: Date; endpoint?: string }} [options]
 * @returns {Promise<string>}
 */
export async function callOnvif(cam, bodyXml, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const endpoint = options.endpoint || buildOnvifEndpoint(cam);
  const wsse = buildWsseHeader(cam.username || 'admin', cam.password || '', options.now);
  const soap = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  <s:Header>${wsse}</s:Header>
  <s:Body>${bodyXml}</s:Body>
</s:Envelope>`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/soap+xml; charset=utf-8' },
      body: soap,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      const reason = xmlText(text, 'Text') || `HTTP ${res.status}`;
      throw new Error(`ONVIF error (${res.status}): ${reason}`);
    }
    if (/<(?:[\w-]+:)?Fault\b/i.test(text)) {
      const reason = xmlText(text, 'Text') || xmlText(text, 'faultstring') || 'ONVIF SOAP Fault';
      throw new Error(`ONVIF fault: ${reason}`);
    }
    return text;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`ONVIF timeout after ${timeoutMs}ms (${cam.host})`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parse ONVIF GetDeviceInformationResponse XML.
 * @param {string} xml
 * @returns {{ manufacturer: string; model: string; firmwareVersion: string; serialNumber: string; hardwareId: string }}
 */
export function parseDeviceInfoXml(xml) {
  return {
    manufacturer: xmlText(xml, 'Manufacturer'),
    model: xmlText(xml, 'Model'),
    firmwareVersion: xmlText(xml, 'FirmwareVersion'),
    serialNumber: xmlText(xml, 'SerialNumber'),
    hardwareId: xmlText(xml, 'HardwareId'),
  };
}

/**
 * Parse ONVIF PTZ GetStatusResponse XML.
 * @param {string} xml
 * @returns {{ x: number | null; y: number | null; zoom: number | null; moveStatus: string; utcTime: string }}
 */
export function parsePtzStatusXml(xml) {
  const ptMatch = /<(?:[\w-]+:)?PanTilt([^>]*)\/?\s*>/i.exec(xml);
  const zoomMatch = /<(?:[\w-]+:)?Zoom([^>]*)\/?\s*>/i.exec(xml);
  const xRaw = ptMatch ? Number(xmlAttr(ptMatch[1], 'x')) : NaN;
  const yRaw = ptMatch ? Number(xmlAttr(ptMatch[1], 'y')) : NaN;
  const zRaw = zoomMatch ? Number(xmlAttr(zoomMatch[1], 'x')) : NaN;
  const moveBlock = /<(?:[\w-]+:)?MoveStatus[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?MoveStatus>/i.exec(xml);
  const moveStatus = moveBlock ? xmlText(moveBlock[1], 'PanTilt') : '';
  return {
    x: Number.isFinite(xRaw) ? xRaw : null,
    y: Number.isFinite(yRaw) ? yRaw : null,
    zoom: Number.isFinite(zRaw) ? zRaw : null,
    moveStatus: moveStatus || 'unknown',
    utcTime: xmlText(xml, 'UtcTime'),
  };
}

/**
 * Parse ONVIF PTZ GetPresetsResponse XML.
 * @param {string} xml
 * @returns {Array<{ token: string; name: string; x: number | null; y: number | null }>}
 */
export function parsePresetsXml(xml) {
  /** @type {Array<{ token: string; name: string; x: number | null; y: number | null }>} */
  const presets = [];
  const re = /<(?:[\w-]+:)?Preset\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?Preset>/gi;
  let match;
  while ((match = re.exec(xml)) !== null) {
    const token = xmlAttr(match[1], 'token');
    const inner = match[2];
    const name = xmlText(inner, 'Name') || `preset_${token}`;
    const ptMatch = /<(?:[\w-]+:)?PanTilt([^>]*)\/?\s*>/i.exec(inner);
    const xRaw = ptMatch ? Number(xmlAttr(ptMatch[1], 'x')) : NaN;
    const yRaw = ptMatch ? Number(xmlAttr(ptMatch[1], 'y')) : NaN;
    if (token) {
      presets.push({
        token,
        name,
        x: Number.isFinite(xRaw) ? xRaw : null,
        y: Number.isFinite(yRaw) ? yRaw : null,
      });
    }
  }
  return presets;
}

/**
 * Parse ONVIF GetSystemDateAndTimeResponse XML.
 * @param {string} xml
 * @returns {{ dateTimeType: string; timeZone: string; utcIso: string | null }}
 */
export function parseSystemTimeXml(xml) {
  const dateTimeType = xmlText(xml, 'DateTimeType');
  const timeZone = xmlText(xml, 'TZ');
  const utcMatch = /<(?:[\w-]+:)?UTCDateTime[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?UTCDateTime>/i.exec(xml);
  let utcIso = null;
  if (utcMatch) {
    const block = utcMatch[1];
    const y = Number(xmlText(block, 'Year'));
    const mo = Number(xmlText(block, 'Month'));
    const d = Number(xmlText(block, 'Day'));
    const h = Number(xmlText(block, 'Hour'));
    const mi = Number(xmlText(block, 'Minute'));
    const s = Number(xmlText(block, 'Second'));
    if ([y, mo, d, h, mi, s].every(Number.isFinite)) {
      utcIso = new Date(Date.UTC(y, mo - 1, d, h, mi, s)).toISOString();
    }
  }
  return { dateTimeType, timeZone, utcIso };
}

/**
 * Query device metadata via ONVIF GetDeviceInformation.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 */
export async function getDeviceInfo(cam, options = {}) {
  const xml = await callOnvif(
    cam,
    '<GetDeviceInformation xmlns="http://www.onvif.org/ver10/device/wsdl"/>',
    options,
  );
  return parseDeviceInfoXml(xml);
}

/**
 * Query camera system clock via ONVIF GetSystemDateAndTime.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 */
export async function getSystemTime(cam, options = {}) {
  const xml = await callOnvif(
    cam,
    '<GetSystemDateAndTime xmlns="http://www.onvif.org/ver10/device/wsdl"/>',
    options,
  );
  return parseSystemTimeXml(xml);
}

/**
 * Query current PTZ coordinates via ONVIF GetStatus.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {string} [profileToken]
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 */
export async function getPtzStatus(cam, profileToken = 'profile_1', options = {}) {
  const xml = await callOnvif(
    cam,
    `<GetStatus xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${escapeXml(profileToken)}</ProfileToken></GetStatus>`,
    options,
  );
  return parsePtzStatusXml(xml);
}

/**
 * List ONVIF PTZ presets.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {string} [profileToken]
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 */
export async function getPresets(cam, profileToken = 'profile_1', options = {}) {
  const xml = await callOnvif(
    cam,
    `<GetPresets xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${escapeXml(profileToken)}</ProfileToken></GetPresets>`,
    options,
  );
  return parsePresetsXml(xml);
}

/**
 * Stop ONVIF PTZ movement.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {string} [profileToken]
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 */
export async function ptzStop(cam, profileToken = 'profile_1', options = {}) {
  await callOnvif(
    cam,
    `<Stop xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${escapeXml(profileToken)}</ProfileToken><PanTilt>true</PanTilt><Zoom>true</Zoom></Stop>`,
    options,
  );
}

/**
 * Move PTZ continuously in a direction for durationMs and then issue Stop.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {{ direction: 'left' | 'right' | 'up' | 'down' | 'stop'; speed?: number; durationMs?: number; profileToken?: string }} params
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number; sleepFn?: (ms: number) => Promise<unknown> }} [options]
 */
export async function ptzContinuousMove(cam, params, options = {}) {
  const profileToken = params.profileToken || 'profile_1';
  if (params.direction === 'stop') {
    await ptzStop(cam, profileToken, options);
    return { direction: 'stop', stopped: true };
  }
  const speed = Math.max(0.1, Math.min(1.0, Number.isFinite(params.speed) ? Number(params.speed) : 0.45));
  const durationMs = Math.max(100, Math.min(2000, Math.round(Number.isFinite(params.durationMs) ? Number(params.durationMs) : 450)));
  let vx = 0;
  let vy = 0;
  if (params.direction === 'left') vx = -speed;
  else if (params.direction === 'right') vx = speed;
  else if (params.direction === 'up') vy = speed;
  else if (params.direction === 'down') vy = -speed;
  else throw new Error(`Unsupported PTZ direction: ${String(params.direction)}`);

  await callOnvif(
    cam,
    `<ContinuousMove xmlns="http://www.onvif.org/ver20/ptz/wsdl">
      <ProfileToken>${escapeXml(profileToken)}</ProfileToken>
      <Velocity>
        <PanTilt x="${vx.toFixed(2)}" y="${vy.toFixed(2)}" xmlns="http://www.onvif.org/ver10/schema"/>
      </Velocity>
    </ContinuousMove>`,
    options,
  );

  const sleepFn = options.sleepFn ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  try {
    await sleepFn(durationMs);
  } finally {
    await ptzStop(cam, profileToken, options).catch(() => {});
  }
  return { direction: params.direction, speed, durationMs };
}

/**
 * Move PTZ to a saved preset token.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {string} presetToken
 * @param {string} [profileToken]
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 */
export async function gotoPreset(cam, presetToken, profileToken = 'profile_1', options = {}) {
  await callOnvif(
    cam,
    `<GotoPreset xmlns="http://www.onvif.org/ver20/ptz/wsdl">
      <ProfileToken>${escapeXml(profileToken)}</ProfileToken>
      <PresetToken>${escapeXml(presetToken)}</PresetToken>
    </GotoPreset>`,
    options,
  );
  return { presetToken };
}

/**
 * Save current PTZ position as a preset.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {string} presetName
 * @param {string} [presetToken]
 * @param {string} [profileToken]
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 */
export async function setPreset(cam, presetName, presetToken, profileToken = 'profile_1', options = {}) {
  const tokenXml = presetToken ? `<PresetToken>${escapeXml(presetToken)}</PresetToken>` : '';
  const xml = await callOnvif(
    cam,
    `<SetPreset xmlns="http://www.onvif.org/ver20/ptz/wsdl">
      <ProfileToken>${escapeXml(profileToken)}</ProfileToken>
      <PresetName>${escapeXml(presetName)}</PresetName>
      ${tokenXml}
    </SetPreset>`,
    options,
  );
  return { presetToken: xmlText(xml, 'PresetToken') || presetToken || '', presetName };
}

/**
 * Synchronize camera clock to host UTC clock via ONVIF SetSystemDateAndTime.
 * Keeps offline / WAN-blocked cameras accurate without internet NTP.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {Date} [nowDate]
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 */
export async function syncCameraTime(cam, nowDate = new Date(), options = {}) {
  const body = `<SetSystemDateAndTime xmlns="http://www.onvif.org/ver10/device/wsdl">
    <DateTimeType>Manual</DateTimeType>
    <DaylightSavings>false</DaylightSavings>
    <TimeZone><TZ xmlns="http://www.onvif.org/ver10/schema">CST-8</TZ></TimeZone>
    <UTCDateTime>
      <Time xmlns="http://www.onvif.org/ver10/schema">
        <Hour>${nowDate.getUTCHours()}</Hour>
        <Minute>${nowDate.getUTCMinutes()}</Minute>
        <Second>${nowDate.getUTCSeconds()}</Second>
      </Time>
      <Date xmlns="http://www.onvif.org/ver10/schema">
        <Year>${nowDate.getUTCFullYear()}</Year>
        <Month>${nowDate.getUTCMonth() + 1}</Month>
        <Day>${nowDate.getUTCDate()}</Day>
      </Date>
    </UTCDateTime>
  </SetSystemDateAndTime>`;
  await callOnvif(cam, body, options);
  return { syncedAtIso: nowDate.toISOString(), timeZone: 'CST-8' };
}

/**
 * Create an ONVIF PullPoint event subscription and return the subscription URL.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {{ terminationTime?: string; fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 * @returns {Promise<string>}
 */
export async function createPullPointSubscription(cam, options = {}) {
  const term = options.terminationTime || 'PT120S';
  const xml = await callOnvif(
    cam,
    `<CreatePullPointSubscription xmlns="http://www.onvif.org/ver10/events/wsdl"><InitialTerminationTime>${escapeXml(term)}</InitialTerminationTime></CreatePullPointSubscription>`,
    options,
  );
  const addr = xmlText(xml, 'Address');
  if (!addr) throw new Error('ONVIF PullPoint did not return Address');
  return addr;
}

/**
 * Pull pending ONVIF events from a PullPoint subscription URL.
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {string} pullUrl
 * @param {{ timeoutSec?: number; limit?: number; fetchFn?: typeof fetch }} [options]
 * @returns {Promise<{ hasActivity: boolean; topics: string[]; rawCount: number }>}
 */
export async function pullMessages(cam, pullUrl, options = {}) {
  const timeoutSec = Math.max(1, Math.min(25, Math.round(Number(options.timeoutSec ?? 8))));
  const limit = Math.max(1, Math.min(50, Math.round(Number(options.limit ?? 10))));
  const xml = await callOnvif(
    cam,
    `<PullMessages xmlns="http://www.onvif.org/ver10/events/wsdl"><Timeout>PT${timeoutSec}S</Timeout><MessageLimit>${limit}</MessageLimit></PullMessages>`,
    {
      fetchFn: options.fetchFn,
      timeoutMs: (timeoutSec + 5) * 1000,
      endpoint: pullUrl,
    },
  );
  const topics = [];
  const topicRe = /<(?:[\w-]+:)?Topic\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?Topic>/gi;
  let m;
  while ((m = topicRe.exec(xml)) !== null) {
    topics.push(m[1].trim());
  }
  const hasTrue = /Value=["'](?:true|1)["']/i.test(xml) || />(?:true|1)</i.test(xml);
  const hasMotionOrPeople = topics.some(t => /Motion|People|Human|CellMotion|RuleEngine|VideoSource/i.test(t));
  return {
    hasActivity: topics.length > 0 && (hasTrue || hasMotionOrPeople),
    topics,
    rawCount: topics.length,
  };
}

/**
 * Unsubscribe an ONVIF PullPoint subscription (best effort).
 * @param {{ host: string; onvifPort?: number; username?: string; password?: string }} cam
 * @param {string} pullUrl
 * @param {{ fetchFn?: typeof fetch; timeoutMs?: number }} [options]
 */
export async function unsubscribePullPoint(cam, pullUrl, options = {}) {
  await callOnvif(cam, '<Unsubscribe xmlns="http://docs.oasis-open.org/wsn/b-2"/>', {
    fetchFn: options.fetchFn,
    timeoutMs: options.timeoutMs ?? 2500,
    endpoint: pullUrl,
  });
}
