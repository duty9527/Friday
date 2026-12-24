import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const ACTIONS = ['status', 'recover', 'clear_queue', 'test_page'];
export const DEFAULT_HEAL_HELPER_PATH = '/usr/local/sbin/friday-printer-heal';
export const HP1020_VENDOR_ID = '03f0';
export const HP1020_PRODUCT_ID = '2b17';
const DEFAULT_TEST_PAGE_PATHS = [
  '/usr/share/cups/data/testprint',
  '/usr/share/cups/data/default-testpage.pdf',
];

const QUEUE_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * @typedef {{
 *   stdout: string;
 *   stderr: string;
 *   code: number;
 *   timedOut?: boolean;
 * }} CmdResult
 */

/**
 * @typedef {{
 *   runCmd?: (cmd: string, args: string[], opts?: { timeoutMs?: number; signal?: AbortSignal; input?: string }) => Promise<CmdResult>;
 *   readDir?: (dir: string) => string[];
 *   readText?: (file: string) => string | null;
 *   pathExists?: (file: string) => boolean;
 *   sleep?: (ms: number) => Promise<void>;
 *   healHelperPath?: string;
 *   nowFn?: () => number;
 * }} PrinterDeps
 */

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ timeoutMs?: number; signal?: AbortSignal; input?: string }} [opts]
 * @returns {Promise<CmdResult>}
 */
