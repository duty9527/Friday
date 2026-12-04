import { spawn, type ChildProcess } from 'node:child_process';
import {
  buildXiaoaiSshArgs,
  defaultSshRunner,
  escapeShellSingleQuote,
  resolveXiaoaiSshControlPath,
  type XiaoaiSshRunner,
  type XiaoaiSshTarget,
} from './ssh.js';
import { bumpXiaoaiSpeechEpoch, markXiaoaiSpeakingGuard } from './tts-player.js';

export const LIVE_PLAYER_SAMPLE_RATE = 24_000;
const LIVE_PLAYER_BYTES_PER_MS = (LIVE_PLAYER_SAMPLE_RATE * 2) / 1000;
const ACOUSTIC_TAIL_GUARD_MS = 180;
const PREBUFFER_BYTES = Math.round(LIVE_PLAYER_BYTES_PER_MS * 140);
const PREBUFFER_MAX_WAIT_MS = 180;

let nextPlayerTagSeq = 0;

export interface XiaoaiLivePcmPlayerLike {
  writePcm: (pcm24kMono: Buffer) => void;
  finishTurn: () => Promise<void>;
  interrupt: () => void;
  isPlaying: () => boolean;
  close: () => void;
}

export interface XiaoaiLivePcmPlayerOptions {
  channelId: string;
  target: XiaoaiSshTarget;
  homeDir?: string;
  sshRunner?: XiaoaiSshRunner;
  spawnImpl?: typeof spawn;
  onPlayingChange?: (playing: boolean) => void;
  onLogError?: (message: string) => void;
}

interface ActiveTurnProcess {
  epoch: number;
  tag: string;
  child: ChildProcess;
  bytesWritten: number;
  startedAt: number;
  stdinEnded: boolean;
  exited: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  prebuffer: Buffer[];
  prebufferBytes: number;
  flushed: boolean;
  prebufferTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Streams 24kHz mono `S16_LE` PCM chunks directly into XiaoAI LX06 `aplay -D notify`
 * over multiplexed SSH with instant barge-in cancellation.
 */
export class XiaoaiLivePcmPlayer implements XiaoaiLivePcmPlayerLike {
  private readonly channelId: string;
  private readonly target: XiaoaiSshTarget;
  private readonly homeDir?: string;
  private readonly sshRunner: XiaoaiSshRunner;
  private readonly spawnImpl: typeof spawn;
  private readonly onPlayingChange?: (playing: boolean) => void;
  private readonly onLogError?: (message: string) => void;
  private readonly pidFile: string;
  private readonly safePidFileLiteral: string;

  private turnEpoch = 0;
  private activeTurn?: ActiveTurnProcess;
  private playing = false;
  private closed = false;
  private tailTimer?: ReturnType<typeof setTimeout>;

