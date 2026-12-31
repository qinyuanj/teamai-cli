import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { signalPid } from '@teamai/shared/process-group';
import { PULL_TIMEOUT_MS } from '../hook-handlers.js';

const { mockSpawn, mockDispatcher } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockDispatcher: {
    hasBackground: vi.fn((_event: string, _matcher: string) => true),
    dispatch: vi.fn(async (
      _event: string,
      _matcher: string,
      _stdin: Record<string, unknown>,
      _tool: string,
      _mode: string,
    ): Promise<{ errors: Array<{ handlerName: string; error: Error; timedOut?: boolean }>; output: string | null }> => ({ errors: [], output: null })),
  },
}));

vi.mock('../hook-dispatch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hook-dispatch.js')>()),
  createDispatcher: vi.fn(() => mockDispatcher),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mockSpawn,
}));

const { hookDispatchCli, trySpawnDetachedViaWmi } = await import('../hook-dispatch-cli.js');
const {
  BG_WORKER_PASS_TIMEOUT_MS,
  BG_WORKER_PROTOCOL,
  computeBgWorkerDir,
  inspectLatestGeneration,
  runBgWorker,
  submitBackgroundToWorker,
} = await import('../hook-bg-worker.js');
const { log } = await import('@teamai/shared/log');

type Envelope = import('../hook-bg-worker.js').BgWorkerEnvelope;
type TerminateReason = import('../hook-bg-worker.js').BgWorkerTerminateReason;

function fakePowerShell(code: number | null, onLaunch?: () => void) {
  const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  let scheduled = false;
  const fire = (event: string, arg: unknown) => handlers.get(event)?.forEach((cb) => cb(arg));
  const stream = { on: () => stream };

  return {
    pid: 41234,
    stdout: stream,
    stderr: stream,
    kill: vi.fn(() => true),
    on(event: string, cb: (...args: unknown[]) => void) {
      handlers.set(event, [...(handlers.get(event) ?? []), cb]);

      if (!scheduled) {
        scheduled = true;
        setTimeout(() => {
          onLaunch?.();
          fire('close', code);
        }, 5);
      }

      return this;
    },
  };
}

function hangingPowerShell() {
  const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  const stream = { on: () => stream };
  const kill = vi.fn(() => true);

  return {
    pid: 41235,
    stdout: stream,
    stderr: stream,
    kill,
    close(code: number) { handlers.get('close')?.forEach((handler) => handler(code)); },
    on(event: string, cb: (...args: unknown[]) => void) {
      handlers.set(event, [...(handlers.get(event) ?? []), cb]);

      return this;
    },
  };
}

function fakeNodeChild() {
  return {
    pid: 43210,
    stdin: { on: () => {}, end: (_data: string, cb?: () => void) => cb?.() },
    on() { return this; },
    unref() {},
  };
}

async function waitUntil(check: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function writePayload(dir: string, name: string, payload: Record<string, unknown>): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(payload));

  return file;
}

function deadPid(): number {
  for (let pid = 3_500_000; pid < 3_600_000; pid += 1) {
    if (signalPid(pid, 0) === 'gone') return pid;
  }

  throw new Error('No unused pid found');
}

function seedTicket(dir: string, generation: number, workerId: string, opts: { starterPid?: number; createdAt?: number; starterDeadlineAt?: number } = {}): void {
  fs.mkdirSync(path.join(dir, 'pending'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'inflight'), { recursive: true });
  const now = opts.createdAt ?? Date.now();
  fs.writeFileSync(path.join(dir, `gen-${generation}.ticket.json`), JSON.stringify({
    protocol: BG_WORKER_PROTOCOL,
    generation,
    workerId,
    starterPid: opts.starterPid ?? process.pid,
    createdAt: now,
    starterDeadlineAt: opts.starterDeadlineAt ?? now + 8_000,
  }));
}

function seedReady(dir: string, generation: number, workerId: string, workerPid = process.pid): void {
  fs.writeFileSync(path.join(dir, `gen-${generation}.decision.json`), JSON.stringify({
    protocol: BG_WORKER_PROTOCOL,
    generation,
    workerId,
    action: 'ready',
    workerPid,
    readyAt: Date.now(),
  }));
}

function stopLatestGeneration(dir: string): void {
  const latest = inspectLatestGeneration(dir);

  if (!latest || latest.stop || !latest.ticket) return;
  fs.writeFileSync(path.join(dir, `gen-${latest.generation}.stop.json`), JSON.stringify({
    protocol: BG_WORKER_PROTOCOL,
    generation: latest.generation,
    workerId: latest.ticket.workerId,
    reason: 'idle',
    stoppedAt: Date.now(),
  }));
}

function hostPayloadFor(tool: string, sessionId: string | undefined, command: string, cwd: string): Record<string, unknown> {
  if (tool === 'pi') {
    // Realistic Pi tool_execution_end payload from src/pi-hooks.ts: no synthetic hook_event_name, transcript_path, or tool_use_id.
    const base: Record<string, unknown> = {
      cwd,
      tool_name: 'bash',
      tool_input: { command },
      tool_response: 'ok',
      tool_status: 'success',
    };

    if (sessionId !== undefined) base.session_id = sessionId;

    return base;
  }

  const base: Record<string, unknown> = {
    cwd,
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    tool_response: 'ok',
  };

  if (sessionId !== undefined) base.session_id = sessionId;

  return base;
}

