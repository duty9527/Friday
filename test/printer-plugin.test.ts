import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listPluginsSync } from '../src/plugin.js';
import { classifyPluginCs80Scene } from '../src/cs80-scene.js';
import { getPluginDisplayTitle, getPluginDomainLabel, getPluginSummary } from '../src/web/shared/plugin-catalog.js';
import {
  DEFAULT_HEAL_HELPER_PATH,
  diagnosePrinter,
  handleVoiceFastpath,
  parseHpInfoStatus,
  parseIppAttributes,
  parseLpstatDevices,
  parseLpstatPrinter,
  parsePrinterBackendProcesses,
  recoverPrinter,
  runAction,
  scanUsbPrinters,
} from '../plugins/printer/index.mjs';

interface MockPrinterEnvOptions {
  usbConnected?: boolean;
  usbSpeed?: string;
  cupsActive?: boolean;
  lpEnabled?: boolean;
  lpAccepting?: boolean;
  lpAlerts?: string;
  pendingJobs?: string;
  ippState?: string;
  ippReasons?: string;
  ippQueuedCount?: number;
  firmwareVersion?: string | null;
  hpStatusCode?: number;
  hpErrorState?: number;
  hpStatusDesc?: string;
  psOutput?: string;
  helperInstalled?: boolean;
  helperReady?: boolean;
  testPageExists?: boolean;
}

