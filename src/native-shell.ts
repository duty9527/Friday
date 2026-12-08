import { spawn } from 'node:child_process';
import type { BashOperations } from '@earendil-works/pi-coding-agent';

export class NativeCommandInterrupted extends Error {}
export class NativeCommandTimeoutError extends Error {}
export class NativeCommandSignalError extends Error {}

export const DEFAULT_NATIVE_COMMAND_TIMEOUT_SEC = 180;
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface NativeShellOptions {
  defaultTimeoutSec?: number;
  drainTimeoutMs?: number;
}

export function nativeShellOperations(options?: NativeShellOptions): BashOperations {
  const defaultTimeoutSec = options?.defaultTimeoutSec ?? DEFAULT_NATIVE_COMMAND_TIMEOUT_SEC;
  const drainTimeoutMs = options?.drainTimeoutMs ?? 1500;
  return { exec: async (command, cwd, { onData, signal, timeout, env }) => {
    signal?.throwIfAborted();
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0 || timeout * 1000 > MAX_TIMEOUT_MS)) {
      throw new Error('Invalid command timeout');
    }
    const effectiveTimeout = timeout === undefined ? defaultTimeoutSec : timeout;
    return new Promise((resolve, reject) => {
      const child = spawn('/bin/bash', ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let interrupted = false;
      let timedOut = false;
      let finished = false;
      let exitedCode: number | null = null;
      let exitedSignal: NodeJS.Signals | null = null;
      let deadline: NodeJS.Timeout | undefined;
      let drain: NodeJS.Timeout | undefined;
      const killGroup = () => {
        if (!child.pid) return;
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) {
          if (signal?.aborted && !(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
            interrupted = true;
          }
        }
      };
      const onAbort = () => { interrupted = true; killGroup(); };
      const onTimeout = () => {
        if (signal?.aborted) interrupted = true;
        else timedOut = true;
        killGroup();
      };
      const cleanup = () => { clearTimeout(deadline); clearTimeout(drain); signal?.removeEventListener('abort', onAbort); };
      child.stdout.on('data', onData); child.stderr.on('data', onData);
      child.once('error', error => {
        if (finished) return;
        finished = true; cleanup(); reject(error);
      });
      child.once('exit', (code, sig) => {
        exitedCode = code;
        exitedSignal = sig;
        killGroup();
        drain = setTimeout(() => {
          if (exitedCode !== null && !timedOut && !signal?.aborted) {
            onData(Buffer.from('\n[shell] command exited; closed lingering stdio pipes\n'));
          } else if (exitedCode === null && !timedOut && !exitedSignal) {
            interrupted = true;
          }
          child.stdout.destroy(); child.stderr.destroy();
        }, drainTimeoutMs);
      });
      child.once('close', (code, terminationSignal) => {
        if (finished) return;
        finished = true; cleanup();
        const finalCode = code ?? exitedCode;
        const finalSignal = terminationSignal ?? exitedSignal;
        if (signal?.aborted || interrupted) {
          reject(new NativeCommandInterrupted('Command was interrupted; side effects are unconfirmed'));
        } else if (timedOut) {
          reject(new NativeCommandTimeoutError(`timeout:${effectiveTimeout}`));
        } else if (finalSignal || finalCode === null) {
          reject(new NativeCommandSignalError(`Command terminated by signal ${finalSignal ?? 'UNKNOWN'}`));
        } else {
          resolve({ exitCode: finalCode });
        }
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      if (timeout !== undefined || defaultTimeoutSec > 0) {
        deadline = setTimeout(onTimeout, effectiveTimeout * 1000);
      }
    });
  } };
}