describe.skipIf(process.platform !== 'win32')('Windows post-tool-use background worker reuse (regression)', () => {
  let root: string;
  let home: string;
  let project: string;
  let previousCwd: string;
  const runningWorkers: Promise<void>[] = [];
  const workerDirs: string[] = [];

  beforeEach(() => {
    previousCwd = process.cwd();
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-bg-reuse-')));
    home = path.join(root, 'home');
    project = path.join(root, 'project');
    const teamRepo = path.join(home, '.teamai', 'team-repo');
    fs.mkdirSync(teamRepo, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(teamRepo, 'teamai.yaml'), 'team: test-team\nrepo: https://example.com/team.git\nprovider: git\n');
    fs.writeFileSync(path.join(home, '.teamai', 'config.yaml'), [
      'repo:',
      `  localPath: ${teamRepo.replace(/\\/g, '/')}`,
      '  remote: https://example.com/team.git',
      'username: tester',
      'scope: user',
      '',
    ].join('\n'));

    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('TEAMAI_BG_WORKER_IDLE_MS', '2000');
    vi.spyOn(log, 'debug').mockImplementation(() => {});

    mockDispatcher.hasBackground.mockReset().mockImplementation((_event: string, matcher: string) => matcher === '*');
    mockDispatcher.dispatch.mockReset().mockImplementation(async () => ({ errors: [], output: null }));
    workerDirs.length = 0;
    installMockSpawn(runningWorkers, {}, workerDirs);
  });

  function installMockSpawn(
    workers: Promise<void>[],
    options: { wmiRefusesWorker?: () => boolean; onWorkerTerminate?: (reason: TerminateReason) => void } = {},
    dirs: string[] = workerDirs,
  ) {
    mockSpawn.mockReset().mockImplementation((command: string, argv: string[]) => {
      const isPowerShell = /powershell\.exe$/i.test(String(command));
      const script = argv.at(-1) ?? '';
      const workerMatch = /--bg-worker\s+"?([^"'\s]+)"?\s+--bg-worker-id\s+"?([^"'\s]+)"?/.exec(script);
      const toolMatch = /--tool\s+"?([^"'\s]+)"?/.exec(script);

      if (!isPowerShell) {
        if (argv.includes('--bg-worker') && options.wmiRefusesWorker?.()) throw new Error('plain worker spawn refused');

        return fakeNodeChild();
      }

      if (workerMatch && options.wmiRefusesWorker?.()) return fakePowerShell(3);

      return fakePowerShell(0, () => {
        if (workerMatch) {
          dirs.push(workerMatch[1]);
          const p = hookDispatchCli('post-tool-use', toolMatch?.[1] ?? 'codex', '*', {
            bgWorker: workerMatch[1],
            bgWorkerId: workerMatch[2],
            onWorkerTerminate: options.onWorkerTerminate ?? (() => {}),
          });
          workers.push(p);
        }
      });
    });
  }

  function psCalls() {
    return mockSpawn.mock.calls.filter(([cmd]) => /powershell\.exe$/i.test(String(cmd)));
  }

  function bgOnlyNodeCalls() {
    return mockSpawn.mock.calls.filter(([, argv]) => Array.isArray(argv) && argv.includes('--bg-only'));
  }

  async function dispatchOne(tool: string, sessionId: string | undefined, command: string, cwd = project, matcher = '*') {
    const stdinFile = writePayload(root, `stdin-${tool}-${crypto.randomUUID()}.json`, hostPayloadFor(tool, sessionId, command, cwd));
    await hookDispatchCli('post-tool-use', tool, matcher, { stdinFile });
  }

  afterEach(async () => {
    for (const dir of workerDirs) stopLatestGeneration(dir);

    for (let round = 0; round < 8; round++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await Promise.allSettled(runningWorkers.splice(0));

      if (runningWorkers.length === 0 && round >= 2) break;
    }

    process.chdir(previousCwd);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('sets the default worker watchdog budget above the 120s handler timeouts', () => {
    expect(BG_WORKER_PASS_TIMEOUT_MS).toBeGreaterThan(PULL_TIMEOUT_MS);
    expect(BG_WORKER_PASS_TIMEOUT_MS).toBeGreaterThanOrEqual(135_000);
  });

  it.each(['codex', 'pi'])('spawns only one WMI PowerShell background worker across 3 consecutive %s post-tool-use calls', async (tool) => {
    for (const command of ['Get-Date', 'Get-Location', 'git status --short']) {
      await dispatchOne(tool, `sess-${tool}-1`, command);
    }

    await waitUntil(() => mockDispatcher.dispatch.mock.calls.filter(([, , , , mode]) => mode === 'background').length === 3, 3000, '3 background dispatches');
    expect(psCalls()).toHaveLength(1);
    expect(bgOnlyNodeCalls()).toHaveLength(0);
    const tools = mockDispatcher.dispatch.mock.calls.filter((call) => call[4] === 'background').map((call) => call[3]);
    expect(tools).toEqual([tool, tool, tool]);
  });

  it.each(['codex', 'pi'])('falls back to single-shot background spawn when %s payload omits a trusted host session id', async (tool) => {
    await dispatchOne(tool, undefined, 'git status');
    const scripts = psCalls().map(([, argv]) => String(argv.at(-1)));
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain('--bg-only');
    expect(scripts[0]).not.toContain('--bg-worker');
  });

  it('keeps codex and pi workers separate even with identical session id and cwd', async () => {
    await dispatchOne('codex', 'shared-session', 'one');
    await dispatchOne('pi', 'shared-session', 'two');
    await dispatchOne('codex', 'shared-session', 'three');
    await dispatchOne('pi', 'shared-session', 'four');

    await waitUntil(() => mockDispatcher.dispatch.mock.calls.filter(([, , , , mode]) => mode === 'background').length === 4, 3000, '4 background dispatches');
    expect(psCalls()).toHaveLength(2);
    const byTool = (t: string) => mockDispatcher.dispatch.mock.calls.filter((c) => c[3] === t && c[4] === 'background').length;
    expect(byTool('codex')).toBe(2);
    expect(byTool('pi')).toBe(2);
  });

  it('keeps interleaved sessions in separate workers and attributes each payload to its session', async () => {
    await dispatchOne('codex', 'sess-A', 'a1');
    await dispatchOne('codex', 'sess-B', 'b1');
    await dispatchOne('codex', 'sess-A', 'a2');
    await dispatchOne('codex', 'sess-B', 'b2');

    await waitUntil(() => mockDispatcher.dispatch.mock.calls.filter(([, , , , mode]) => mode === 'background').length === 4, 3000, '4 background dispatches');
    expect(psCalls()).toHaveLength(2);
    const sessions = mockDispatcher.dispatch.mock.calls.filter((c) => c[4] === 'background').map((c) => String(c[2].session_id));
    expect(sessions.sort()).toEqual(['sess-A', 'sess-A', 'sess-B', 'sess-B']);
  });

  it('preserves foreground hook output on STDOUT while reusing the background worker', async () => {
    const fgReply = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'fg-keep' } });
    mockDispatcher.dispatch.mockImplementation(async (_e: string, _m: string, _s: unknown, _t: string, mode: string) => ({
      errors: [],
      output: mode === 'foreground' ? fgReply : null,
    }));
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown, cb?: unknown) => {
      if (typeof chunk === 'string' || chunk instanceof Uint8Array) written.push(chunk.toString());

      if (typeof cb === 'function') cb();

      return true;
    });

    await dispatchOne('codex', 'sess-out', 'cmd1');
    await dispatchOne('codex', 'sess-out', 'cmd2');
    await waitUntil(() => written.length === 2, 2000, '2 foreground writes');

    expect(written).toEqual([fgReply, fgReply]);
    expect(psCalls()).toHaveLength(1);
  });

  it('runs zero background spawns for no-scope/no-HTTP and non-matching matcher controls', async () => {
    fs.rmSync(path.join(home, '.teamai', 'config.yaml'));
    const plainDir = path.join(root, 'plain');
    fs.mkdirSync(plainDir);
    vi.stubEnv('TEAMAI_HTTP_ENDPOINT', '');
    vi.stubEnv('TEAMAI_ENDPOINT', '');
    vi.stubEnv('TEAMAI_API_BASE_URL', '');

    for (let i = 0; i < 3; i++) await dispatchOne('codex', 'sess-zero', 'c', plainDir);

    for (let i = 0; i < 3; i++) await dispatchOne('codex', 'sess-zero', 'c', project, 'Bash');

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockDispatcher.dispatch.mock.calls.filter((c) => c[4] === 'background')).toEqual([]);
  });

  it('preserves background execution for HTTP-enrolled sessions outside a git scope', async () => {
    fs.rmSync(path.join(home, '.teamai', 'config.yaml'));
    const plainDir = path.join(root, 'plain-http');
    fs.mkdirSync(plainDir);
    vi.stubEnv('TEAMAI_HTTP_ENDPOINT', 'http://127.0.0.1:9');

    await dispatchOne('codex', 'sess-http', 'c1', plainDir);
    await dispatchOne('codex', 'sess-http', 'c2', plainDir);

    await waitUntil(() => mockDispatcher.dispatch.mock.calls.filter(([, , , , mode]) => mode === 'background').length === 2, 3000, '2 HTTP background dispatches');
    expect(psCalls()).toHaveLength(1);
    expect(bgOnlyNodeCalls()).toHaveLength(0);
  });

  it('falls back to single-shot background spawn when worker launch fails and recovers on the next call', async () => {
    let refuse = true;
    installMockSpawn(runningWorkers, { wmiRefusesWorker: () => refuse }, workerDirs);

    await dispatchOne('codex', 'sess-fail', 'first');
    const bgOnlyPs = () => psCalls().filter(([, argv]) => String(argv.at(-1)).includes('--bg-only'));
    await waitUntil(() => bgOnlyPs().length === 1, 4000, 'single-shot fallback PowerShell spawn');
    expect(bgOnlyPs()).toHaveLength(1);

    refuse = false;
    await dispatchOne('codex', 'sess-fail', 'second');
    await dispatchOne('codex', 'sess-fail', 'third');
    await waitUntil(() => mockDispatcher.dispatch.mock.calls.filter(([, , , , mode]) => mode === 'background').length === 2, 3000, 'next two calls run through recovered worker');

    expect(bgOnlyPs()).toHaveLength(1);
    expect(psCalls()).toHaveLength(3);
  });

  it('exits the worker on idle and cold-starts a new generation on the next call', async () => {
    vi.stubEnv('TEAMAI_BG_WORKER_IDLE_MS', '200');
    await dispatchOne('codex', 'sess-idle', 'one');
    await dispatchOne('codex', 'sess-idle', 'two');
    await waitUntil(() => mockDispatcher.dispatch.mock.calls.filter(([, , , , mode]) => mode === 'background').length === 2, 3000, 'first two background runs');
    expect(psCalls()).toHaveLength(1);

    const dir = workerDirs[0];
    expect(dir).toBeTruthy();
    await Promise.allSettled(runningWorkers.splice(0));
    process.chdir(previousCwd);
    const firstGen = inspectLatestGeneration(dir);
    expect(firstGen?.generation).toBe(1);
    expect(firstGen?.stop?.reason).toBe('idle');

    await dispatchOne('codex', 'sess-idle', 'three');
    await waitUntil(() => mockDispatcher.dispatch.mock.calls.filter(([, , , , mode]) => mode === 'background').length === 3, 3000, 'post-idle cold start run');
    await waitUntil(() => inspectLatestGeneration(dir)?.generation === 2 && inspectLatestGeneration(dir)?.ready !== null, 2000, 'generation 2 ready');
    expect(psCalls()).toHaveLength(2);
  });

  it('terminates the worker generation on a single-handler timeout so a fresh successor handles the next call', async () => {
    const terminated: TerminateReason[] = [];
    installMockSpawn(runningWorkers, { onWorkerTerminate: (reason) => terminated.push(reason) }, workerDirs);
    let bgCount = 0;
    mockDispatcher.dispatch.mockImplementation(async (_e, _m, _s, _t, mode) => {
      if (mode !== 'background') return { errors: [], output: null };
      bgCount += 1;

      if (bgCount === 1) {
        return { errors: [{ handlerName: 'slow-handler', error: new Error('timeout'), timedOut: true }], output: null };
      }

      return { errors: [], output: null };
    });

    await dispatchOne('codex', 'sess-taint', 'first');
    await waitUntil(() => terminated.length === 1, 3000, 'first worker terminated on handler timeout');
    expect(terminated).toEqual(['handler-timeout']);
    const dir = workerDirs[0];
    expect(inspectLatestGeneration(dir)?.stop?.reason).toBe('handler-timeout');
    seedReady(dir, 1, inspectLatestGeneration(dir)!.ticket!.workerId, deadPid());

    await dispatchOne('codex', 'sess-taint', 'second');
    await waitUntil(() => bgCount === 2, 3000, 'second event processed by generation 2');
    expect(inspectLatestGeneration(dir)?.generation).toBe(2);
    expect(psCalls()).toHaveLength(2);
  });

  it('bounds a hanging WMI launch by timeoutMs, withdraws unclaimed payloads, and avoids double delivery when already claimed', async () => {
    const ps1 = hangingPowerShell();
    mockSpawn.mockReset().mockReturnValueOnce(ps1);
    const t0 = Date.now();
    const resUnclaimed = await trySpawnDetachedViaWmi('node', ['cli.js'], { platform: 'win32', stdin: '{"a":1}', timeoutMs: 60 });
    const elapsed = Date.now() - t0;

    expect(resUnclaimed).toBe(false);
    expect(elapsed).toBeLessThan(1_000);
    expect(ps1.kill).toHaveBeenCalledTimes(1);

    const ps2 = hangingPowerShell();
    mockSpawn.mockReset().mockImplementationOnce((_cmd: string, argv: string[]) => {
      const script = String(argv.at(-1));
      const match = /--stdin-file\s+"?([^"'\s]+\.json)"?/.exec(script);

      if (match) setTimeout(() => { fs.rmSync(match[1], { force: true }); }, 15);

      return ps2;
    });

    const resClaimed = await trySpawnDetachedViaWmi('node', ['cli.js'], { platform: 'win32', stdin: '{"a":2}', timeoutMs: 80 });
    expect(resClaimed).toBe(true);
    expect(ps2.kill).toHaveBeenCalledTimes(1);
  });

  it('keeps waiting for a late WMI worker without launching the same generation a second time', async () => {
    const launcher = hangingPowerShell();
    mockSpawn.mockImplementation((command: string, argv: string[]) => {
      if (!/powershell\.exe$/i.test(command)) return fakeNodeChild();
      const script = String(argv.at(-1));
      const match = /--bg-worker\s+"?([^"'\s]+)"?\s+--bg-worker-id\s+"?([^"'\s]+)"?/.exec(script);

      if (!match) return fakePowerShell(0);
      const [, dir, id] = match;
      workerDirs.push(dir);
      setTimeout(() => {
        runningWorkers.push(hookDispatchCli('post-tool-use', 'codex', '*', { bgWorker: dir, bgWorkerId: id }));
      }, 2_650);

      return launcher;
    });

    await dispatchOne('codex', 'late-wmi', 'run once');
    expect(launcher.kill).toHaveBeenCalledTimes(1);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    await waitUntil(() => mockDispatcher.dispatch.mock.calls.some((call) => call[4] === 'background'));
    expect(mockDispatcher.dispatch.mock.calls.filter((call) => call[4] === 'background')).toHaveLength(1);
  });

  it.each(['codex', 'claude'])('keeps the legacy WMI budget outside worker reuse for %s', async (tool) => {
    const launcher = hangingPowerShell();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    mockSpawn.mockImplementation(() => {
      setTimeout(() => launcher.close(0), 30);

      return launcher;
    });

    await dispatchOne(tool, tool === 'codex' ? undefined : 'legacy', 'plain hook');
    expect(timers.mock.calls.some(([, delay]) => delay !== undefined && delay > 4_000 && delay <= 5_400)).toBe(false);
    expect(launcher.kill).not.toHaveBeenCalled();
    expect(String(psCalls()[0]?.[1].at(-1))).toContain('--bg-only');
  });

  it('exits without dispatching when a --bg-only stdinFile was already withdrawn by the parent', async () => {
    mockDispatcher.dispatch.mockClear();
    await hookDispatchCli('post-tool-use', 'codex', '*', { bgOnly: true, stdinFile: path.join(root, 'already-withdrawn.json') });
    expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('moves the worker cwd out of a git worktree before idling so git worktree remove succeeds', async () => {
    vi.stubEnv('TEAMAI_BG_WORKER_IDLE_MS', '1500');
    execFileSync('git', ['init', '-q'], { cwd: project });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: project });
    const wtPath = path.join(root, 'linked-wt');
    execFileSync('git', ['worktree', 'add', '-q', wtPath], { cwd: project });

    await dispatchOne('codex', 'sess-wt', 'pwd', wtPath);
    await waitUntil(() => mockDispatcher.dispatch.mock.calls.some(([, , , , mode]) => mode === 'background'), 3000, 'worktree event run');

    const idleCwd = fs.realpathSync(process.cwd());
    expect(idleCwd.toLowerCase()).not.toBe(fs.realpathSync(wtPath).toLowerCase());
    expect(idleCwd.toLowerCase()).toBe(fs.realpathSync(os.tmpdir()).toLowerCase());

    execFileSync('git', ['worktree', 'remove', '--force', wtPath], { cwd: project });
    expect(fs.existsSync(wtPath)).toBe(false);
  });
});