  constructor(options: XiaoaiLivePcmPlayerOptions) {
    this.channelId = options.channelId;
    this.target = options.target;
    this.homeDir = options.homeDir;
    this.sshRunner = options.sshRunner ?? defaultSshRunner;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.onPlayingChange = options.onPlayingChange;
    this.onLogError = options.onLogError;

    const safeKey = `${options.target.id}_${options.channelId}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    this.pidFile = `/tmp/friday_live_aplay_${safeKey}.pid`;
    this.safePidFileLiteral = `'${escapeShellSingleQuote(this.pidFile)}'`;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  private setPlaying(next: boolean): void {
    if (this.playing === next) return;
    this.playing = next;
    try {
      this.onPlayingChange?.(next);
    } catch {
      // Never let observer callbacks break playback state
    }
  }

  private clearTailTimer(): void {
    if (this.tailTimer) {
      clearTimeout(this.tailTimer);
      this.tailTimer = undefined;
    }
  }

  private resolveControlPathSafe(): string | undefined {
    try {
      return resolveXiaoaiSshControlPath(this.homeDir);
    } catch {
      return undefined;
    }
  }

  private buildStartCommand(tag: string): string {
    const qTag = `'${escapeShellSingleQuote(tag)}'`;
    return [
      `PIDFILE=${this.safePidFileLiteral};`,
      'if [ -f "$PIDFILE" ] && [ ! -L "$PIDFILE" ]; then',
      'set -- $(cat "$PIDFILE" 2>/dev/null || true);',
      'case "$1" in \'\'|*[!0-9]*) ;; *) [ "$1" != "$$" ] && kill "$1" 2>/dev/null || true ;; esac;',
      'fi;',
      'rm -f /tmp/friday_led_tok;',
      'touch /tmp/friday_speaking;',
      '(/bin/shut_led 1 >/dev/null 2>&1 || true);',
      '(/bin/show_led 2 >/dev/null 2>&1 || true);',
      '(ubus -t 1 call mediaplayer player_play_operation \'{"action":"pause","media":"common"}\' >/dev/null 2>&1; ubus -t 1 call mediaplayer player_play_operation \'{"action":"pause"}\' >/dev/null 2>&1 || mphelper pause >/dev/null 2>&1 || true);',
      `if [ ! -L "$PIDFILE" ]; then printf '%s %s\\n' "$$" ${qTag} > "$PIDFILE"; fi;`,
      'exec /usr/bin/aplay -D notify -t raw -f S16_LE -r 24000 -c 1 -B 320000 -F 40000 -q',
    ].join(' ');
  }

  private buildKillCommand(tag: string): string {
    const qTag = `'${escapeShellSingleQuote(tag)}'`;
    return [
      `PIDFILE=${this.safePidFileLiteral};`,
      'rm -f /tmp/friday_speaking 2>/dev/null || true;',
      'if [ -f "$PIDFILE" ] && [ ! -L "$PIDFILE" ]; then',
      'set -- $(cat "$PIDFILE" 2>/dev/null || true);',
      `if [ "$2" = ${qTag} ]; then`,
      'rm -f "$PIDFILE" 2>/dev/null || true;',
      'case "$1" in \'\'|*[!0-9]*) ;; *) kill -9 "$1" 2>/dev/null || kill "$1" 2>/dev/null || true ;; esac;',
      'fi;',
      'fi',
    ].join(' ');
  }

  private spawnTurnProcess(): ActiveTurnProcess | undefined {
    if (this.closed) return undefined;
    this.clearTailTimer();
    const epoch = ++this.turnEpoch;
    const tag = `${process.pid}_${Date.now()}_${++nextPlayerTagSeq}`;
    const cmd = this.buildStartCommand(tag);
    const controlPath = this.resolveControlPathSafe();
    const args = ['-T', ...buildXiaoaiSshArgs(this.target, cmd, controlPath)];

    let child: ChildProcess;
    try {
      child = this.spawnImpl('ssh', args, { stdio: ['pipe', 'ignore', 'pipe'] });
    } catch (err) {
      this.onLogError?.(`Live player spawn failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const turn: ActiveTurnProcess = {
      epoch,
      tag,
      child,
      bytesWritten: 0,
      startedAt: Date.now(),
      stdinEnded: false,
      exited: false,
      exitPromise,
      resolveExit,
      prebuffer: [],
      prebufferBytes: 0,
      flushed: false,
    };

    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrTail = `${stderrTail}${text}`.slice(-240);
    });
    child.stdin?.on('error', () => {
      // Expected on immediate barge-in SIGKILL / broken pipe
    });

    const markExited = (code: number | null) => {
      if (turn.exited) return;
      turn.exited = true;
      this.clearPrebufferTimer(turn);
      turn.prebuffer = [];
      turn.prebufferBytes = 0;
      turn.resolveExit();
      if (this.activeTurn === turn && code && code !== 0 && !turn.stdinEnded && this.turnEpoch === epoch) {
        this.onLogError?.(`Live player exited early (code=${code})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`);
      }
    };
    child.once('close', markExited);
    child.once('error', (err) => {
      if (this.turnEpoch === epoch) {
        this.onLogError?.(`Live player error: ${err instanceof Error ? err.message : String(err)}`);
      }
      markExited(1);
    });