function createMockPrinterEnv(initial: MockPrinterEnvOptions = {}) {
  const state = {
    usbConnected: initial.usbConnected ?? true,
    usbSpeed: initial.usbSpeed ?? '480',
    cupsActive: initial.cupsActive ?? true,
    lpEnabled: initial.lpEnabled ?? true,
    lpAccepting: initial.lpAccepting ?? true,
    lpAlerts: initial.lpAlerts ?? '',
    pendingJobs: initial.pendingJobs ?? '',
    ippState: initial.ippState ?? 'idle',
    ippReasons: initial.ippReasons ?? 'none',
    ippQueuedCount: initial.ippQueuedCount ?? 0,
    firmwareVersion: initial.firmwareVersion === undefined ? '20080222' : initial.firmwareVersion,
    hpStatusCode: initial.hpStatusCode ?? 1000,
    hpErrorState: initial.hpErrorState ?? 0,
    hpStatusDesc: initial.hpStatusDesc ?? 'Idle',
    psOutput: initial.psOutput ?? '',
    helperInstalled: initial.helperInstalled ?? true,
    helperReady: initial.helperReady ?? true,
    testPageExists: initial.testPageExists ?? true,
  };

  const calls: Array<{ cmd: string; args: string[] }> = [];

  const deps = {
    sleep: async () => {},
    nowFn: () => 1_798_115_000_000,
    readDir: (dir: string) => {
      if (dir !== '/sys/bus/usb/devices') return [];
      return state.usbConnected ? ['1-3.4', '1-3.4:1.0'] : ['1-2'];
    },
    readText: (file: string) => {
      if (!state.usbConnected) return null;
      const map: Record<string, string> = {
        '/sys/bus/usb/devices/1-3.4/idVendor': '03f0',
        '/sys/bus/usb/devices/1-3.4/idProduct': '2b17',
        '/sys/bus/usb/devices/1-3.4/speed': state.usbSpeed,
        '/sys/bus/usb/devices/1-3.4/busnum': '1',
        '/sys/bus/usb/devices/1-3.4/devnum': '20',
        '/sys/bus/usb/devices/1-3.4/product': 'HP LaserJet 1020',
        '/sys/bus/usb/devices/1-3.4/manufacturer': 'Hewlett-Packard',
        '/sys/bus/usb/devices/1-3.4/serial': 'FN1PJKS',
        '/sys/bus/usb/devices/1-3.4:1.0/bInterfaceClass': '07',
      };
      return map[file] ?? null;
    },
    pathExists: (file: string) => {
      if (file === DEFAULT_HEAL_HELPER_PATH) return state.helperInstalled;
      if (file === '/usr/share/cups/ipptool/get-printer-attributes.test') return true;
      if (file === '/usr/share/cups/data/testprint') return state.testPageExists;
      return false;
    },
    runCmd: async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === 'systemctl' && args[0] === 'is-active') {
        return { stdout: state.cupsActive ? 'active\n' : 'inactive\n', stderr: '', code: state.cupsActive ? 0 : 3 };
      }
      if (cmd === 'lpstat' && args[0] === '-v') {
        return { stdout: 'device for HP1020: hp:/usb/HP_LaserJet_1020?serial=FN1PJKS\n', stderr: '', code: 0 };
      }
      if (cmd === 'lpstat' && args[0] === '-l') {
        const head = state.lpEnabled
          ? 'printer HP1020 is idle.  enabled since Thu Dec 24 20:00:00 2026'
          : 'printer HP1020 disabled since Thu Dec 24 20:00:00 2026 -';
        return {
          stdout: `${head}\n\tAlerts: ${state.lpAlerts}\n\tConnection: direct\n`,
          stderr: '',
          code: 0,
        };
      }
      if (cmd === 'lpstat' && args[0] === '-a') {
        return {
          stdout: state.lpAccepting
            ? 'HP1020 accepting requests since Thu Dec 24 20:00:00 2026\n'
            : 'HP1020 not accepting requests since Thu Dec 24 20:00:00 2026\n',
          stderr: '',
          code: 0,
        };
      }
      if (cmd === 'lpstat' && args[0] === '-W') {
        return { stdout: state.pendingJobs, stderr: '', code: 0 };
      }
      if (cmd === 'ipptool') {
        return {
          stdout: [
            `        printer-is-accepting-jobs (boolean) = ${state.lpAccepting ? 'true' : 'false'}`,
            `        printer-state (enum) = ${state.ippState}`,
            `        printer-state-reasons (keyword) = ${state.ippReasons}`,
            `        queued-job-count (integer) = ${state.ippQueuedCount}`,
          ].join('\n'),
          stderr: '',
          code: 0,
        };
      }
      if (cmd === 'hp-info') {
        const fwPart = state.firmwareVersion ? `FWVER:${state.firmwareVersion};` : '';
        return {
          stdout: [
            '  device-uri                    hp:/usb/HP_LaserJet_1020?serial=FN1PJKS',
            '  deviceid                      MFG:Hewlett-Packard;MDL:HP LaserJet',
            `                                1020;CMD:ACL;CLS:PRINTER;DES:HP LaserJet 1020;${fwPart}`,
            `  error-state                   ${state.hpErrorState}`,
            `  status-code                   ${state.hpStatusCode}`,
            `  status-desc                   ${state.hpStatusDesc}`,
          ].join('\n'),
          stderr: '',
          code: 0,
        };
      }
      if (cmd === 'ps') {
        return { stdout: state.psOutput, stderr: '', code: 0 };
      }
      if (cmd === 'journalctl') {
        return { stdout: '', stderr: '', code: 0 };
      }
      if (cmd === 'cancel') {
        state.pendingJobs = '';
        return { stdout: '', stderr: '', code: 0 };
      }
      if (cmd === 'cupsdisable') {
        state.lpEnabled = false;
        return { stdout: '', stderr: '', code: 0 };
      }
      if (cmd === 'cupsenable') {
        state.lpEnabled = true;
        return { stdout: '', stderr: '', code: 0 };
      }
      if (cmd === 'cupsaccept') {
        state.lpAccepting = true;
        return { stdout: '', stderr: '', code: 0 };
      }
      if (cmd === 'sudo' && args[0] === '-n' && args[1] === DEFAULT_HEAL_HELPER_PATH) {
        if (!state.helperReady) {
          return { stdout: '', stderr: 'sudo: a password is required', code: 1 };
        }
        const sub = args[2];
        if (sub === 'check-helper') return { stdout: 'OK friday-printer-heal v1\n', stderr: '', code: 0 };
        if (sub === 'kill-stuck-hp') {
          state.psOutput = '';
          return { stdout: 'KILLED hp:2637 hpcups:2636\n', stderr: '', code: 0 };
        }
        if (sub === 'restart-cups') {
          state.cupsActive = true;
          state.lpAlerts = '';
          state.ippReasons = 'none';
          state.ippQueuedCount = 0;
          state.ippState = 'idle';
          return { stdout: 'RESTARTED cups.service (active)\n', stderr: '', code: 0 };
        }
        if (sub === 'load-firmware') {
          state.firmwareVersion = '20080222';
          return { stdout: 'LOADED hp:/usb/HP_LaserJet_1020?serial=FN1PJKS FWVER:20080222\n', stderr: '', code: 0 };
        }
      }
      if (cmd === 'hp-firmware') {
        state.firmwareVersion = '20080222';
        return { stdout: 'Done.\n', stderr: '', code: 0 };
      }
      if (cmd === 'lp') {
        return { stdout: 'request id is HP1020-200 (1 file(s))\n', stderr: '', code: 0 };
      }
      return { stdout: '', stderr: `unexpected cmd: ${cmd}`, code: 1 };
    },
  };

  return { state, calls, deps };
}