async function defaultRunCmd(cmd, args, opts = {}) {
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 8000;
  try {
    const out = await execFileAsync(cmd, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return { stdout: out.stdout ?? '', stderr: out.stderr ?? '', code: 0 };
  } catch (err) {
    const e = /** @type {{ name?: string; code?: number | string; stdout?: unknown; stderr?: unknown; killed?: boolean }} */ (err);
    if (opts.signal?.aborted || e?.name === 'AbortError') {
      throw err;
    }
    const stdout = typeof e?.stdout === 'string'
      ? e.stdout
      : Buffer.isBuffer(e?.stdout)
        ? e.stdout.toString('utf8')
        : '';
    const stderr = typeof e?.stderr === 'string'
      ? e.stderr
      : Buffer.isBuffer(e?.stderr)
        ? e.stderr.toString('utf8')
        : (err instanceof Error ? err.message : String(err));
    const code = typeof e?.code === 'number' ? e.code : 1;
    return { stdout, stderr, code, timedOut: Boolean(e?.killed) };
  }
}

/**
 * @param {string} file
 * @returns {string | null}
 */
function defaultReadText(file) {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function defaultReadDir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * @param {PrinterDeps} [deps]
 */
function resolveDeps(deps = {}) {
  return {
    runCmd: deps.runCmd ?? defaultRunCmd,
    readDir: deps.readDir ?? defaultReadDir,
    readText: deps.readText ?? defaultReadText,
    pathExists: deps.pathExists ?? existsSync,
    sleep: deps.sleep ?? (ms => delay(ms)),
    healHelperPath: deps.healHelperPath ?? DEFAULT_HEAL_HELPER_PATH,
    nowFn: deps.nowFn ?? Date.now,
  };
}

/**
 * Discover USB printers via Linux sysfs (`/sys/bus/usb/devices`).
 * @param {ReturnType<typeof resolveDeps>} d
 */
export function scanUsbPrinters(d) {
  const root = '/sys/bus/usb/devices';
  const entries = d.readDir(root);
  const found = [];
  for (const name of entries) {
    if (!name || name.startsWith('.') || name.includes(':')) continue;
    const base = join(root, name);
    const vendor = (d.readText(join(base, 'idVendor')) ?? '').toLowerCase();
    const product = (d.readText(join(base, 'idProduct')) ?? '').toLowerCase();
    if (!vendor || !product) continue;

    let isPrinterClass = vendor === HP1020_VENDOR_ID && product === HP1020_PRODUCT_ID;
    if (!isPrinterClass) {
      const subEntries = entries.filter(e => e.startsWith(`${name}:`));
      for (const iface of subEntries) {
        const cls = (d.readText(join(root, iface, 'bInterfaceClass')) ?? '').toLowerCase();
        if (cls === '07') {
          isPrinterClass = true;
          break;
        }
      }
    }
    if (!isPrinterClass) continue;

    const speedRaw = d.readText(join(base, 'speed')) ?? '';
    const speedMbps = Number.isFinite(Number(speedRaw)) && Number(speedRaw) > 0 ? Number(speedRaw) : null;
    const busnum = d.readText(join(base, 'busnum')) ?? '';
    const devnum = d.readText(join(base, 'devnum')) ?? '';
    const productName = d.readText(join(base, 'product')) ?? `${vendor}:${product}`;
    const manufacturer = d.readText(join(base, 'manufacturer')) ?? '';
    const serial = d.readText(join(base, 'serial')) ?? '';
    found.push({
      usbPath: name,
      vendorId: vendor,
      productId: product,
      isHp1020: vendor === HP1020_VENDOR_ID && product === HP1020_PRODUCT_ID,
      manufacturer,
      product: productName,
      serial,
      busnum,
      devnum,
      speedMbps,
    });
  }
  found.sort((a, b) => Number(b.isHp1020) - Number(a.isHp1020) || a.usbPath.localeCompare(b.usbPath));
  return found;
}

/**
 * Parse `lpstat -v` output to discover configured queues and their URIs.
 * @param {string} raw
 * @returns {Array<{ queue: string; uri: string }>}
 */
export function parseLpstatDevices(raw) {
  const out = [];
  for (const line of String(raw || '').split('\n')) {
    const m = line.match(/^device for ([^:]+):[ \t]*(\S+)/i)
      ?? line.match(/^(.+?)的设备：[ \t]*(\S+)/);
    if (!m) continue;
    const queue = m[1].trim();
    const uri = m[2].trim();
    if (queue && QUEUE_NAME_RE.test(queue)) {
      out.push({ queue, uri });
    }
  }
  return out;
}

/**
 * Parse `lpstat -l -p <queue>` output.
 * @param {string} raw
 */
export function parseLpstatPrinter(raw) {
  const text = String(raw || '');
  const firstLine = text.split('\n')[0] ?? '';
  const state = /disabled|已禁用/i.test(firstLine)
    ? 'disabled'
    : /now printing|正在打印/i.test(firstLine)
      ? 'printing'
      : /is idle|空闲/i.test(firstLine)
        ? 'idle'
        : 'unknown';
  const enabled = !/disabled|已禁用/i.test(firstLine) && /enabled|已启用/i.test(firstLine);
  const alertsMatch = text.match(/^[ \t]*Alerts:[ \t]*(.*)$/mi);
  const alertsRaw = alertsMatch ? alertsMatch[1].trim() : '';
  const alerts = alertsRaw && alertsRaw.toLowerCase() !== 'none'
    ? alertsRaw.split(/[\s,]+/).map(s => s.trim()).filter(Boolean)
    : [];
  return { state, enabled, alerts };
}

/**
 * Parse `lpstat -a <queue>` accepting state.
 * @param {string} raw
 */
export function parseLpstatAccepting(raw) {
  const text = String(raw || '');
  if (/not accepting requests|不接受请求/i.test(text)) return false;
  if (/accepting requests|接受请求/i.test(text)) return true;
  return null;
}

/**
 * Parse `ipptool get-printer-attributes` output for state, reasons, queued jobs, and message.
 * @param {string} raw
 */
export function parseIppAttributes(raw) {
  const text = String(raw || '');
  const pick = (attr) => {
    const m = text.match(new RegExp(`${attr}[ \\t]*\\([^)]+\\)[ \\t]*=[ \\t]*(.*)$`, 'mi'));
    return m ? m[1].trim() : '';
  };
  const printerState = pick('printer-state') || null;
  const acceptingRaw = pick('printer-is-accepting-jobs');
  const accepting = acceptingRaw === 'true' ? true : acceptingRaw === 'false' ? false : null;
  const reasonsRaw = pick('printer-state-reasons');
  const reasons = reasonsRaw
    ? reasonsRaw.split(',').map(s => s.trim()).filter(s => s && s !== 'none')
    : [];
  const queuedRaw = pick('queued-job-count');
  const queuedJobCount = /^\d+$/.test(queuedRaw) ? Number(queuedRaw) : null;
  const stateMessage = pick('printer-state-message') || '';
  return { printerState, accepting, reasons, queuedJobCount, stateMessage };
}

/**
 * Parse IEEE-1284 device ID from `hp-info -i -p <queue> --id` output.
 * @param {string} raw
 */
export function parseIeee1284DeviceId(raw) {
  const text = String(raw || '');
  const line = text
    .split('\n')
    .map(l => l.trim())
    .find(l => /MFG:.*MDL:/i.test(l));
  if (!line) {
    return { deviceId: null, firmwareLoaded: null, firmwareVersion: null };
  }
  const fwMatch = line.match(/FWVER:([^;\s]+)/i);
  return {
    deviceId: line,
    firmwareLoaded: Boolean(fwMatch),
    firmwareVersion: fwMatch ? fwMatch[1].trim() : null,
  };
}

/**
 * Parse dynamic status AND multi-line `deviceid` (including `FWVER:`) from a single `hp-info -i -p <queue>` call.
 * @param {string} raw
 */
export function parseHpInfoStatus(raw) {
  const text = String(raw || '');
  const pick = (key) => {
    const m = text.match(new RegExp(`^[ \\t]*${key}[ \\t]+(.+?)[ \\t]*$`, 'mi'));
    return m ? m[1].trim() : null;
  };
  const statusCodeRaw = pick('status-code');
  const errorStateRaw = pick('error-state');
  const statusCode = statusCodeRaw && /^-?\d+$/.test(statusCodeRaw) ? Number(statusCodeRaw) : null;
  const errorState = errorStateRaw && /^-?\d+$/.test(errorStateRaw) ? Number(errorStateRaw) : null;
  const statusDesc = pick('status-desc');

  // Parse multi-line `deviceid` block (key column followed by 20+ space indented continuation lines)
  let deviceId = null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^[ \t]*deviceid[ \t]+(.+?)[ \t]*$/i);
    if (!m) continue;
    const chunks = [m[1].trim()];
    for (let j = i + 1; j < lines.length; j++) {
      const cont = lines[j].match(/^[ \t]{20,}(\S.*)$/);
      if (!cont) break;
      chunks.push(cont[1].trim());
    }
    deviceId = chunks.join(' ').replace(/\s+/g, ' ').trim();
    break;
  }
  if (!deviceId) {
    const rawIdLine = lines.map(l => l.trim()).find(l => /MFG:.*MDL:/i.test(l));
    if (rawIdLine) deviceId = rawIdLine;
  }
  const fwMatch = (deviceId ?? text).match(/FWVER:([^;\s]+)/i);
  const firmwareVersion = fwMatch ? fwMatch[1].trim() : null;
  return {
    deviceId,
    firmwareLoaded: deviceId !== null ? Boolean(firmwareVersion) : null,
    firmwareVersion,
    statusCode,
    errorState,
    statusDesc,
  };
}