    this.activeTurn = turn;
    this.setPlaying(true);
    return turn;
  }

  private clearPrebufferTimer(turn: ActiveTurnProcess): void {
    if (turn.prebufferTimer) {
      clearTimeout(turn.prebufferTimer);
      turn.prebufferTimer = undefined;
    }
  }

  private writeStdinChunk(turn: ActiveTurnProcess, chunk: Buffer): void {
    try {
      if (turn.child.stdin && !turn.child.stdin.destroyed && !turn.child.stdin.writableEnded) {
        turn.child.stdin.write(chunk);
      }
    } catch {
      // Ignore write failure on concurrent interrupt
    }
  }

  private flushPrebuffer(turn: ActiveTurnProcess): void {
    this.clearPrebufferTimer(turn);
    if (turn.flushed || turn.exited || this.closed || this.turnEpoch !== turn.epoch) {
      turn.prebuffer = [];
      turn.prebufferBytes = 0;
      return;
    }
    turn.flushed = true;
    const chunks = turn.prebuffer;
    turn.prebuffer = [];
    turn.prebufferBytes = 0;
    if (chunks.length === 0) return;
    const merged = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
    this.writeStdinChunk(turn, merged);
  }

  writePcm(pcm24kMono: Buffer): void {
    if (this.closed || !pcm24kMono || pcm24kMono.length === 0) return;
    const turn = this.activeTurn && !this.activeTurn.exited && !this.activeTurn.stdinEnded
      ? this.activeTurn
      : this.spawnTurnProcess();
    if (!turn) return;

    turn.bytesWritten += pcm24kMono.length;
    const chunkMs = Math.max(0, Math.round(pcm24kMono.length / LIVE_PLAYER_BYTES_PER_MS));
    markXiaoaiSpeakingGuard(this.channelId, this.target.id, Math.max(3_000, chunkMs + 1_200));

    if (!turn.flushed) {
      turn.prebuffer.push(pcm24kMono);
      turn.prebufferBytes += pcm24kMono.length;
      if (turn.prebufferBytes >= PREBUFFER_BYTES) {
        this.flushPrebuffer(turn);
      } else if (!turn.prebufferTimer) {
        turn.prebufferTimer = setTimeout(() => {
          turn.prebufferTimer = undefined;
          this.flushPrebuffer(turn);
        }, PREBUFFER_MAX_WAIT_MS);
        turn.prebufferTimer.unref?.();
      }
      return;
    }

    this.writeStdinChunk(turn, pcm24kMono);
  }

  async finishTurn(): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) {
      this.setPlaying(false);
      return;
    }
    const epoch = turn.epoch;
    this.flushPrebuffer(turn);
    if (!turn.stdinEnded) {
      turn.stdinEnded = true;
      try {
        if (turn.child.stdin && !turn.child.stdin.destroyed && !turn.child.stdin.writableEnded) {
          turn.child.stdin.end();
        }
      } catch {
        // Ignore
      }
    }

    const totalAudioMs = Math.round(turn.bytesWritten / LIVE_PLAYER_BYTES_PER_MS);
    const elapsedMs = Math.max(0, Date.now() - turn.startedAt);
    const remainingAudioMs = Math.max(0, totalAudioMs - elapsedMs);
    const maxWaitMs = Math.min(45_000, Math.max(2_500, remainingAudioMs + 2_000));

    if (!turn.exited) {
      await Promise.race([
        turn.exitPromise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, maxWaitMs);
          timer.unref?.();
        }),
      ]);
    }

    if (this.closed || this.turnEpoch !== epoch) {
      return;
    }

    if (!turn.exited) {
      try {
        turn.child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }

    if (this.activeTurn === turn) {
      this.activeTurn = undefined;
    }

    markXiaoaiSpeakingGuard(this.channelId, this.target.id, ACOUSTIC_TAIL_GUARD_MS + 120, true);
    await new Promise<void>((resolve) => {
      this.clearTailTimer();
      this.tailTimer = setTimeout(() => {
        this.tailTimer = undefined;
        resolve();
      }, ACOUSTIC_TAIL_GUARD_MS);
      this.tailTimer.unref?.();
    });

    if (!this.closed && this.turnEpoch === epoch) {
      this.setPlaying(false);
    }
  }

  interrupt(): void {
    this.turnEpoch++;
    this.clearTailTimer();
    const turn = this.activeTurn;
    this.activeTurn = undefined;
    this.setPlaying(false);
    bumpXiaoaiSpeechEpoch(this.channelId, this.target.id);

    if (!turn) return;
    this.clearPrebufferTimer(turn);
    turn.prebuffer = [];
    turn.prebufferBytes = 0;
    try {
      turn.child.stdin?.destroy();
    } catch {
      // Ignore
    }
    if (!turn.exited) {
      try {
        turn.child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }
    turn.resolveExit();

    void this.sshRunner(this.target, this.buildKillCommand(turn.tag), { timeoutMs: 2_500 }).catch(() => {});
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.interrupt();
  }
}