test('printer plugin manifest is discovered on Linux and CS80 scene rules classify actions properly', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'friday-printer-manifest-'));
  try {
    const linuxPlugins = listPluginsSync(home, { platform: 'linux' });
    const darwinPlugins = listPluginsSync(home, { platform: 'darwin' });
    const printer = linuxPlugins.find(p => p.name === 'printer');
    assert.ok(printer, 'printer plugin should be discovered on linux');
    assert.equal(printer.enabled, true);
    assert.equal(printer.voiceFastpath, true);
    assert.deepEqual(printer.actions, ['status', 'recover', 'clear_queue', 'test_page']);
    const darwinPrinter = darwinPlugins.find(p => p.name === 'printer');
    assert.equal(darwinPrinter?.enabled ?? false, false, 'linux-only printer plugin disabled on darwin');

    assert.equal(getPluginDisplayTitle(printer), '本机打印机 · HP 1020');
    assert.equal(getPluginDomainLabel(printer, false), '桌面外设');
    assert.match(getPluginSummary(printer), /FWVER/);

    assert.equal(classifyPluginCs80Scene('printer', 'status', {}), undefined);
    assert.equal(classifyPluginCs80Scene('printer', 'recover', {})?.scene, 'printing');
    assert.equal(classifyPluginCs80Scene('printer', 'test_page', { confirm: true })?.scene, 'printing');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('printer parsers accurately extract USB, CUPS, IPP, multi-line FWVER deviceid, and stuck hp processes', () => {
  const devices = parseLpstatDevices('device for HP1020: hp:/usb/HP_LaserJet_1020?serial=FN1PJKS\n');
  assert.deepEqual(devices, [{ queue: 'HP1020', uri: 'hp:/usb/HP_LaserJet_1020?serial=FN1PJKS' }]);

  const lp = parseLpstatPrinter('printer HP1020 is idle.  enabled since Thu Dec 24\n\tAlerts: media-empty-error\n');
  assert.equal(lp.state, 'idle');
  assert.equal(lp.enabled, true);
  assert.deepEqual(lp.alerts, ['media-empty-error']);

  const ipp = parseIppAttributes(
    '        printer-is-accepting-jobs (boolean) = true\n        printer-state (enum) = idle\n        printer-state-reasons (keyword) = media-empty-error\n        queued-job-count (integer) = 2\n',
  );
  assert.equal(ipp.printerState, 'idle');
  assert.deepEqual(ipp.reasons, ['media-empty-error']);
  assert.equal(ipp.queuedJobCount, 2);

  const withFw = parseHpInfoStatus([
    '  deviceid                      MFG:Hewlett-Packard;MDL:HP LaserJet',
    '                                1020;CMD:ACL;CLS:PRINTER;DES:HP LaserJet',
    '                                1020;FWVER:20080222;',
    '  error-state                   0',
    '  status-code                   1000',
    '  status-desc                   Idle',
  ].join('\n'));
  assert.equal(withFw.firmwareLoaded, true);
  assert.equal(withFw.firmwareVersion, '20080222');
  assert.equal(withFw.statusCode, 1000);

  const noFw = parseHpInfoStatus([
    '  deviceid                      MFG:Hewlett-Packard;MDL:HP LaserJet 1020;CMD:ACL;CLS:PRINTER;',
    '  error-state                   105',
    '  status-code                   1002',
    '  status-desc                   Print job is continuing',
  ].join('\n'));
  assert.equal(noFw.firmwareLoaded, false);
  assert.equal(noFw.firmwareVersion, null);
  assert.equal(noFw.statusCode, 1002);

  const procs = parsePrinterBackendProcesses([
    '2636 813 cups 1.3 180 hpcups hpcups 163 mobile ...',
    '2637 813 root 91.9 180 hp hp:/usb/HP_LaserJet_1020?serial=FN1PJKS 163 ...',
    '813 1 root 0.1 9000 cupsd /usr/bin/cupsd -l',
  ].join('\n'));
  assert.equal(procs.length, 2);
  assert.equal(procs[1]?.pid, 2637);
  assert.equal(procs[1]?.likelyStuck, true);

  const env = createMockPrinterEnv();
  const usb = scanUsbPrinters({
    ...env.deps,
    healHelperPath: DEFAULT_HEAL_HELPER_PATH,
  });
  assert.equal(usb.length, 1);
  assert.equal(usb[0]?.isHp1020, true);
  assert.equal(usb[0]?.speedMbps, 480);
});

test('printer diagnose & recover: heals noon-style stuck hp + missing FWVER + stale CUPS alerts via whitelist helper', async () => {
  const env = createMockPrinterEnv({
    firmwareVersion: null,
    lpAlerts: 'media-empty-error',
    ippReasons: 'media-empty-error',
    ippQueuedCount: 2,
    psOutput: '2637 813 root 91.9 180 hp hp:/usb/HP_LaserJet_1020?serial=FN1PJKS 163 mobile\n',
    helperInstalled: true,
    helperReady: true,
  });

  const before = await diagnosePrinter({}, env.deps);
  assert.equal(before.verdict, 'needs_recovery');
  assert.equal(before.firmware.loaded, false);
  assert.equal(before.processes.stuck.length, 1);
  assert.equal(before.cups.hasPhantomQueuedCount, true);

  const res = await recoverPrinter({}, env.deps);
  assert.equal(res.ok, true);
  assert.equal(res.recovered, true);
  assert.equal(res.after.verdict, 'healthy');
  assert.equal(res.after.firmware.loaded, true);
  assert.equal(res.after.firmware.version, '20080222');
  assert.equal(res.after.processes.stuck.length, 0);
  assert.equal(res.after.cups.alerts.length, 0);
  assert.equal(res.after.cups.queuedJobCount, 0);

  const sudoSubcommands = env.calls
    .filter(c => c.cmd === 'sudo' && c.args[1] === DEFAULT_HEAL_HELPER_PATH)
    .map(c => c.args[2]);
  assert.ok(sudoSubcommands.includes('kill-stuck-hp'));
  assert.ok(sudoSubcommands.includes('restart-cups'));
  assert.ok(sudoSubcommands.includes('load-firmware'));
});

test('printer recover reports permission limits honestly when whitelist helper is not installed', async () => {
  const env = createMockPrinterEnv({
    lpAlerts: 'media-empty-error',
    ippReasons: 'media-empty-error',
    ippQueuedCount: 2,
    psOutput: '2637 813 root 91.9 180 hp hp:/usb/HP_LaserJet_1020?serial=FN1PJKS 163 mobile\n',
    helperInstalled: false,
    helperReady: false,
  });

  const res = await recoverPrinter({}, env.deps);
  assert.equal(res.ok, false);
  assert.equal(res.permissionLimited, true);
  assert.match(res.message, /install-printer-heal\.sh/);
  assert.match(res.speech, /特权助手/);
});

test('printer status flags hardware_attention for out-of-paper or status=1002 and test_page requires confirm=true', async () => {
  const stuckHw = createMockPrinterEnv({
    hpStatusCode: 1002,
    hpErrorState: 105,
    hpStatusDesc: 'Print job is continuing',
  });
  const diag = await diagnosePrinter({}, stuckHw.deps);
  assert.equal(diag.verdict, 'hardware_attention');
  assert.ok(diag.hardwareIssues.some(i => i.includes('1002')));

  const unconfirmed = await runAction('test_page', {}, {}, stuckHw.deps);
  assert.equal(unconfirmed.ok, false);
  assert.match(unconfirmed.message ?? '', /confirm=true/);

  const healthy = createMockPrinterEnv();
  const confirmed = await runAction('test_page', { confirm: true }, {}, healthy.deps);
  assert.equal(confirmed.ok, true);
  assert.match(confirmed.message ?? '', /HP1020-200/);
});

test('printer voice fastpath handles power/check/fix intents cleanly and never intercepts print-document or member requests', async () => {
  const healthy = createMockPrinterEnv();
  const acks: string[] = [];

  const powerRes = await handleVoiceFastpath(
    { text: '开一下打印机。', channelId: 'xa', platform: 'xiaoai', speakerRole: 'owner' },
    { emitAck: t => acks.push(t) },
    healthy.deps,
  );
  assert.equal(powerRes.handled, true);
  assert.match(powerRes.speech ?? '', /USB 打印机/);

  const checkRes = await handleVoiceFastpath(
    { text: '帮我检查一下打印机是不是暂停了', channelId: 'xa', platform: 'xiaoai', speakerRole: 'owner' },
    { emitAck: t => acks.push(t) },
    healthy.deps,
  );
  assert.equal(checkRes.handled, true);
  assert.equal(checkRes.action, 'status');
  assert.ok(acks.some(a => a.includes('检查打印机')));

  const broken = createMockPrinterEnv({ lpAlerts: 'media-empty-error', ippReasons: 'media-empty-error', ippQueuedCount: 2 });
  const fixRes = await handleVoiceFastpath(
    { text: '修一下打印机吧', channelId: 'xa', platform: 'xiaoai', speakerRole: 'owner' },
    { emitAck: t => acks.push(t) },
    broken.deps,
  );
  assert.equal(fixRes.handled, true);
  assert.equal(fixRes.action, 'recover');
  assert.equal(fixRes.ok, true);

  const printDocRes = await handleVoiceFastpath(
    { text: '帮我打印一份今天的账单', channelId: 'xa', platform: 'xiaoai', speakerRole: 'owner' },
    {},
    healthy.deps,
  );
  assert.equal(printDocRes.handled, false);

  const memberRes = await handleVoiceFastpath(
    { text: '修一下打印机', channelId: 'xa', platform: 'xiaoai', speakerRole: 'member' },
    {},
    healthy.deps,
  );
  assert.equal(memberRes.handled, false);
});
