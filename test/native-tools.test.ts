import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, realpath, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { realFactory, offlineFactory, NATIVE_TOOL_NAMES, type AgentObservation, type AgentFactory } from '../src/agent.js';
import { Coordinator } from '../src/coordinator.js';
import { Executor } from '../src/executor.js';
import { snapshot } from '../src/files.js';
import { Store, type Operation } from '../src/store.js';
import {
  DEFAULT_NATIVE_COMMAND_TIMEOUT_SEC,
  nativeShellOperations,
  NativeCommandInterrupted,
  NativeCommandSignalError,
  NativeCommandTimeoutError,
} from '../src/native-shell.js';

// Local model fixture requests real SDK tools; no external provider or user filesystem is used.
test('native SDK Worker searches, reads, writes, edits and runs foreground Bash in the actual cwd', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sa-native-'));
  const cwd = join(root, 'project'); await mkdir(cwd);
  for (let i = 0; i < 40; i++) await writeFile(join(cwd, `${i}.txt`), 'untouched');
  const steps = [
    ['write', { path: 'result.txt', content: 'before native' }],
    ['edit', { path: 'result.txt', edits: [{ oldText: 'before', newText: 'after' }] }],
    ['read', { path: 'result.txt' }],
    ['ls', { path: '.' }],
    ['find', { pattern: '*.txt', path: '.' }],
    ['grep', { pattern: 'after native', path: '.' }],
    ['bash', { command: 'test "$(cat result.txt)" = "after native" && test -z "$SUPER_AGENT_API_KEY" && printf verified > checked.txt' }],
  ] as const;
  const observed: AgentObservation[] = [];
  const lifecycle: Array<{ id: string; name: string; phase: string; interrupted?: boolean }> = [];
  let stall = false;
  let timeout = false;
  let nonzero = false;
  let requests = 0;
  const server = createServer(async (request, response) => {
    let bytes = ''; for await (const chunk of request) bytes += chunk;
    const body = JSON.parse(bytes); requests++;
    const names = body.tools.map((tool: { function: { name: string } }) => tool.function.name).sort();
    assert.deepEqual(names, [...NATIVE_TOOL_NAMES].sort());
    const results = body.messages.filter((message: { role: string }) => message.role === 'tool');
    if (!stall) for (const result of results) assert.doesNotMatch(JSON.stringify(result), /Error:|ENOENT|not found|failed with exit code/);
    if (timeout && results.length === 1) {
      assert.match(JSON.stringify(results[0]), /partial-before-timeout/);
      assert.match(JSON.stringify(results[0]), /Command timed out after 0\.2 seconds/);
    }
    const step = nonzero ? (results.length === 0 ? ['bash', { command: 'exit 255' }] : undefined) : timeout ? (results.length === 0 ? ['bash', { command: 'printf x >> timeout-effect.txt; printf partial-before-timeout; sleep 30', timeout: 0.2 }] : undefined) : stall ? ['bash', { command: 'echo $$ > shell.pid; printf started > started.txt; sleep 30; printf escaped > escaped.txt' }] : steps[results.length];
    const delta = step ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${results.length}_${stall}`, type: 'function', function: { name: step[0], arguments: JSON.stringify(step[1]) } }] }
      : { role: 'assistant', content: 'All seven native tools verified.' };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const packet = (delta: unknown, finish: string | null) => ({ id: 'native', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }] });
    response.end(`data: ${JSON.stringify(packet(delta, null))}\n\ndata: ${JSON.stringify(packet({}, step ? 'tool_calls' : 'stop'))}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const previousKey = process.env.SUPER_AGENT_API_KEY;
  process.env.SUPER_AGENT_API_KEY = 'not-for-subprocess';
  try {
    const runtime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null, authPath: join(root, 'auth.json') });
    runtime.registerProvider('fixture', { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture',
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 2048 }] });
    const factory = await realFactory(join(root, 'home'), { provider: 'fixture', model: 'fixture', apiKey: 'fixture' }, runtime);
    assert.equal(factory.nativeTools, true);
    const worker = await factory.create('worker', 'native-test', [], { execution: 'native', cwd, onEvent: event => observed.push(event), nativeTool: event => { lifecycle.push(event); } });
    try {
      assert.match(await worker.prompt('Use all tools', new AbortController().signal), /seven native tools/);
      assert.equal(await readFile(join(cwd, 'result.txt'), 'utf8'), 'after native');
      assert.equal(await readFile(join(cwd, 'checked.txt'), 'utf8'), 'verified');
      assert.deepEqual(new Set(observed.filter(event => event.kind === 'tool_end').map(event => event.toolName)), new Set(NATIVE_TOOL_NAMES));
      assert.equal(lifecycle.filter(event => event.phase === 'start').length, 7);
      assert.equal(lifecycle.filter(event => event.phase === 'end').length, 7);
      assert.ok(worker.sessionFile?.startsWith(join(root, 'home', 'sdk')));
      stall = true;
      const controller = new AbortController();
      const pending = worker.prompt('Stop foreground Bash', controller.signal);
      const rejected = assert.rejects(pending);
      for (let i = 0; i < 100; i++) { if (await access(join(cwd, 'started.txt')).then(() => true, () => false)) break; await delay(20); }
      await access(join(cwd, 'started.txt'));
      const pid = Number((await readFile(join(cwd, 'shell.pid'), 'utf8')).trim());
      controller.abort(); await rejected;
      assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the foreground shell has actually exited');
      assert.equal(lifecycle.at(-1)?.interrupted, true);
      await assert.rejects(access(join(cwd, 'escaped.txt')));
    } finally { worker.close(); }

    // Same real Worker through the scheduler; Router chooses cwd from ordinary chat, no attachments.
    stall = false;
    const routedFactory: AgentFactory = { ...factory, create: async (role, id, tools, options) => {
      if (role === 'worker') return factory.create(role, id, tools, options);
      return { close() {}, async prompt(text) {
        const event = JSON.parse(text);
        if (event.kind === 'CHAT') {
          await tools.find(tool => tool.name === 'start_work')!.execute(JSON.stringify({ instruction: 'Use all tools', cwd }));
          return 'started';
        }
        return event.report ?? 'delivered';
      } };
    } };
    const home = join(root, 'scheduler'); await mkdir(home);
    const coordinator = new Coordinator(home, routedFactory); await coordinator.ready();
    try {
      coordinator.chat('native-chat', `Work in ${cwd} without any attachments`);
      for (let i = 0; i < 200; i++) {
        if (coordinator.store.list()[0]?.status === 'completed') break;
        await delay(20);
      }
      const task = coordinator.store.list()[0]!;
      assert.equal(task.status, 'completed'); assert.equal(task.execution, 'native');
      assert.equal(task.cwd, cwd); assert.deepEqual(task.files, []);
      assert.equal(coordinator.store.operations(task.id).length, 7);
      assert.ok(coordinator.store.operations(task.id).every(operation => operation.status === 'succeeded'));
      assert.ok(coordinator.store.conversation.trace({ taskId: task.id }).some(event => event.kind === 'operation' && event.label === '本机工具 · bash' && event.actor === 'worker'));
      assert.ok(coordinator.store.conversation.trace({ taskId: task.id }).some(event => event.label === 'bash'));
      await assert.rejects(access(join(home, 'tasks', task.id, 'inputs')));

      stall = true; await rm(join(cwd, 'started.txt'));
      coordinator.chat('native-stop', 'run a foreground command');
      for (let i = 0; i < 200; i++) {
        if (await access(join(cwd, 'started.txt')).then(() => true, () => false)) break;
        await delay(20);
      }
      await access(join(cwd, 'started.txt'));
      const stopped = coordinator.store.list()[1]!;
      coordinator.stop(stopped.id);
      for (let i = 0; i < 100; i++) {
        if (coordinator.store.operations(stopped.id).some(operation => operation.status === 'unknown')) break;
        await delay(20);
      }
      const stoppedPid = Number((await readFile(join(cwd, 'shell.pid'), 'utf8')).trim());
      assert.throws(() => process.kill(stoppedPid, 0), /ESRCH/);
      assert.equal(coordinator.store.get(stopped.id).status, 'paused');
      assert.ok(coordinator.store.operations(stopped.id).some(operation => operation.status === 'unknown'));

      stall = false; timeout = true;
      const beforeTimeout = requests;
      coordinator.chat('native-timeout', 'a command may commit a side effect before timing out');
      for (let i = 0; i < 200; i++) {
        if (coordinator.store.list()[2]?.status === 'completed') break;
        await delay(20);
      }
      const timed = coordinator.store.list()[2]!;
      assert.equal(timed.status, 'completed', 'command-own timeout surfaces to Worker instead of pausing the whole task');
      assert.equal(coordinator.store.operations(timed.id)[0]!.status, 'failed');
      assert.equal(requests - beforeTimeout, 2, 'Worker receives the timeout error and settles on the follow-up turn');
      assert.equal(await readFile(join(cwd, 'timeout-effect.txt'), 'utf8'), 'x');

      timeout = false; nonzero = true;
      coordinator.chat('native-failure', 'an ordinary nonzero exit is not a timeout');
      for (let i = 0; i < 200; i++) {
        if (coordinator.store.list()[3]?.status === 'completed') break;
        await delay(20);
      }
      const failedCommand = coordinator.store.list()[3]!;
      assert.equal(failedCommand.status, 'completed', 'the model can handle a settled command error');
      assert.equal(coordinator.store.operations(failedCommand.id)[0]!.status, 'failed', 'a returned SDK isError result must not be recorded as succeeded');
    } finally { await coordinator.close(); }
    const recovered = new Store(home);
    try {
      recovered.recover();
      assert.equal(recovered.list()[1]!.status, 'paused');
      assert.equal(recovered.list()[2]!.status, 'completed');
      await assert.rejects(access(join(cwd, 'escaped.txt')));
    } finally { recovered.close(); }
  } finally {
    if (previousKey === undefined) delete process.env.SUPER_AGENT_API_KEY; else process.env.SUPER_AGENT_API_KEY = previousKey;
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});