describe('background worker state machine fault injection', () => {
  let dir: string;
  let previousCwd: string;
  const loops: Promise<void>[] = [];

  beforeEach(() => {
    previousCwd = process.cwd();
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-bg-machine-')));
    vi.spyOn(log, 'debug').mockImplementation(() => {});
  });

  afterEach(async () => {
    stopLatestGeneration(dir);
    await Promise.allSettled(loops.splice(0));
    process.chdir(previousCwd);
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function startLoop(
    workerId: string,
    runEvent: (e: Envelope) => Promise<'ok' | 'tainted' | void>,
    extra: { idleTimeoutMs?: number; passTimeoutMs?: number; deferTimeoutMs?: number; recoveryTimeoutMs?: number; onTerminate?: (reason: TerminateReason) => void; dir?: string; sweepBaseDir?: string; abandonedPendingTtlMs?: number; tmpTtlMs?: number } = {},
  ) {
    const p = runBgWorker({
      dir: extra.dir ?? dir,
      workerId,
      idleTimeoutMs: extra.idleTimeoutMs ?? 200,
      passTimeoutMs: extra.passTimeoutMs ?? 5_000,
      deferTimeoutMs: extra.deferTimeoutMs,
      recoveryTimeoutMs: extra.recoveryTimeoutMs,
      pollMs: 10,
      sweepBaseDir: extra.sweepBaseDir,
      abandonedPendingTtlMs: extra.abandonedPendingTtlMs,
      tmpTtlMs: extra.tmpTtlMs,
    }, { runEvent: async (envelope, beginDispatch) => { if (beginDispatch()) return runEvent(envelope); }, onTerminate: extra.onTerminate });
    loops.push(p);

    return p;
  }

  function spawnerFor(
    runEvent: (e: Envelope) => Promise<'ok' | 'tainted' | void>,
    extra: { idleTimeoutMs?: number; passTimeoutMs?: number; onTerminate?: (reason: TerminateReason) => void } = {},
  ) {
    const started: string[] = [];

    return {
      started,
      spawnWorker: async (workerId: string) => {
        started.push(workerId);
        setTimeout(() => { void startLoop(workerId, runEvent, extra); }, 10);

        return true;
      },
    };
  }

  it('rejects a second instance of the same generation before it can replace ready', async () => {
    seedTicket(dir, 1, 'duplicate');
    void startLoop('duplicate', async () => {}, { idleTimeoutMs: 1000 });
    const original = fs.readFileSync(path.join(dir, 'gen-1.decision.json'), 'utf8');
    const duplicate = startLoop('duplicate', async () => {}, { idleTimeoutMs: 500 });
    const returned = await Promise.race([duplicate.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100))]);
    expect(returned).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'gen-1.decision.json'), 'utf8')).toBe(original);
  });

  it('returns fallback, cleans pending, and writes spawn-failed stop marker when spawnWorker fails', async () => {
    const result = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'spawn-fails', home: os.tmpdir() },
      { spawnWorker: async () => false, ackTimeoutMs: 500 },
    );

    expect(result).toBe('fallback');
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
    expect(inspectLatestGeneration(dir)?.stop?.reason).toBe('spawn-failed');
  });

  it('coalesces 8 concurrent cold-start submitters onto one immutable ticket and runs every envelope once', async () => {
    const seen: string[] = [];
    const { started, spawnWorker } = spawnerFor(async (env) => { seen.push(env.payload); });

    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      submitBackgroundToWorker(
        { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: `m-${i}`, home: os.tmpdir() },
        { spawnWorker, ackTimeoutMs: 4_000 },
      )));

    expect(results).toEqual(Array(8).fill('worker'));
    expect(started).toHaveLength(1);
    await waitUntil(() => seen.length === 8, 3000, 'all 8 envelopes executed');
    expect(seen.sort()).toEqual(Array.from({ length: 8 }, (_, i) => `m-${i}`).sort());
    await waitUntil(() => inspectLatestGeneration(dir)?.stop?.reason === 'idle', 3000, 'idle exit');
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
  });

  it('elects strictly one successor generation under deterministic interleaving when two submitters race on a dead prior generation', async () => {
    const stalePid = deadPid();
    seedTicket(dir, 1, 'dead-worker', { starterPid: stalePid, createdAt: Date.now() - 20_000 });
    seedReady(dir, 1, 'dead-worker', stalePid);

    const seen: string[] = [];
    const { started, spawnWorker } = spawnerFor(async (env) => { seen.push(env.payload); });
    const origLink = fs.linkSync;
    let eexistObserved = false;

    vi.spyOn(fs, 'linkSync').mockImplementation((existingPath, newPath) => {
      if (!eexistObserved && String(newPath).endsWith('gen-2.ticket.json')) {
        // Interleave a competing starter winning gen-2.ticket.json right before this caller's linkSync.
        seedTicket(dir, 2, 'winner-gen-2');
        void startLoop('winner-gen-2', async (env) => { seen.push(env.payload); }, { idleTimeoutMs: 300 });
        eexistObserved = true;
      }

      return origLink(existingPath, newPath);
    });

    const results = await Promise.all([
      submitBackgroundToWorker({ dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'race-a', home: os.tmpdir() }, { spawnWorker, ackTimeoutMs: 4_000 }),
      submitBackgroundToWorker({ dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'race-b', home: os.tmpdir() }, { spawnWorker, ackTimeoutMs: 4_000 }),
    ]);

    expect(eexistObserved).toBe(true);
    expect(results).toEqual(['worker', 'worker']);
    // Loser hit EEXIST, left winner's ticket untouched, and never spawned a duplicate worker.
    expect(started).toHaveLength(0);
    expect(inspectLatestGeneration(dir)?.generation).toBe(2);
    expect(inspectLatestGeneration(dir)?.ticket?.workerId).toBe('winner-gen-2');
    await waitUntil(() => seen.length === 2, 3000, 'both race envelopes executed by winner');
    expect(seen.sort()).toEqual(['race-a', 'race-b']);
  });

  it('withdraws pending on ack timeout when never claimed so fallback never double-delivers', async () => {
    const result = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'never-claimed', home: os.tmpdir() },
      { spawnWorker: async () => true, ackTimeoutMs: 120, starterTimeoutMs: 10_000, pollMs: 15 },
    );

    expect(result).toBe('fallback');
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
  });

  it('treats an envelope unlinked by the worker before withdrawal completes as handed off and never falls back', async () => {
    const result = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'claimed-late', home: os.tmpdir() },
      {
        spawnWorker: async () => {
          setTimeout(() => {
            const names = fs.readdirSync(path.join(dir, 'pending'));

            if (names[0]) fs.unlinkSync(path.join(dir, 'pending', names[0]));
          }, 30);

          return true;
        },
        ackTimeoutMs: 60,
        starterTimeoutMs: 10_000,
        pollMs: 20,
      },
    );

    expect(result).toBe('worker');
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
  });

  it('distinguishes EBUSY and EPERM withdrawal errors from ENOENT and returns unknown instead of worker or fallback', async () => {
    for (const code of ['EBUSY', 'EPERM'] as const) {
      const subDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, `err-${code}-`)));
      const origUnlink = fs.unlinkSync;
      const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
        if (String(target).includes('pending')) throw Object.assign(new Error(code), { code });

        return origUnlink(target);
      });

      try {
        const result = await submitBackgroundToWorker(
          { dir: subDir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: code, home: os.tmpdir() },
          { spawnWorker: async () => true, ackTimeoutMs: 60, pollMs: 15 },
        );
        expect(result).toBe('unknown');
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('enforces the post-publish ownership boundary when ticket publication throws after pending rename', async () => {
    // Case A: file still in pending/ when ticket publish throws -> withdraws cleanly and returns fallback.
    const origLink = fs.linkSync;
    const failLink = vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (String(to).includes('.ticket.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });

      return origLink(from, to);
    });
    const resWithdrawn = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'post-pub-a', home: os.tmpdir() },
      { spawnWorker: async () => true, ackTimeoutMs: 500 },
    );
    expect(resWithdrawn).toBe('fallback');
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);

    // Case B: worker consumes pending/ right as ticket publish throws -> ENOENT on withdraw -> returns worker (no fallback).
    failLink.mockImplementation((from, to) => {
      if (String(to).includes('.ticket.json')) {
        for (const name of fs.readdirSync(path.join(dir, 'pending'))) fs.unlinkSync(path.join(dir, 'pending', name));
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }

      return origLink(from, to);
    });
    const resConsumed = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'post-pub-b', home: os.tmpdir() },
      { spawnWorker: async () => true, ackTimeoutMs: 500 },
    );
    expect(resConsumed).toBe('worker');
  });

  it('stops and terminates the worker on watchdog timeout without running the next envelope in the same worker, then successor handles remaining pending items', async () => {
    const ranByWorker: Array<{ workerId: string; marker: string }> = [];
    const terminated: TerminateReason[] = [];
    let slowSettled = false;
    let overlappedInOldWorker = false;
    let firstWorkerId = '';

    const spawnWorker = async (workerId: string) => {
      if (!firstWorkerId) firstWorkerId = workerId;
      setTimeout(() => {
        void startLoop(workerId, async (env) => {
          const marker = JSON.parse(env.payload).marker as string;
          ranByWorker.push({ workerId, marker });

          if (marker === 'slow') {
            await new Promise((resolve) => setTimeout(resolve, 400));
            slowSettled = true;

            return 'ok';
          }

          if (workerId === firstWorkerId && !slowSettled) overlappedInOldWorker = true;

          return 'ok';
        }, { passTimeoutMs: 90, idleTimeoutMs: 500, onTerminate: (reason) => terminated.push(reason) });
      }, 10);

      return true;
    };

    const submit = (marker: string) => submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: JSON.stringify({ marker }), home: os.tmpdir() },
      { spawnWorker, ackTimeoutMs: 4_000, isWorkerGone: () => inspectLatestGeneration(dir)?.stop?.reason === 'pass-timeout' },
    );

    expect(await submit('slow')).toBe('worker');
    await waitUntil(() => ranByWorker.some((r) => r.marker === 'slow'), 2000, 'slow pass started');

    const fastResults = await Promise.all([submit('fast-1'), submit('fast-2')]);
    expect(fastResults).toEqual(['worker', 'worker']);
    await waitUntil(() => ranByWorker.filter((r) => r.marker.startsWith('fast-')).length === 2, 3000, 'fast envelopes handled by successor');

    expect(terminated).toEqual(['pass-timeout']);
    expect(overlappedInOldWorker).toBe(false);
    // Old worker never ran fast-1 or fast-2; successor generation ran them and never replayed slow.
    expect(ranByWorker.filter((r) => r.workerId === firstWorkerId).map((r) => r.marker)).toEqual(['slow']);
    expect(ranByWorker.filter((r) => r.workerId !== firstWorkerId).map((r) => r.marker).sort()).toEqual(['fast-1', 'fast-2']);
    expect(inspectLatestGeneration(dir)?.generation).toBe(2);
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
  });

  it('lets a late ready claim defeat revocation and fences a late worker after revocation wins', async () => {
    const stale = Date.now() - 10_000;
    seedTicket(dir, 1, 'late', { createdAt: stale, starterDeadlineAt: stale });
    const origLink = fs.linkSync;
    const seen: string[] = [];
    let interleaved = false;

    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (!interleaved && String(to).endsWith('gen-1.decision.json')) {
        interleaved = true;
        void startLoop('late', async (envelope) => { seen.push(envelope.payload); });
      }

      return origLink(from, to);
    });

    const { spawnWorker, started } = spawnerFor(async (envelope) => { seen.push(envelope.payload); });
    const submit = (payload: string) => submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload, home: dir },
      { spawnWorker },
    );

    expect(await submit('ready won')).toBe('worker');
    expect(interleaved).toBe(true);
    expect(started).toHaveLength(0);
    expect(inspectLatestGeneration(dir)?.ready?.workerId).toBe('late');
    await waitUntil(() => inspectLatestGeneration(dir)?.stop?.reason === 'idle');

    seedTicket(dir, 2, 'too-late', { createdAt: stale, starterDeadlineAt: stale });
    expect(await submit('revocation won')).toBe('worker');
    await startLoop('too-late', async () => { throw new Error('revoked worker ran'); });
    expect(inspectLatestGeneration(dir)?.generation).toBe(3);
    expect(seen).toEqual(['ready won', 'revocation won']);
  });

  it('leaves an unreadable oldest envelope pending without starving a readable event', async () => {
    seedTicket(dir, 1, 'worker');
    const file = path.join(dir, 'pending', `${crypto.randomUUID()}.json`);
    fs.writeFileSync(file, '{}');
    const past = new Date(Date.now() - 1_000);
    fs.utimesSync(file, past, past);
    const open = fs.openSync;
    let attempts = 0;
    vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (target === file) {
        attempts += 1;
        if (attempts > 20) throw new Error('busy loop');
        throw Object.assign(new Error('locked'), { code: 'EPERM' });
      }

      return open(target, flags, mode);
    });
    const seen: string[] = [];
    void startLoop('worker', async (envelope) => { seen.push(envelope.payload); });
    const result = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'readable', home: dir },
      { spawnWorker: async () => true, ackTimeoutMs: 400 },
    );

    expect(result).toBe('worker');
    expect(seen).toEqual(['readable']);
    expect(attempts).toBe(1);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('recovers the staged payload after worker death before the handler starts', async () => {
    seedTicket(dir, 1, 'staging');
    const id = crypto.randomUUID();
    const file = `${id}.json`;
    const staged = path.join(dir, 'inflight', file);
    fs.writeFileSync(path.join(dir, 'pending', file), JSON.stringify({
      protocol: BG_WORKER_PROTOCOL, dispatchId: id, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'restore', home: dir, submittedAt: Date.now(),
    }));
    await runBgWorker({ dir, workerId: 'staging', passTimeoutMs: 40 }, {
      runEvent: () => new Promise(() => {}),
    });
    expect(fs.existsSync(staged)).toBe(true);
    seedReady(dir, 1, 'staging', deadPid());
    const seen: string[] = [];
    const { spawnWorker } = spawnerFor(async (envelope) => { seen.push(envelope.payload); });
    expect(await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'new', home: dir },
      { spawnWorker },
    )).toBe('worker');
    expect(seen.sort()).toEqual(['new', 'restore']);
    expect(fs.readdirSync(path.join(dir, 'inflight'))).toEqual([]);
  });

  it('retries a locked inflight commit without blocking healthy events and runs it once after unlock', async () => {
    seedTicket(dir, 1, 'w-commit');
    const inflightDir = path.join(dir, 'inflight');
    const pendingDir = path.join(dir, 'pending');
    let lockA = true;
    let captureA = true;
    let targetA = '';
    const origRename = fs.renameSync;
    const origUnlink = fs.unlinkSync;

    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (captureA && path.resolve(path.dirname(String(from))) === path.resolve(pendingDir) && path.resolve(path.dirname(String(to))) === path.resolve(inflightDir)) {
        captureA = false;
        targetA = String(to);
      }

      return origRename(from, to);
    });

    vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (lockA && targetA !== '' && path.resolve(String(target)) === path.resolve(targetA)) {
        throw Object.assign(new Error('locked by scanner'), { code: 'EPERM' });
      }

      return origUnlink(target);
    });

    const seen: string[] = [];
    void startLoop('w-commit', async (envelope) => { seen.push(envelope.payload); }, { idleTimeoutMs: 5_000 });

    const submit = (tag: string) => submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: tag, home: os.tmpdir() },
      { spawnWorker: async () => true, ackTimeoutMs: 2_000 },
    );

    expect(await submit('staged-a')).toBe('worker');
    await waitUntil(() => targetA !== '' && fs.existsSync(targetA), 2_000, 'A staged in inflight');
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(await submit('normal-b')).toBe('worker');
    await waitUntil(() => seen.includes('normal-b'), 2_000, 'healthy event B runs while A commit unlink is EPERM-locked');
    expect(seen).not.toContain('staged-a');
    expect(fs.existsSync(targetA)).toBe(true);

    lockA = false;
    await waitUntil(() => seen.includes('staged-a'), 3_000, 'staged event A runs once after inflight lock release');
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(seen.filter((x) => x === 'staged-a')).toHaveLength(1);
    expect(seen.filter((x) => x === 'normal-b')).toHaveLength(1);
    expect(fs.readdirSync(inflightDir)).toEqual([]);
    expect(fs.readdirSync(pendingDir)).toEqual([]);
  });

  it('hands off a persistently locked staged commit after bounded deferral without replaying committed work', async () => {
    seedTicket(dir, 1, 'w-bounded');
    const inflightDir = path.join(dir, 'inflight');
    const pendingDir = path.join(dir, 'pending');
    let lockA = true;
    let captureA = true;
    let targetA = '';
    const origRename = fs.renameSync;
    const origUnlink = fs.unlinkSync;

    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (captureA && path.resolve(path.dirname(String(from))) === path.resolve(pendingDir) && path.resolve(path.dirname(String(to))) === path.resolve(inflightDir)) {
        captureA = false;
        targetA = String(to);
      }

      return origRename(from, to);
    });

    vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (lockA && targetA !== '' && path.resolve(String(target)) === path.resolve(targetA)) {
        throw Object.assign(new Error('persistent lock'), { code: 'EPERM' });
      }

      return origUnlink(target);
    });

    const seen: string[] = [];
    const firstLoop = startLoop('w-bounded', async (envelope) => { seen.push(envelope.payload); }, { idleTimeoutMs: 5_000, deferTimeoutMs: 350 });

    const submit = (tag: string) => submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: tag, home: os.tmpdir() },
      { spawnWorker: async () => true, ackTimeoutMs: 2_000 },
    );

    const tStuckStart = Date.now();
    expect(await submit('stuck-a')).toBe('worker');
    await waitUntil(() => targetA !== '' && fs.existsSync(targetA), 2_000);
    expect(await submit('ok-b')).toBe('worker');
    await waitUntil(() => seen.includes('ok-b'), 2_000, 'healthy event B runs while A is persistently locked');
    await firstLoop;

    expect(Date.now() - tStuckStart).toBeLessThan(2_500);
    expect(inspectLatestGeneration(dir)?.generation).toBe(1);
    expect(inspectLatestGeneration(dir)?.stop?.reason).toBe('pass-timeout');
    expect(seen).not.toContain('stuck-a');
    expect(fs.readdirSync(inflightDir)).toEqual([path.basename(targetA)]);

    lockA = false;
    seedTicket(dir, 2, 'w-next');
    void startLoop('w-next', async (envelope) => { seen.push(envelope.payload); }, { idleTimeoutMs: 5_000 });

    await waitUntil(() => seen.includes('stuck-a'), 4_000, 'successor recovers and runs A once');
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(seen.filter((x) => x === 'stuck-a')).toHaveLength(1);
    expect(seen.filter((x) => x === 'ok-b')).toHaveLength(1);
    expect(fs.readdirSync(inflightDir)).toEqual([]);
    expect(fs.readdirSync(pendingDir)).toEqual([]);
  });

  it('retries recoverInflight rename EPERM until unlocked without blocking normal events', async () => {
    seedTicket(dir, 1, 'w-dead');
    seedReady(dir, 1, 'w-dead', deadPid());
    seedTicket(dir, 2, 'w-recover');
    const inflightDir = path.join(dir, 'inflight');
    const pendingDir = path.join(dir, 'pending');
    const idC = crypto.randomUUID();
    const orphanFile = path.join(inflightDir, idC + '.json');
    fs.writeFileSync(orphanFile, JSON.stringify({
      protocol: BG_WORKER_PROTOCOL, dispatchId: idC, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'orphan-c', home: os.tmpdir(), submittedAt: Date.now(),
    }));

    let lockRename = true;
    const origRename = fs.renameSync;

    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (lockRename && path.resolve(String(from)) === path.resolve(orphanFile) && path.resolve(path.dirname(String(to))) === path.resolve(pendingDir)) {
        throw Object.assign(new Error('rename locked'), { code: 'EPERM' });
      }

      return origRename(from, to);
    });

    const seen: string[] = [];
    void startLoop('w-recover', async (envelope) => { seen.push(envelope.payload); }, { idleTimeoutMs: 5_000 });

    expect(await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'healthy-d', home: os.tmpdir() },
      { spawnWorker: async () => true, ackTimeoutMs: 2_000 },
    )).toBe('worker');
    await waitUntil(() => seen.includes('healthy-d'), 2_000, 'healthy event D runs while orphan inflight rename is EPERM-locked');
    expect(fs.existsSync(orphanFile)).toBe(true);
    expect(seen).not.toContain('orphan-c');

    lockRename = false;
    await waitUntil(() => seen.includes('orphan-c'), 3_000, 'orphan inflight payload is recovered and runs once after rename unlocks');
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(seen.filter((x) => x === 'orphan-c')).toHaveLength(1);
    expect(seen.filter((x) => x === 'healthy-d')).toHaveLength(1);
    expect(fs.readdirSync(inflightDir)).toEqual([]);
    expect(fs.readdirSync(pendingDir)).toEqual([]);
  });

  it('recovers a locked inflight orphan ahead of continuous pending load', async () => {
    seedTicket(dir, 1, 'w-dead-load');
    seedReady(dir, 1, 'w-dead-load', deadPid());
    seedTicket(dir, 2, 'w-load');
    const inflightDir = path.join(dir, 'inflight');
    const pendingDir = path.join(dir, 'pending');
    const tmpDir = path.join(dir, 'tmp');
    const idOrphan = crypto.randomUUID();
    const orphanFile = path.join(inflightDir, idOrphan + '.json');
    fs.writeFileSync(orphanFile, JSON.stringify({
      protocol: BG_WORKER_PROTOCOL, dispatchId: idOrphan, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'orphan-under-load', home: os.tmpdir(), submittedAt: Date.now(),
    }));

    let lockRename = true;
    let unlockedAt = 0;
    let recoveryAttemptsUnderLoad = 0;
    const origRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      const isOrphanRecovery = path.resolve(String(from)) === path.resolve(orphanFile) && path.resolve(path.dirname(String(to))) === path.resolve(pendingDir);

      if (isOrphanRecovery && lockRename) {
        throw Object.assign(new Error('orphan rename locked'), { code: 'EPERM' });
      }

      if (isOrphanRecovery && unlockedAt !== 0) {
        expect(fs.readdirSync(pendingDir).length).toBeGreaterThan(0);
        recoveryAttemptsUnderLoad += 1;
      }

      return origRename(from, to);
    });

    const seen: string[] = [];
    void startLoop('w-load', async (envelope) => {
      if (envelope.payload.startsWith('load-')) await new Promise((resolve) => setTimeout(resolve, 15));
      seen.push(envelope.payload);
    }, { idleTimeoutMs: 5_000 });

    let produced = 0;
    const releaseAt = Date.now() + 150;
    const stopProducingAt = Date.now() + 3_000;
    while (Date.now() < stopProducingAt) {
      if (lockRename && Date.now() >= releaseAt) {
        lockRename = false;
        unlockedAt = Date.now();
      }

      if (unlockedAt !== 0 && recoveryAttemptsUnderLoad > 0) break;

      const id = crypto.randomUUID();
      const tmpFile = path.join(tmpDir, 'p-' + id + '.json');
      fs.writeFileSync(tmpFile, JSON.stringify({
        protocol: BG_WORKER_PROTOCOL, dispatchId: id, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'load-' + produced, home: os.tmpdir(), submittedAt: Date.now(),
      }));
      fs.renameSync(tmpFile, path.join(pendingDir, id + '.json'));
      produced += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    lockRename = false;

    expect(unlockedAt).toBeGreaterThan(0);
    expect(produced).toBeGreaterThan(10);
    expect(recoveryAttemptsUnderLoad).toBeGreaterThan(0);
    await waitUntil(() => seen.includes('orphan-under-load') && seen.length === produced + 1, 15_000, 'all continuous-load envelopes plus the orphan run once');
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(seen).toHaveLength(produced + 1);
    expect(seen.filter((x) => x === 'orphan-under-load')).toHaveLength(1);
    expect(fs.readdirSync(inflightDir)).toEqual([]);
    expect(fs.readdirSync(pendingDir)).toEqual([]);
  });

  it('does not idle-exit while an inflight orphan recovery is cooling down with a 50ms idle timeout', async () => {
    seedTicket(dir, 1, 'w-dead-idle');
    seedReady(dir, 1, 'w-dead-idle', deadPid());
    seedTicket(dir, 2, 'w-short-idle');
    const inflightDir = path.join(dir, 'inflight');
    const pendingDir = path.join(dir, 'pending');
    const idOrphan = crypto.randomUUID();
    const orphanFile = path.join(inflightDir, idOrphan + '.json');
    fs.writeFileSync(orphanFile, JSON.stringify({
      protocol: BG_WORKER_PROTOCOL, dispatchId: idOrphan, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'short-idle-orphan', home: os.tmpdir(), submittedAt: Date.now(),
    }));

    let lockRename = true;
    const origRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (lockRename && path.resolve(String(from)) === path.resolve(orphanFile) && path.resolve(path.dirname(String(to))) === path.resolve(pendingDir)) {
        throw Object.assign(new Error('rename cooling down'), { code: 'EPERM' });
      }

      return origRename(from, to);
    });

    const seen: string[] = [];
    void startLoop('w-short-idle', async (envelope) => { seen.push(envelope.payload); }, { idleTimeoutMs: 50 });

    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(inspectLatestGeneration(dir)?.stop).toBeNull();
    expect(fs.existsSync(orphanFile)).toBe(true);

    lockRename = false;
    await waitUntil(() => seen.includes('short-idle-orphan'), 2_000, 'orphan recovered after short-idle window once unlocked');
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(seen.filter((x) => x === 'short-idle-orphan')).toHaveLength(1);
    expect(fs.readdirSync(inflightDir)).toEqual([]);
    expect(fs.readdirSync(pendingDir)).toEqual([]);
  });

  it('terminates with an independent bounded timeout when an inflight orphan recovery never unlocks', async () => {
    seedTicket(dir, 1, 'w-bounded-rec');
    const inflightDir = path.join(dir, 'inflight');
    const pendingDir = path.join(dir, 'pending');
    const idOrphan = crypto.randomUUID();
    const orphanFile = path.join(inflightDir, idOrphan + '.json');
    fs.writeFileSync(orphanFile, JSON.stringify({
      protocol: BG_WORKER_PROTOCOL, dispatchId: idOrphan, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'never-unlocked-orphan', home: os.tmpdir(), submittedAt: Date.now(),
    }));

    let lockRename = true;
    const origRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (lockRename && path.resolve(String(from)) === path.resolve(orphanFile) && path.resolve(path.dirname(String(to))) === path.resolve(pendingDir)) {
        throw Object.assign(new Error('permanent orphan lock'), { code: 'EPERM' });
      }

      return origRename(from, to);
    });

    const seen: string[] = [];
    const t0 = Date.now();
    const loopPromise = startLoop('w-bounded-rec', async (envelope) => { seen.push(envelope.payload); }, { idleTimeoutMs: 30, recoveryTimeoutMs: 250 });
    await loopPromise;

    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(inspectLatestGeneration(dir)?.stop?.reason).toBe('pass-timeout');
    expect(seen).toEqual([]);
    expect(fs.existsSync(orphanFile)).toBe(true);

    lockRename = false;
    seedTicket(dir, 2, 'w-rec-next');
    void startLoop('w-rec-next', async (envelope) => { seen.push(envelope.payload); }, { idleTimeoutMs: 5_000 });
    await waitUntil(() => seen.includes('never-unlocked-orphan'), 4_000, 'successor recovers handed-off orphan once');
    expect(seen.filter((x) => x === 'never-unlocked-orphan')).toHaveLength(1);
  });

  it('makes a final recovery attempt past the recovery deadline before exiting when an orphan unlocks during another pass', async () => {
    seedTicket(dir, 1, 'w-budget-deadline');
    const inflightDir = path.join(dir, 'inflight');
    const pendingDir = path.join(dir, 'pending');
    const tmpDir = path.join(dir, 'tmp');
    const idOrphan = crypto.randomUUID();
    const idB = crypto.randomUUID();
    const orphanFile = path.join(inflightDir, idOrphan + '.json');
    fs.writeFileSync(orphanFile, JSON.stringify({
      protocol: BG_WORKER_PROTOCOL, dispatchId: idOrphan, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'orphan-late-unlock', home: os.tmpdir(), submittedAt: Date.now(),
    }));
    const bTmp = path.join(tmpDir, 'b-' + idB + '.json');
    fs.writeFileSync(bTmp, JSON.stringify({
      protocol: BG_WORKER_PROTOCOL, dispatchId: idB, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'B-runs-100ms', home: os.tmpdir(), submittedAt: Date.now(),
    }));
    fs.renameSync(bTmp, path.join(pendingDir, idB + '.json'));

    let lockRename = true;
    const origRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (lockRename && path.resolve(String(from)) === path.resolve(orphanFile) && path.resolve(path.dirname(String(to))) === path.resolve(pendingDir)) {
        throw Object.assign(new Error('orphan locked at startup'), { code: 'EPERM' });
      }

      return origRename(from, to);
    });

    const seen: string[] = [];
    const loopPromise = startLoop('w-budget-deadline', async (envelope) => {
      if (envelope.payload === 'B-runs-100ms') {
        await new Promise((resolve) => setTimeout(resolve, 60));
        lockRename = false;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      seen.push(envelope.payload);
    }, { idleTimeoutMs: 200, recoveryTimeoutMs: 50 });

    await loopPromise;

    expect(inspectLatestGeneration(dir)?.stop?.reason).toBe('idle');
    expect(seen).toEqual(['B-runs-100ms', 'orphan-late-unlock']);
    expect(seen.filter((x) => x === 'orphan-late-unlock')).toHaveLength(1);
    expect(fs.readdirSync(inflightDir)).toEqual([]);
    expect(fs.readdirSync(pendingDir)).toEqual([]);
  });

  it('never loses an envelope submitted around the idle-exit boundary', async () => {
    const seen: string[] = [];
    const { spawnWorker, started } = spawnerFor(async (env) => {
      seen.push(env.payload);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }, { idleTimeoutMs: 100 });

    const submit = (tag: string) => submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: tag, home: os.tmpdir() },
      { spawnWorker, ackTimeoutMs: 4_000 },
    );

    const first = await submit('t-0');
    await new Promise((resolve) => setTimeout(resolve, 85));
    const batch = await Promise.all([submit('t-85'), submit('t-86'), submit('t-87')]);
    const afterExit = await submit('t-late');

    expect([first, ...batch, afterExit].every((r) => r === 'worker')).toBe(true);
    await waitUntil(() => seen.length === 5, 3000, 'all 5 boundary envelopes executed');
    expect(seen.sort()).toEqual(['t-0', 't-85', 't-86', 't-87', 't-late'].sort());
    expect(started.length).toBeLessThanOrEqual(3);
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
  });

  it('drops malformed or wrong-protocol envelopes without crashing and continues handling valid work', async () => {
    seedTicket(dir, 1, 'w-validate');
    const bad1 = `${crypto.randomUUID()}.json`;
    const bad2 = `${crypto.randomUUID()}.json`;
    fs.writeFileSync(path.join(dir, 'pending', bad1), JSON.stringify({ protocol: 99, dispatchId: bad1.replace('.json', '') }));
    fs.writeFileSync(path.join(dir, 'pending', bad2), 'not-json{');

    const seen: string[] = [];
    void startLoop('w-validate', async (env) => {
      seen.push(env.payload);

      if (seen.length === 1) throw new Error('handler failure for first item');
    }, { idleTimeoutMs: 600 });

    const results = await Promise.all([
      submitBackgroundToWorker({ dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'good-1', home: os.tmpdir() }, { spawnWorker: async () => true }),
      submitBackgroundToWorker({ dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'good-2', home: os.tmpdir() }, { spawnWorker: async () => true }),
    ]);

    expect(results).toEqual(['worker', 'worker']);
    await waitUntil(() => seen.length === 2, 3000, '2 valid envelopes handled despite bad files and throw');
    expect(seen.sort()).toEqual(['good-1', 'good-2']);
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
  });

  it('falls back immediately before publishing when envelope bytes or pending queue limits are exceeded', async () => {
    const spawnWorker = vi.fn(async () => true);
    const tooBig = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'x'.repeat(2048), home: os.tmpdir() },
      { spawnWorker, maxEnvelopeBytes: 512 },
    );
    expect(tooBig).toBe('fallback');
    expect(spawnWorker).not.toHaveBeenCalled();

    fs.mkdirSync(path.join(dir, 'pending'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pending', `${crypto.randomUUID()}.json`), '{}');
    fs.writeFileSync(path.join(dir, 'pending', `${crypto.randomUUID()}.json`), '{}');
    const queueFull = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'ok', home: os.tmpdir() },
      { spawnWorker, maxPendingItems: 2 },
    );
    expect(queueFull).toBe('fallback');
    expect(spawnWorker).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(dir, 'pending'))).toHaveLength(2);
  });

  it('sweeps abandoned pending and tmp files across inactive sibling keys without touching active sibling queues', async () => {
    const base = path.join(dir, 'base');
    const selfKey = path.join(base, 'key-self');
    const deadKey = path.join(base, 'key-dead');
    const liveKey = path.join(base, 'key-live');
    seedTicket(selfKey, 1, 'w-self');
    seedTicket(deadKey, 1, 'w-dead', { starterPid: deadPid() });
    seedReady(deadKey, 1, 'w-dead', deadPid());
    seedTicket(liveKey, 1, 'w-live');
    seedReady(liveKey, 1, 'w-live', process.pid);

    const oldPending = path.join(deadKey, 'pending', `${crypto.randomUUID()}.json`);
    const oldTmp = path.join(deadKey, 'tmp', 'stale.tmp');
    const oldInflight = path.join(deadKey, 'inflight', `${crypto.randomUUID()}.json`);
    const livePending = path.join(liveKey, 'pending', `${crypto.randomUUID()}.json`);
    fs.writeFileSync(oldPending, '{}');
    fs.writeFileSync(oldTmp, '{}');
    fs.writeFileSync(oldInflight, '{}');
    fs.writeFileSync(livePending, '{}');
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(oldPending, past, past);
    fs.utimesSync(oldTmp, past, past);
    fs.utimesSync(oldInflight, past, past);
    fs.utimesSync(livePending, past, past);

    const loop = startLoop('w-self', async () => {}, {
      dir: selfKey,
      idleTimeoutMs: 80,
      sweepBaseDir: base,
      abandonedPendingTtlMs: 1_000,
      tmpTtlMs: 1_000,
    });
    await loop;

    expect(fs.existsSync(oldPending)).toBe(false);
    expect(fs.existsSync(oldTmp)).toBe(false);
    expect(fs.existsSync(oldInflight)).toBe(false);
    expect(fs.existsSync(livePending)).toBe(true);
  });

  it('derives isolated worker directories per tool, session, scope, cwd, and install, rejecting missing identity', () => {
    const cwd = fs.realpathSync(dir);
    const base = { scopeKey: 'scope-1', tool: 'codex', sessionId: 'sess-1', cwd, home: os.tmpdir(), installKey: 'inst-1' };
    const canonical = computeBgWorkerDir(base);

    expect(canonical).toBeTruthy();
    expect(computeBgWorkerDir({ ...base, tool: 'pi' })).not.toBe(canonical);
    expect(computeBgWorkerDir({ ...base, home: dir })).not.toBe(canonical);
    expect(computeBgWorkerDir({ ...base, sessionId: 'sess-2' })).not.toBe(canonical);
    expect(computeBgWorkerDir({ ...base, scopeKey: 'scope-2' })).not.toBe(canonical);
    expect(computeBgWorkerDir({ ...base, installKey: 'inst-2' })).not.toBe(canonical);
    expect(computeBgWorkerDir({ ...base, cwd: os.tmpdir() })).not.toBe(canonical);
    expect(computeBgWorkerDir({ ...base, sessionId: '' })).toBeNull();
    expect(computeBgWorkerDir({ ...base, installKey: '' })).toBeNull();
    expect(computeBgWorkerDir({ ...base, cwd: path.join(dir, 'does-not-exist') })).toBeNull();
  });
});
