import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { signalPid } from '@teamai/shared/process-group';

const { mockSpawn, mockDispatcher } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockDispatcher: {
    hasBackground: vi.fn((_event: string, _matcher: string) => true),
    dispatch: vi.fn(async (_event: string, _matcher: string, _stdin: Record<string, unknown>, _tool: string, _mode: string): Promise<{ errors: never[]; output: string | null }> => ({ errors: [], output: null })),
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

const { hookDispatchCli } = await import('../hook-dispatch-cli.js');
const {
  BgWorkerEnvelopeSchema,
  computeBgWorkerDir,
  runBgWorker,
  submitBackgroundToWorker,
} = await import('../hook-bg-worker.js');
const { log } = await import('@teamai/shared/log');

type Envelope = import('../hook-bg-worker.js').BgWorkerEnvelope;

function fakePowerShell(code: number | null, onLaunch?: () => void) {
  const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  let scheduled = false;
  const fire = (event: string, arg: unknown) => handlers.get(event)?.forEach((cb) => cb(arg));
  const stream = { on: () => stream };

  return {
    stdout: stream,
    stderr: stream,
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

function readStateFile(dir: string): { phase: string; workerId: string; generation: number; workerPid?: number } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  } catch {
    return null;
  }
}

function deadPid(): number {
  for (let pid = 3_500_000; pid < 3_600_000; pid += 1) {
    if (signalPid(pid, 0) === 'gone') return pid;
  }
  throw new Error('No unused pid found');
}

function makeQueueEnvelope(dir: string, marker: string): Envelope {
  const parsed = BgWorkerEnvelopeSchema.parse({
    protocol: 1,
    dispatchId: crypto.randomUUID(),
    event: 'post-tool-use',
    tool: 'codex',
    matcher: '*',
    payload: JSON.stringify({ session_id: 's-q', cwd: dir, marker }),
    home: os.tmpdir(),
    submittedAt: Date.now(),
  });
  return parsed;
}

describe('Windows post-tool-use background worker reuse (regression)', () => {
  let root: string;
  let home: string;
  let project: string;
  let previousCwd: string;
  const runningWorkers: Promise<void>[] = [];
  const workerDirs: string[] = [];

  beforeEach(() => {
    previousCwd = process.cwd();
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-bg-worker-')));
    home = path.join(root, 'home');
    project = path.join(root, 'project');
    const teamRepo = path.join(home, '.teamai', 'team-repo');
    fs.mkdirSync(teamRepo, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    writeTeamConfig(teamRepo, home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('TEAMAI_BG_WORKER_IDLE_MS', '2000');
    vi.stubEnv('TEAMAI_WORKFLOW_ATTEMPT', '');
    vi.stubEnv('TEAMAI_EPHEMERAL_CONFIG', '');
    vi.stubEnv('TEAMAI_LAUNCHED_BY', '');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(log, 'debug').mockImplementation(() => {});
    mockDispatcher.hasBackground.mockReset().mockImplementation((_event: string, matcher: string) => matcher === '*');
    mockDispatcher.dispatch.mockReset().mockResolvedValue({ errors: [], output: null });
    workerDirs.length = 0;
    installMockSpawn(runningWorkers, {}, workerDirs);
  });

  function writeTeamConfig(teamRepo: string, homeDir: string) {
    fs.mkdirSync(teamRepo, { recursive: true });
    fs.writeFileSync(path.join(teamRepo, 'teamai.yaml'), 'team: test\nrepo: https://example.com/team.git\nprovider: git\n');
    fs.mkdirSync(path.join(homeDir, '.teamai'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.teamai', 'config.yaml'), [
      'repo:', `  localPath: ${teamRepo.replace(/\\/g, '/')}`, '  remote: https://example.com/team.git', 'username: tester', 'scope: user', '',
    ].join('\n'));
  }

  function installMockSpawn(workers: Promise<void>[], options: { wmiRefusesWorker?: () => boolean } = {}, dirs: string[] = workerDirs) {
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

  async function dispatchOne(tool: string, sessionId: string, command: string, cwd = project, matcher = '*') {
    const stdinFile = writePayload(root, `stdin-${tool}-${crypto.randomUUID()}.json`, {
      session_id: sessionId,
      cwd,
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      tool_response: 'ok',
    });
    await hookDispatchCli('post-tool-use', tool, matcher, { stdinFile });
  }

  afterEach(async () => {
    for (const dir of workerDirs) {
      const state = readStateFile(dir) as ({ phase: string } & Record<string, unknown>) | null;
      if (state && state.phase === 'ready') {
        fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...state, phase: 'stopping', updatedAt: Date.now() }));
      }
    }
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

    const statePath = mockSpawn.mock.calls.map(([, argv]) => String(argv.at(-1))).map((script) => /--bg-worker\s+"?([^"'\s]+)"?/.exec(script)?.[1]).find((d): d is string => !!d);
    expect(statePath).toBeTruthy();
    const dir = statePath as string;
    await Promise.allSettled(runningWorkers);
    process.chdir(previousCwd);
    const firstState = readStateFile(dir);
    expect(firstState?.phase).toBe('stopping');
    expect(firstState?.generation).toBe(1);

    await dispatchOne('codex', 'sess-idle', 'three');
    await waitUntil(() => mockDispatcher.dispatch.mock.calls.filter(([, , , , mode]) => mode === 'background').length === 3, 3000, 'post-idle cold start run');
    await waitUntil(() => readStateFile(dir)?.phase === 'ready' && readStateFile(dir)?.generation === 2, 2000, 'generation 2 ready');
    expect(readStateFile(dir)?.generation).toBe(2);
    expect(psCalls()).toHaveLength(2);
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
    await Promise.allSettled(loops.splice(0));
    process.chdir(previousCwd);
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function startLoop(workerId: string, runEvent: (e: Envelope) => Promise<void>, extra: { idleTimeoutMs?: number; passTimeoutMs?: number } = {}) {
    const p = runBgWorker({
      dir,
      workerId,
      idleTimeoutMs: extra.idleTimeoutMs ?? 200,
      passTimeoutMs: extra.passTimeoutMs ?? 5_000,
      pollMs: 10,
      heartbeatMs: 100,
    }, { runEvent }).catch(() => {});
    loops.push(p);
    return p;
  }

  function spawnerFor(runEvent: (e: Envelope) => Promise<void>, extra: { idleTimeoutMs?: number; passTimeoutMs?: number } = {}) {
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

  it('returns fallback and cleans pending when spawnWorker reports failure', async () => {
    const result = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'spawn-fails', home: os.tmpdir() },
      { spawnWorker: async () => false, ackTimeoutMs: 500 },
    );

    expect(result).toBe('fallback');
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
    expect(readStateFile(dir)?.phase).toBe('stopping');
  });

  it('coalesces 8 concurrent cold-start submitters onto one worker and runs every envelope once', async () => {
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
    await waitUntil(() => readStateFile(dir)?.phase === 'stopping', 3000, 'idle exit to stopping');
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'claimed'))).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'processing'))).toEqual([]);
  });

  it('withdraws pending on ack timeout when never claimed so fallback never double-delivers', async () => {
    const result = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'never-claimed', home: os.tmpdir() },
      {
        spawnWorker: async () => true,
        ackTimeoutMs: 150,
        starterTimeoutMs: 10_000,
        pollMs: 15,
      },
    );

    expect(result).toBe('fallback');
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'claimed'))).toEqual([]);
  });

  it('treats an envelope claimed before withdrawal completes as handed off and never falls back', async () => {
    let claimedFile = '';
    const result = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: 'claimed-late', home: os.tmpdir() },
      {
        spawnWorker: async () => {
          setTimeout(() => {
            const names = fs.readdirSync(path.join(dir, 'pending'));
            if (names[0]) {
              claimedFile = path.join(dir, 'claimed', names[0]);
              fs.renameSync(path.join(dir, 'pending', names[0]), claimedFile);
            }
          }, 40);
          return true;
        },
        ackTimeoutMs: 60,
        starterTimeoutMs: 10_000,
        pollMs: 20,
      },
    );

    expect(result).toBe('worker');
    expect(claimedFile).not.toBe('');
    expect(fs.existsSync(claimedFile)).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
  });

  it('reclaims a dead holder lock, requeues unstarted claimed items, and never replays orphaned processing items', async () => {
    const stalePid = deadPid();
    const layoutDirs = ['pending', 'claimed', 'processing', 'tmp'];
    for (const sub of layoutDirs) fs.mkdirSync(path.join(dir, sub), { recursive: true });

    const statePath = path.join(dir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify({
      protocol: 1,
      phase: 'ready',
      workerId: 'dead-worker-id',
      generation: 4,
      starterPid: stalePid,
      starterToken: 'old-token',
      workerPid: stalePid,
      createdAt: Date.now() - 20_000,
      updatedAt: Date.now() - 10_000,
    }));

    const lockDir = path.join(dir, 'lock');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ token: 'stale-lock', pid: stalePid, createdAt: Date.now() - 5000 }));
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(lockDir, past, past);

    const claimedEnv = makeQueueEnvelope(dir, 'from-claimed');
    const processingEnv = makeQueueEnvelope(dir, 'from-processing');
    fs.writeFileSync(path.join(dir, 'claimed', `${claimedEnv.dispatchId}.json`), JSON.stringify(claimedEnv));
    fs.writeFileSync(path.join(dir, 'processing', `${processingEnv.dispatchId}.json`), JSON.stringify(processingEnv));

    const seen: string[] = [];
    const { spawnWorker } = spawnerFor(async (env) => { seen.push(env.payload); });

    const result = await submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: JSON.stringify({ marker: 'fresh' }), home: os.tmpdir() },
      { spawnWorker, ackTimeoutMs: 4_000 },
    );

    expect(result).toBe('worker');
    await waitUntil(() => seen.length === 2, 3000, 'claimed requeue + fresh run, no processing replay');
    const markers = seen.map((raw) => JSON.parse(raw).marker).sort();
    expect(markers).toEqual(['fresh', 'from-claimed']);

    await waitUntil(() => readStateFile(dir)?.phase === 'ready' && readStateFile(dir)?.generation === 5, 2000, 'generation 5 ready');
    expect(fs.existsSync(path.join(dir, 'lock'))).toBe(false);
    expect(fs.readdirSync(path.join(dir, 'processing'))).toEqual([]);
  });

  it('bounds a slow handler pass so later envelopes still run and worker stays ready', async () => {
    const completed: string[] = [];
    let slowFinished = false;
    const { spawnWorker } = spawnerFor(async (env) => {
      const marker = JSON.parse(env.payload).marker as string;
      if (marker === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, 600));
        slowFinished = true;
        return;
      }
      completed.push(marker);
    }, { passTimeoutMs: 100, idleTimeoutMs: 500 });

    const submit = (marker: string) => submitBackgroundToWorker(
      { dir, event: 'post-tool-use', tool: 'codex', matcher: '*', payload: JSON.stringify({ marker }), home: os.tmpdir() },
      { spawnWorker, ackTimeoutMs: 4_000 },
    );

    await submit('slow');
    await waitUntil(() => fs.readdirSync(path.join(dir, 'processing')).length === 1, 2000, 'slow pass started');
    const t0 = Date.now();
    await Promise.all([submit('fast-1'), submit('fast-2')]);
    await waitUntil(() => completed.length === 2, 400, 'fast envelopes completed despite slow pass');
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(550);
    expect(slowFinished).toBe(false);
    expect(readStateFile(dir)?.phase).toBe('ready');
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(fs.readdirSync(path.join(dir, 'pending'))).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'processing'))).toEqual([]);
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
    await waitUntil(() => fs.readdirSync(path.join(dir, 'claimed')).length === 0, 2000, 'claimed drained');
  });

  it('skips malformed or wrong-protocol envelopes without crashing and keeps handling valid work', async () => {
    for (const sub of ['pending', 'claimed', 'processing', 'tmp']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      protocol: 1,
      phase: 'starting',
      workerId: 'w-validate',
      generation: 1,
      starterPid: process.pid,
      starterToken: 'tok',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }));
    const bad1 = crypto.randomUUID() + '.json';
    const bad2 = crypto.randomUUID() + '.json';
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
    expect(fs.readdirSync(path.join(dir, 'processing'))).toEqual([]);
  });

  it('derives isolated worker directories per tool, session, scope, cwd, and install, rejecting missing identity', () => {
    const cwd = fs.realpathSync(dir);
    const base = { scopeKey: 'scope-1', tool: 'codex', sessionId: 'sess-1', cwd, home: os.tmpdir(), installKey: 'inst-1' };
    const canonical = computeBgWorkerDir(base);

    expect(canonical).toBeTruthy();
    expect(computeBgWorkerDir({ ...base, tool: 'pi' })).not.toBe(canonical);
    expect(computeBgWorkerDir({ ...base, sessionId: 'sess-2' })).not.toBe(canonical);
    expect(computeBgWorkerDir({ ...base, scopeKey: 'scope-2' })).not.toBe(canonical);
    expect(computeBgWorkerDir({ ...base, installKey: 'inst-2' })).not.toBe(canonical);
    expect(computeBgWorkerDir({ ...base, cwd: os.tmpdir() })).not.toBe(canonical);
    expect(computeBgWorkerDir({ ...base, sessionId: '' })).toBeNull();
    expect(computeBgWorkerDir({ ...base, installKey: '' })).toBeNull();
    expect(computeBgWorkerDir({ ...base, cwd: path.join(dir, 'does-not-exist') })).toBeNull();
  });
});