test('recovery marks an unfinished native operation unknown even when its task was already paused', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sa-native-recover-'));
  try {
    const store = new Store(home);
    store.create({ id: 'paused-native', requestId: 'paused-native', fingerprint: 'native', prompt: 'work', files: [],
      status: 'paused', revision: 1, mode: 'real', execution: 'native', cwd: home, createdAt: Date.now(), activeMs: 0, limitMs: 600000 });
    store.operation({ id: 'unfinished', taskId: 'paused-native', revision: 0, fileId: 'native:bash', status: 'cancel_requested' });
    store.close();
    const recovered = new Store(home);
    try {
      recovered.recover();
      assert.equal(recovered.get('paused-native').execution, 'native');
      assert.equal(recovered.get('paused-native').status, 'paused');
      assert.equal(recovered.operations('paused-native')[0]!.status, 'unknown');
    } finally { recovered.close(); }
  } finally { await rm(home, { recursive: true, force: true }); }
});


test('native shell distinguishes explicit exit 255, signal termination, host abort, default timeout, and lingering stdio pipes', async () => {
  assert.equal(DEFAULT_NATIVE_COMMAND_TIMEOUT_SEC, 180);
  const shell = nativeShellOperations();
  const settings = { onData: () => {}, env: { PATH: process.env.PATH } };
  assert.deepEqual(await shell.exec('exit 255', process.cwd(), settings), { exitCode: 255 });
  assert.deepEqual(await shell.exec('exit 1', process.cwd(), settings), { exitCode: 1 });
  await assert.rejects(shell.exec('kill -TERM $$', process.cwd(), settings), NativeCommandSignalError);
  await assert.rejects(shell.exec('sleep 5', process.cwd(), { ...settings, timeout: 0.02 }), NativeCommandTimeoutError);

  const ac = new AbortController();
  const abortTimer = setTimeout(() => ac.abort(), 30);
  await assert.rejects(shell.exec('sleep 5', process.cwd(), { ...settings, signal: ac.signal }), NativeCommandInterrupted);
  clearTimeout(abortTimer);

  const defaultTimeoutShell = nativeShellOperations({ defaultTimeoutSec: 0.05 });
  await assert.rejects(defaultTimeoutShell.exec('sleep 5', process.cwd(), settings), NativeCommandTimeoutError);

  const drainChunks: string[] = [];
  const quickDrainShell = nativeShellOperations({ drainTimeoutMs: 120 });
  const drainCmd = `${JSON.stringify(process.execPath)} -e 'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{}, 400)"], { detached: true, stdio: ["ignore", 1, 2] }).unref()'`;
  const drainResult = await quickDrainShell.exec(drainCmd, process.cwd(), {
    ...settings,
    onData: chunk => drainChunks.push(chunk.toString()),
  });
  assert.deepEqual(drainResult, { exitCode: 0 });
  assert.match(drainChunks.join(''), /closed lingering stdio pipes/);
});