/**
 * Parse `ps -eo pid=,ppid=,user=,pcpu=,etimes=,comm=,args=` output for CUPS/HPLIP backend processes.
 * @param {string} raw
 */
export function parsePrinterBackendProcesses(raw) {
  const procs = [];
  for (const line of String(raw || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s*(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const user = m[3];
    const cpuPct = Number(m[4]);
    const elapsedSec = Number(m[5]);
    const comm = m[6];
    const args = m[7] ?? '';
    const isHpBackend = comm === 'hp' || /\/cups\/backend\/hp\b/.test(args);
    const isHpFilter = comm === 'hpcups' || /\/cups\/filter\/hpcups\b/.test(args);
    if (!isHpBackend && !isHpFilter) continue;
    const likelyStuck = cpuPct >= 40 || (elapsedSec >= 90 && (isHpBackend || isHpFilter));
    procs.push({
      pid,
      ppid,
      user,
      cpuPct,
      elapsedSec,
      comm,
      kind: isHpBackend ? 'backend' : 'filter',
      likelyStuck,
    });
  }
  return procs;
}

/**
 * Parse `lpstat -W not-completed -o <queue>` output into job IDs.
 * @param {string} raw
 * @param {string} queue
 */
export function parsePendingJobs(raw, queue) {
  const jobs = [];
  const prefix = `${queue}-`;
  for (const line of String(raw || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const first = trimmed.split(/\s+/)[0] ?? '';
    if (first.startsWith(prefix)) {
      jobs.push(first);
    }
  }
  return jobs;
}

/**
 * Parse recent journal log summary for printer USB disconnects, firmware failures, and media errors.
 * @param {string} raw
 */
export function parseRecentPrinterLogs(raw) {
  const lines = String(raw || '').split('\n').filter(Boolean);
  let usbDisconnects = 0;
  let firmwareFailures = 0;
  let mediaEmptyErrors = 0;
  let unresponsiveKills = 0;
  for (const line of lines) {
    if (/USB disconnect/i.test(line)) usbDisconnects++;
    if (/Failed to download firmware|hp-firmware.*error/i.test(line)) firmwareFailures++;
    if (/41004|media-empty-error/i.test(line)) mediaEmptyErrors++;
    if (/Stopping unresponsive job/i.test(line)) unresponsiveKills++;
  }
  return { usbDisconnects, firmwareFailures, mediaEmptyErrors, unresponsiveKills };
}

/**
 * Run a deterministic 6-point read-only diagnosis of the local Linux printer.
 * @param {{ queue?: string; signal?: AbortSignal }} [opts]
 * @param {PrinterDeps} [deps]
 */
export async function diagnosePrinter(opts = {}, deps = {}) {
  const d = resolveDeps(deps);
  const signal = opts.signal;
  const requestedQueue = typeof opts.queue === 'string' && QUEUE_NAME_RE.test(opts.queue.trim())
    ? opts.queue.trim()
    : '';

  const usbPrinters = scanUsbPrinters(d);
  const primaryUsb = usbPrinters[0] ?? null;

  const [cupsActiveRes, lpDevicesRes, psRes, helperCheckRes] = await Promise.all([
    d.runCmd('systemctl', ['is-active', 'cups.service'], { timeoutMs: 3000, signal }),
    d.runCmd('lpstat', ['-v'], { timeoutMs: 3000, signal }),
    d.runCmd('ps', ['-eo', 'pid=,ppid=,user=,pcpu=,etimes=,comm=,args='], { timeoutMs: 3000, signal }),
    d.pathExists(d.healHelperPath)
      ? d.runCmd('sudo', ['-n', d.healHelperPath, 'check-helper'], { timeoutMs: 3000, signal })
      : Promise.resolve({ stdout: '', stderr: 'not installed', code: 127 }),
  ]);

  const cupsActive = cupsActiveRes.code === 0 && cupsActiveRes.stdout.trim() === 'active';
  const devices = parseLpstatDevices(lpDevicesRes.stdout);
  const chosenDevice = (requestedQueue ? devices.find(dev => dev.queue === requestedQueue) : null)
    ?? devices.find(dev => /HP_LaserJet_1020|HP1020/i.test(`${dev.queue} ${dev.uri}`))
    ?? devices[0]
    ?? null;
  const queue = requestedQueue || chosenDevice?.queue || 'HP1020';
  const uri = chosenDevice?.uri ?? null;
  const isHpQueue = Boolean(primaryUsb?.isHp1020 || (uri && /^hp:\/usb\//i.test(uri)));
  const isHp1020 = Boolean(primaryUsb?.isHp1020 || (uri && /HP_LaserJet_1020/i.test(uri)));

  const healHelperInstalled = d.pathExists(d.healHelperPath);
  const healHelperReady = healHelperInstalled && helperCheckRes.code === 0 && /\bOK\b/.test(helperCheckRes.stdout);

  const [lpStatusRes, lpAcceptRes, lpJobsRes, ippRes, hpInfoRes, journalRes] = await Promise.all([
    cupsActive ? d.runCmd('lpstat', ['-l', '-p', queue], { timeoutMs: 3000, signal }) : Promise.resolve({ stdout: '', stderr: '', code: 1 }),
    cupsActive ? d.runCmd('lpstat', ['-a', queue], { timeoutMs: 3000, signal }) : Promise.resolve({ stdout: '', stderr: '', code: 1 }),
    cupsActive ? d.runCmd('lpstat', ['-W', 'not-completed', '-o', queue], { timeoutMs: 3000, signal }) : Promise.resolve({ stdout: '', stderr: '', code: 1 }),
    cupsActive && d.pathExists('/usr/share/cups/ipptool/get-printer-attributes.test')
      ? d.runCmd('ipptool', ['-tv', `ipp://127.0.0.1:631/printers/${queue}`, '/usr/share/cups/ipptool/get-printer-attributes.test'], { timeoutMs: 4000, signal })
      : Promise.resolve({ stdout: '', stderr: '', code: 1 }),
    // Single hp-info call returns both multi-line deviceid (FWVER) and live hardware status without USB contention
    isHpQueue && primaryUsb
      ? d.runCmd('hp-info', ['-i', '-p', queue], { timeoutMs: 9000, signal })
      : Promise.resolve({ stdout: '', stderr: '', code: 1 }),
    d.runCmd('journalctl', ['--since', '2 hours ago', '--no-pager', '-q'], { timeoutMs: 3500, signal }),
  ]);

  const lpStatus = parseLpstatPrinter(lpStatusRes.stdout);
  const lpAccepting = parseLpstatAccepting(lpAcceptRes.stdout);
  const pendingJobs = parsePendingJobs(lpJobsRes.stdout, queue);
  const ipp = ippRes.code === 0 ? parseIppAttributes(ippRes.stdout) : null;
  const hpInfo = parseHpInfoStatus(hpInfoRes.stdout);

  const firmwareVersion = hpInfo.firmwareVersion;
  const firmwareLoaded = isHp1020
    ? (firmwareVersion ? true : hpInfo.deviceId !== null ? false : null)
    : null;

  const backendProcesses = parsePrinterBackendProcesses(psRes.stdout);
  const stuckProcesses = backendProcesses.filter(p => p.likelyStuck);
  const recentLogs = parseRecentPrinterLogs(
    journalRes.stdout
      .split('\n')
      .filter(l => /03f0|2b17|hp-firmware|hp\[|HP1020|cups|usblp|LaserJet/i.test(l))
      .join('\n'),
  );

  const alerts = [...new Set([...(lpStatus.alerts ?? []), ...(ipp?.reasons ?? [])])];
  const accepting = ipp?.accepting ?? lpAccepting;
  const queuedJobCount = ipp?.queuedJobCount ?? pendingJobs.length;
  const hasPhantomQueuedCount = pendingJobs.length === 0 && typeof queuedJobCount === 'number' && queuedJobCount > 0;
  const hasStaleAlert = alerts.length > 0;

  // Classify hardware vs software issues clearly
  /** @type {string[]} */
  const hardwareIssues = [];
  /** @type {string[]} */
  const softwareIssues = [];

  if (!primaryUsb) {
    hardwareIssues.push('USB 未检测到打印机（可能断电、未开机或 USB 线松脱）');
  }
  if (hpInfo.statusCode === 41004 || hpInfo.errorState === 103) {
    hardwareIssues.push('打印机硬件报告缺纸（PJL 41004 / media-empty-error）');
  } else if (hpInfo.statusCode === 1002 && pendingJobs.length === 0) {
    hardwareIssues.push('打印机硬件内部仍挂着半截未完成任务（status=1002，建议手动关开一次打印机电源）');
  } else if (hpInfo.statusCode !== null && hpInfo.statusCode >= 1003 && hpInfo.statusCode !== 1000) {
    hardwareIssues.push(`打印机硬件状态异常（code=${hpInfo.statusCode}${hpInfo.statusDesc ? `: ${hpInfo.statusDesc}` : ''}）`);
  }

  if (!cupsActive) {
    softwareIssues.push('CUPS 打印服务未运行');
  }
  if (chosenDevice === null && cupsActive) {
    softwareIssues.push(`CUPS 中未找到打印队列 ${queue}`);
  }
  if (cupsActive && chosenDevice !== null && !lpStatus.enabled) {
    softwareIssues.push(`打印队列 ${queue} 当前处于暂停/禁用状态`);
  }
  if (cupsActive && chosenDevice !== null && accepting === false) {
    softwareIssues.push(`打印队列 ${queue} 当前拒收新作业`);
  }
  if (isHp1020 && primaryUsb && firmwareLoaded === false) {
    softwareIssues.push('HP LaserJet 1020 尚未加载固件（缺少 FWVER 字段，发送打印任务会卡死）');
  }
  if (stuckProcesses.length > 0) {
    const desc = stuckProcesses.map(p => `${p.comm}(PID ${p.pid}, CPU ${p.cpuPct}%)`).join('、');
    softwareIssues.push(`存在卡死或高占用后端进程：${desc}`);
  }
  if (hasStaleAlert) {
    const alertText = alerts.join(', ');
    if (hpInfo.statusCode === 1000 && /media-empty-error/i.test(alertText)) {
      softwareIssues.push(`CUPS 残留旧告警（${alertText}），而打印机硬件当前为空闲`);
    } else {
      softwareIssues.push(`CUPS 报告队列告警：${alertText}`);
    }
  }
  if (hasPhantomQueuedCount) {
    softwareIssues.push(`CUPS 残留幽灵作业计数（queued-job-count=${queuedJobCount}，实际未完成作业为 0）`);
  }
  if (pendingJobs.length > 0 && lpStatus.state !== 'printing') {
    softwareIssues.push(`队列存在 ${pendingJobs.length} 个未完成积压作业（${pendingJobs.join(', ')}）`);
  }

  /** @type {'healthy' | 'needs_recovery' | 'hardware_attention'} */
  let verdict = 'healthy';
  if (hardwareIssues.length > 0) {
    verdict = 'hardware_attention';
  } else if (softwareIssues.length > 0) {
    verdict = 'needs_recovery';
  }

  return {
    checkedAt: d.nowFn(),
    queue,
    uri,
    isHp1020,
    verdict,
    usb: {
      connected: Boolean(primaryUsb),
      devices: usbPrinters,
      primary: primaryUsb,
    },
    firmware: {
      required: isHp1020,
      loaded: firmwareLoaded,
      version: firmwareVersion,
      deviceId: hpInfo.deviceId,
    },
    hardware: {
      statusCode: hpInfo.statusCode,
      errorState: hpInfo.errorState,
      statusDesc: hpInfo.statusDesc,
    },
    cups: {
      active: cupsActive,
      queueConfigured: Boolean(chosenDevice),
      state: ipp?.printerState ?? lpStatus.state,
      enabled: lpStatus.enabled,
      accepting,
      alerts,
      pendingJobs,
      queuedJobCount,
      hasPhantomQueuedCount,
      stateMessage: ipp?.stateMessage ?? '',
    },
    processes: {
      all: backendProcesses,
      stuck: stuckProcesses,
    },
    recentLogs,
    healHelper: {
      path: d.healHelperPath,
      installed: healHelperInstalled,
      ready: healHelperReady,
    },
    hardwareIssues,
    softwareIssues,
  };
}

/**
 * Format a concise human-readable diagnostic summary.
 * @param {Awaited<ReturnType<typeof diagnosePrinter>>} diag
 */
export function formatDiagnosisSummary(diag) {
  const parts = [];
  if (diag.verdict === 'healthy') {
    parts.push(`打印机 ${diag.queue} 当前状态正常。`);
  } else if (diag.verdict === 'hardware_attention') {
    parts.push(`打印机 ${diag.queue} 需要硬件排查：${diag.hardwareIssues.join('；')}。`);
  } else {
    parts.push(`打印机 ${diag.queue} 存在可修复的软件/队列异常：${diag.softwareIssues.join('；')}。`);
  }

  const usbLine = diag.usb.primary
    ? `USB 已连接（${diag.usb.primary.product}，${diag.usb.primary.usbPath}，${diag.usb.primary.speedMbps ?? '?'}M）`
    : 'USB 未检测到打印机';
  const fwLine = diag.firmware.required
    ? (diag.firmware.loaded === true
        ? `固件已加载（FWVER:${diag.firmware.version}）`
        : diag.firmware.loaded === false
          ? '固件未加载（缺 FWVER）'
          : '固件状态未知')
    : '无需外推固件';
  const hwLine = diag.hardware.statusCode !== null
    ? `硬件状态 ${diag.hardware.statusCode}${diag.hardware.statusDesc ? ` (${diag.hardware.statusDesc})` : ''}`
    : '未读到 HPLIP 硬件状态';
  const cupsLine = diag.cups.active
    ? `CUPS 正常（${diag.cups.state}/${diag.cups.enabled ? 'enabled' : 'disabled'}/${diag.cups.accepting === false ? 'rejecting' : 'accepting'}，未完成作业 ${diag.cups.pendingJobs.length}${diag.cups.alerts.length ? `，告警：${diag.cups.alerts.join(',')}` : ''}）`
    : 'CUPS 未运行';
  const procLine = diag.processes.stuck.length > 0
    ? `卡死后端 ${diag.processes.stuck.length} 个`
    : '无卡死后端进程';

  parts.push(`${usbLine}；${fwLine}；${hwLine}；${cupsLine}；${procLine}。`);
  if (diag.softwareIssues.length > 0 && diag.verdict === 'hardware_attention') {
    parts.push(`同时存在软件侧异常：${diag.softwareIssues.join('；')}。`);
  }
  return parts.join('\n');
}

/**
 * Format an ultra-concise spoken summary for XiaoAI voice fastpath (<= 2 short sentences).
 * @param {Awaited<ReturnType<typeof diagnosePrinter>>} diag
 */
export function formatDiagnosisSpeech(diag) {
  if (diag.verdict === 'healthy') {
    const fw = diag.firmware.required && diag.firmware.loaded ? '固件正常、' : '';
    return `打印机状态正常，USB 已连接，${fw}队列空闲，可以直接打印。`;
  }
  if (!diag.usb.connected) {
    return '主机 USB 没检测到打印机，可能没开电源或者 USB 线松了，先看下开关和连线。';
  }
  if (diag.hardwareIssues.length > 0) {
    const first = diag.hardwareIssues[0].replace(/（[^）]*）/g, '');
    return `${first}，软件侧无法直接恢复，需要现场处理一下。`;
  }
  const firstSoft = (diag.softwareIssues[0] ?? '队列或服务有异常').replace(/（[^）]*）/g, '');
  return `检测到打印机异常：${firstSoft}，需要我直接帮你修复吗？`;
}

/**
 * Execute deterministic one-click printer recovery and re-verify via 6-point diagnosis.
 * Never prints or replays user documents.
 * @param {{ queue?: string; clearJobs?: boolean; forceRestartCups?: boolean; signal?: AbortSignal }} [opts]
 * @param {PrinterDeps} [deps]
 */
export async function recoverPrinter(opts = {}, deps = {}) {
  const d = resolveDeps(deps);
  const signal = opts.signal;
  const before = await diagnosePrinter({ queue: opts.queue, signal }, deps);
  const queue = before.queue;

  if (!before.usb.connected) {
    return {
      ok: false,
      recovered: false,
      before,
      after: before,
      steps: [],
      permissionLimited: false,
      message: `USB 未检测到打印机（${queue}），无法远程恢复；请先确认打印机已通电开机且 USB 线插紧。`,
      speech: 'USB 没检测到打印机，远程修不了，先确认一下电源开关和 USB 线。',
    };
  }

  /** @type {Array<{ step: string; ok: boolean; detail: string }>} */
  const steps = [];
  let permissionLimited = false;

  // 1. Cancel pending jobs if present (never replay user documents)
  if (opts.clearJobs !== false && (before.cups.pendingJobs.length > 0 || before.cups.hasPhantomQueuedCount)) {
    const cancelRes = await d.runCmd('cancel', ['-a', queue], { timeoutMs: 5000, signal });
    steps.push({
      step: 'cancel_pending_jobs',
      ok: cancelRes.code === 0,
      detail: cancelRes.code === 0
        ? `已清理队列 ${queue} 未完成作业`
        : `cancel -a 失败: ${(cancelRes.stderr || cancelRes.stdout).trim() || `exit ${cancelRes.code}`}`,
    });
  }

  // 2. Kill stuck hp/hpcups backend processes if any
  if (before.processes.stuck.length > 0) {
    if (before.healHelper.ready) {
      const killRes = await d.runCmd('sudo', ['-n', d.healHelperPath, 'kill-stuck-hp'], { timeoutMs: 8000, signal });
      steps.push({
        step: 'kill_stuck_hp',
        ok: killRes.code === 0,
        detail: (killRes.stdout || killRes.stderr).trim() || `exit ${killRes.code}`,
      });
    } else {
      permissionLimited = true;
      steps.push({
        step: 'kill_stuck_hp',
        ok: false,
        detail: `检测到卡死后端进程，但未安装免密特权助手 ${d.healHelperPath}，无法终止 root 进程`,
      });
    }
  }

  // 3. Restart CUPS when inactive, stale alerts/phantom counts exist, stuck procs existed, or explicitly requested
  const needsCupsRestart = Boolean(
    opts.forceRestartCups
    || !before.cups.active
    || before.processes.stuck.length > 0
    || before.cups.alerts.length > 0
    || before.cups.hasPhantomQueuedCount,
  );
  if (needsCupsRestart) {
    if (before.healHelper.ready) {
      const restartRes = await d.runCmd('sudo', ['-n', d.healHelperPath, 'restart-cups'], { timeoutMs: 12000, signal });
      steps.push({
        step: 'restart_cups',
        ok: restartRes.code === 0,
        detail: restartRes.code === 0
          ? '已通过白名单助手重启 cups.service 并清理残留状态'
          : `重启 CUPS 失败: ${(restartRes.stderr || restartRes.stdout).trim()}`,
      });
    } else {
      permissionLimited = true;
      // Fallback: lp/sys group queue toggle (honestly marked as partial)
      await d.runCmd('cupsdisable', [queue], { timeoutMs: 4000, signal });
      await d.runCmd('cupsenable', [queue], { timeoutMs: 4000, signal });
      await d.runCmd('cupsaccept', [queue], { timeoutMs: 4000, signal });
      steps.push({
        step: 'restart_cups',
        ok: false,
        detail: `未安装免密特权助手 ${d.healHelperPath}，无法重启 cups.service，仅执行了队列禁用/启用重置`,
      });
    }
  }

  // 4. Ensure queue is enabled and accepting jobs
  if (!before.cups.enabled || before.cups.accepting === false) {
    const enRes = await d.runCmd('cupsenable', [queue], { timeoutMs: 4000, signal });
    const acRes = await d.runCmd('cupsaccept', [queue], { timeoutMs: 4000, signal });
    steps.push({
      step: 'enable_queue',
      ok: enRes.code === 0 && acRes.code === 0,
      detail: enRes.code === 0 && acRes.code === 0
        ? `已恢复队列 ${queue} 为 enabled + accepting`
        : `队列恢复失败: ${(enRes.stderr || acRes.stderr).trim()}`,
    });
  }

  // 5. Load HP 1020 firmware if missing (or after killing stuck process that blocked boot firmware load)
  if (before.isHp1020 && (before.firmware.loaded === false || before.firmware.loaded === null)) {
    if (before.healHelper.ready) {
      const fwRes = await d.runCmd('sudo', ['-n', d.healHelperPath, 'load-firmware'], { timeoutMs: 15000, signal });
      steps.push({
        step: 'load_firmware',
        ok: fwRes.code === 0,
        detail: (fwRes.stdout || fwRes.stderr).trim() || `exit ${fwRes.code}`,
      });
    } else if (before.uri) {
      const fwRes = await d.runCmd('hp-firmware', ['-n', '-d', before.uri], { timeoutMs: 12000, signal });
      steps.push({
        step: 'load_firmware',
        ok: fwRes.code === 0,
        detail: fwRes.code === 0
          ? '已尝试以 lp 组权限推送 HP 1020 固件'
          : `固件推送失败: ${(fwRes.stderr || fwRes.stdout).trim() || `exit ${fwRes.code}`}`,
      });
    }
  }

  if (steps.length > 0) {
    await d.sleep(1000);
  }

  // 6. Mandatory post-recovery re-verification (never trust command exit codes blindly)
  const after = await diagnosePrinter({ queue, signal }, deps);
  const recovered = after.verdict === 'healthy';

  let message = '';
  let speech = '';
  if (recovered) {
    const stepSummary = steps.length > 0
      ? `已执行：${steps.map(s => `${s.step}(${s.ok ? '成功' : '跳过/部分'})`).join(' → ')}。`
      : '复检前各项指标已全部正常，无需额外修复。';
    message = `打印机 ${queue} 自愈完成并复验通过。\n${stepSummary}\n${formatDiagnosisSummary(after)}\n说明：本次未打印任何用户文档，实际出纸可现场测试或授权发送测试页确认。`;
    speech = steps.length > 0
      ? '打印机已经修复并复检通过，固件和队列都恢复空闲了，现在可以试着打印。'
      : '打印机当前状态正常，固件在线且队列空闲，可以直接打印。';
  } else {
    const remaining = [...after.hardwareIssues, ...after.softwareIssues];
    const hint = permissionLimited
      ? `\n提示：尚未在主机安装特权自愈助手（${d.healHelperPath}），运行仓库内 sudo bash scripts/install-printer-heal.sh 后即可支持自动终止卡死后端与重启 CUPS。`
      : '';
    message = `打印机 ${queue} 修复后复验仍有未消除的问题：${remaining.join('；')}。\n已尝试步骤：${steps.map(s => `${s.step}=${s.ok ? 'ok' : 'fail'}(${s.detail})`).join('；') || '无'}。\n${formatDiagnosisSummary(after)}${hint}`;
    if (after.hardwareIssues.length > 0) {
      const firstHw = after.hardwareIssues[0].replace(/（[^）]*）/g, '');
      speech = `软件队列已处理，但${firstHw}，需要你现场处理一下。`;
    } else if (permissionLimited) {
      speech = '已重置打印队列，但缺少特权助手，卡死进程或旧告警还没完全清掉，需要安装一下自愈脚本。';
    } else {
      const firstRem = (remaining[0] ?? '仍有异常').replace(/（[^）]*）/g, '');
      speech = `已尝试修复打印机，但复检仍有异常：${firstRem}。`;
    }
  }

  return {
    ok: recovered,
    recovered,
    before,
    after,
    steps,
    permissionLimited,
    message,
    speech,
  };
}

/**
 * Execute a printer plugin action.
 * @param {string} [action]
 * @param {Record<string, unknown>} [args]
 * @param {import('../_shared/types.d.ts').PluginExecutionContext} [context]
 * @param {PrinterDeps} [deps]
 * @returns {Promise<import('../_shared/types.d.ts').PluginRunResult>}
 */
export async function runAction(action = 'status', args = {}, context = {}, deps = {}) {
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const name = String(action || 'status').trim().toLowerCase();
  if (!ACTIONS.includes(name)) {
    return {
      ok: false,
      notify: true,
      title: '打印机操作失败',
      message: `不支持的 printer 动作 "${action}"，可用动作：${ACTIONS.join('、')}。`,
    };
  }

  const queueArg = typeof safeArgs.queue === 'string' && safeArgs.queue.trim() ? safeArgs.queue.trim() : undefined;
  if (queueArg && !QUEUE_NAME_RE.test(queueArg)) {
    return {
      ok: false,
      notify: true,
      title: '打印机参数无效',
      message: `无效的打印队列名 "${queueArg}"。`,
    };
  }

  const d = resolveDeps(deps);
  const signal = context?.signal;

  if (name === 'status') {
    const diag = await diagnosePrinter({ queue: queueArg, signal }, deps);
    return {
      ok: diag.verdict === 'healthy',
      notify: true,
      title: `打印机诊断（${diag.queue}）`,
      message: formatDiagnosisSummary(diag),
      data: { ...diag, readonly: true },
    };
  }

  if (name === 'recover') {
    const res = await recoverPrinter({
      queue: queueArg,
      clearJobs: safeArgs.clearJobs !== false,
      forceRestartCups: safeArgs.forceRestartCups === true,
      signal,
    }, deps);
    return {
      ok: res.ok,
      notify: true,
      title: res.ok ? `打印机自愈完成（${res.after.queue}）` : `打印机仍需人工处理（${res.after.queue}）`,
      message: res.message,
      data: res,
    };
  }

  if (name === 'clear_queue') {
    const before = await diagnosePrinter({ queue: queueArg, signal }, deps);
    const queue = before.queue;
    const cancelRes = await d.runCmd('cancel', ['-a', queue], { timeoutMs: 5000, signal });
    const enRes = await d.runCmd('cupsenable', [queue], { timeoutMs: 4000, signal });
    const acRes = await d.runCmd('cupsaccept', [queue], { timeoutMs: 4000, signal });
    const after = await diagnosePrinter({ queue, signal }, deps);
    const ok = cancelRes.code === 0 && enRes.code === 0 && acRes.code === 0 && after.cups.pendingJobs.length === 0;
    const extraWarn = after.processes.stuck.length > 0
      ? ' 注意：检测到卡死后端进程仍未退出，建议改用 recover 彻底恢复。'
      : '';
    return {
      ok,
      notify: true,
      title: `清理打印队列（${queue}）`,
      message: ok
        ? `已清空 ${queue} 未完成作业并确保队列处于启用/接收状态。${extraWarn}`
        : `清理队列 ${queue} 未完全成功：${[cancelRes.stderr, enRes.stderr, acRes.stderr].filter(Boolean).join('；')}${extraWarn}`,
      data: { queue, before, after },
    };
  }

  // test_page — requires explicit confirmation
  if (safeArgs.confirm !== true) {
    return {
      ok: false,
      notify: true,
      title: '需要授权才能打印测试页',
      message: '为避免擅自耗纸，打印测试页需要显式传入 confirm=true（经老板明确授权后再执行）。',
      data: { requiresConfirm: true },
    };
  }

  const diag = await diagnosePrinter({ queue: queueArg, signal }, deps);
  if (diag.verdict !== 'healthy') {
    return {
      ok: false,
      notify: true,
      title: `暂不打印测试页（${diag.queue}）`,
      message: `打印前自检未通过，已阻止下发测试页：\n${formatDiagnosisSummary(diag)}`,
      data: { blockedByDiagnosis: true, diagnosis: diag },
    };
  }

  const testFile = DEFAULT_TEST_PAGE_PATHS.find(p => d.pathExists(p));
  if (!testFile) {
    return {
      ok: false,
      notify: true,
      title: '未找到系统测试页文件',
      message: `未在系统目录找到 CUPS 标准测试页（${DEFAULT_TEST_PAGE_PATHS.join(', ')}）。`,
    };
  }

  const lpRes = await d.runCmd('lp', ['-d', diag.queue, '-t', 'Friday-Test-Page', testFile], { timeoutMs: 8000, signal });
  if (lpRes.code !== 0) {
    return {
      ok: false,
      notify: true,
      title: `测试页提交失败（${diag.queue}）`,
      message: `提交测试页失败：${(lpRes.stderr || lpRes.stdout).trim() || `exit ${lpRes.code}`}`,
      data: { queue: diag.queue, stdout: lpRes.stdout, stderr: lpRes.stderr },
    };
  }
  return {
    ok: true,
    notify: true,
    title: `已提交打印机测试页（${diag.queue}）`,
    message: `已向 ${diag.queue} 提交标准测试页（${lpRes.stdout.trim() || 'ok'}），请现场确认实际出纸情况。`,
    data: { queue: diag.queue, output: lpRes.stdout.trim(), testFile },
  };
}

const PRINTER_MENTION_RE = /(?:打印机|hp\s*1020|激光打印机|打印队列)/i;
const PRINTER_POWER_RE = /(?:^|[，,。？！?\s])(?:帮我|请)?(?:开一下|打开|开启|关一下|关闭|重启一下?|开关)(?:一下)?(?:那个)?打印机/i;
const PRINTER_FIX_RE = /(?:修一下|修复|处理一下|清理一下?|清空|重置|恢复|重启|救一下|治一下).{0,8}(?:打印机|打印队列|队列)|(?:打印机|打印队列).{0,8}(?:修一下|修复|处理一下|清理|清空|重置|恢复|重启|卡死|卡住)/i;
const PRINTER_CHECK_RE = /(?:检查|查一下|看看|看一下|诊断|状态|怎么了|为什么|打不了|不能打|没反应|暂停|正常吗|在线吗|缺纸|固件)/i;
const PRINT_DOCUMENT_RE = /(?:帮我|请)?打印(?:一份|一下|这张|这个|那份|文件|文档|照片|图片|pdf|账单|作业|试卷|表格|合同|发票)/i;

/**
 * Voice fastpath for owner printer queries & one-click recovery.
 * Never intercepts requests to actually print user documents.
 * @param {import('../_shared/types.d.ts').VoiceFastpathRequest} request
 * @param {import('../_shared/types.d.ts').PluginExecutionContext} [context]
 * @param {PrinterDeps} [deps]
 * @returns {Promise<import('../_shared/types.d.ts').VoiceFastpathResult>}
 */
export async function handleVoiceFastpath(request, context = {}, deps = {}) {
  const text = String(request?.text ?? '').trim();
  if (!text) return { handled: false };
  if (request?.speakerRole === 'member') return { handled: false };
  if (!PRINTER_MENTION_RE.test(text)) return { handled: false };
  if (PRINT_DOCUMENT_RE.test(text)) return { handled: false };

  const signal = context?.signal;

  // 1. "开一下打印机" — explain USB printer has no smart plug and report live status
  if (PRINTER_POWER_RE.test(text) && !PRINTER_FIX_RE.test(text)) {
    const diag = await diagnosePrinter({ signal }, deps);
    const speech = diag.usb.connected
      ? (diag.verdict === 'healthy'
          ? 'HP 1020 是 USB 打印机，没有智能电源开关；目前已经在线、固件正常、队列空闲，可以直接打。'
          : `HP 1020 是 USB 打印机，没有智能开关；目前 USB 已连上，但${(diag.hardwareIssues[0] ?? diag.softwareIssues[0] ?? '状态异常').replace(/（[^）]*）/g, '')}。`)
      : 'HP 1020 是 USB 打印机，不在米家里，当前主机也没检测到它，需要手动按一下机身电源键。';
    return {
      handled: true,
      plugin: 'printer',
      action: 'status',
      ok: diag.verdict === 'healthy',
      speech,
      followUp: diag.verdict === 'needs_recovery',
      data: { ...diag, readonly: true },
    };
  }

  // 2. Explicit fix / queue reset / recovery request
  if (PRINTER_FIX_RE.test(text)) {
    context?.emitAck?.('好的，开始检查并修复打印机。');
    const res = await recoverPrinter({ signal }, deps);
    return {
      handled: true,
      plugin: 'printer',
      action: 'recover',
      ok: res.ok,
      speech: res.speech,
      followUp: false,
      data: res,
    };
  }

  // 3. Diagnostic / status check
  if (PRINTER_CHECK_RE.test(text)) {
    context?.emitAck?.('好的，马上检查打印机。');
    const diag = await diagnosePrinter({ signal }, deps);
    return {
      handled: true,
      plugin: 'printer',
      action: 'status',
      ok: diag.verdict === 'healthy',
      speech: formatDiagnosisSpeech(diag),
      followUp: diag.verdict === 'needs_recovery',
      data: { ...diag, readonly: true },
    };
  }

  return { handled: false };
}

// CLI standalone entrypoint support
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const action = process.argv[2] ?? 'status';
  const rawArgs = process.argv[3] ? JSON.parse(process.argv[3]) : {};
  runAction(action, rawArgs).then(res => {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exitCode = res.ok ? 0 : 1;
  }).catch(err => {
    process.stdout.write(`${JSON.stringify({ ok: false, notify: true, message: err instanceof Error ? err.message : String(err) })}\n`);
    process.exitCode = 1;
  });
}