test('Coordinator lazy-starts Executor when nativeTools=true without idle child process', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sa-lazy-exec-'));
  const base = offlineFactory(5);
  const nativeFactory: AgentFactory = { ...base, nativeTools: true };
  const coordinator = new Coordinator(home, nativeFactory);
  try {
    await coordinator.ready();
    const status = coordinator.health();
    assert.equal(status.executorPid, undefined, 'no idle executor child is forked in nativeTools mode');
    assert.equal(status.executorAvailable, true);
  } finally {
    await coordinator.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('executor-child reports task failure over IPC and stays alive for subsequent reads', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sa-exec-child-err-'));
  const validFile = join(home, 'valid.txt');
  await writeFile(validFile, 'executor ok content');
  const errTaskId = randomUUID();
  const okTaskId = randomUUID();
  const [validInput] = await snapshot(home, okTaskId, [validFile]);
  assert.ok(validInput);
  const seenOps: Operation[] = [];
  const executor = new Executor(home, op => seenOps.push(op));
  try {
    await executor.ready;
    const pid = executor.pid;
    assert.ok(pid && pid > 0);
    const failed = await executor.start(
      { id: 'op-fail', taskId: errTaskId, revision: 0, fileId: 'f0', status: 'requested' },
      { id: 'f0', name: 'missing.txt', bytes: 1, sha256: 'deadbeef' },
    );
    assert.equal(failed.status, 'failed');
    assert.equal(executor.pid, pid, 'child process remains alive after a single failed operation');
    assert.equal(executor.available, true);

    const succeeded = await executor.start(
      { id: 'op-ok', taskId: okTaskId, revision: 0, fileId: validInput.id, status: 'requested' },
      validInput,
    );
    assert.equal(succeeded.status, 'succeeded');
    assert.match(succeeded.result ?? '', /executor ok content/);
    assert.ok(seenOps.some(op => op.id === 'op-fail' && op.status === 'failed'));
  } finally {
    await executor.close();
    await rm(home, { recursive: true, force: true });
  }
});
