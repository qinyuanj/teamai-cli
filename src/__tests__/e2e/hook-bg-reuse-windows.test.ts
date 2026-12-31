import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { signalPid } from '@teamai/shared/process-group';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../dist/index.js');

const ENTRY_TEMPLATE = "import fs from 'node:fs';\nimport path from 'node:path';\nimport childProcess from 'node:child_process';\nimport { syncBuiltinESMExports } from 'node:module';\nimport { pathToFileURL } from 'node:url';\n\nconst CFG = __CFG__;\nconst rawWrite = fs.writeFileSync.bind(fs);\nconst rawAppend = fs.appendFileSync.bind(fs);\n\nfor (const k of Object.keys(process.env)) {\n  if (k.startsWith('TEAMAI_') || k === 'CODEX_HOME' || k === 'CLAUDE_CONFIG_DIR' || k === 'PI_CODING_AGENT_DIR' || k === 'CURSOR_VERSION' || k === 'COPILOT_PROJECT_DIR' || k === 'GROK_HOOK_EVENT') {\n    delete process.env[k];\n  }\n}\nprocess.env.HOME = CFG.home;\nprocess.env.USERPROFILE = CFG.home;\nprocess.env.TMPDIR = CFG.tmpDir;\nprocess.env.TMP = CFG.tmpDir;\nprocess.env.TEMP = CFG.tmpDir;\nprocess.env.PATH = CFG.path;\nprocess.env.GIT_CONFIG_NOSYSTEM = '1';\nprocess.env.GIT_CONFIG_GLOBAL = path.join(CFG.home, '.gitconfig');\nprocess.env.TEAMAI_BG_WORKER_IDLE_MS = String(CFG.idleMs);\ndelete process.env.CI;\n\nfs.mkdirSync(CFG.traceDir, { recursive: true });\nconst argv = process.argv.slice(2);\nlet role = 'other';\nif (argv.includes('--bg-worker')) role = 'worker';\nelse if (argv.includes('--bg-only')) role = 'bg';\nelse if (argv[0] === 'hook-dispatch') role = 'fg';\n\nrawWrite(path.join(CFG.traceDir, 'proc-' + process.pid + '.json'), JSON.stringify({ pid: process.pid, ppid: process.ppid, role, startedAt: Date.now() }));\n\nconst origSpawn = childProcess.spawn;\nchildProcess.spawn = function patchedSpawn(command) {\n  const child = origSpawn.apply(this, arguments);\n  try {\n    const base = String(command || '').split(/[\\\\/]/).pop().toLowerCase();\n    const script = Array.isArray(arguments[1]) ? arguments[1].map(String).join(' ') : '';\n    let kind = base;\n    if (base === 'powershell.exe' || base === 'powershell') {\n      kind = script.includes('--bg-worker') ? 'powershell-worker' : script.includes('--bg-only') ? 'powershell-bg-only' : 'powershell-other';\n    }\n    rawAppend(path.join(CFG.traceDir, 'children-' + process.pid + '.jsonl'), JSON.stringify({ kind, pid: child.pid || 0 }) + '\\n');\n  } catch {}\n  return child;\n};\nsyncBuiltinESMExports();\n\nprocess.on('exit', () => {\n  try { rawWrite(path.join(CFG.traceDir, 'exit-' + process.pid + '.json'), JSON.stringify({ pid: process.pid, role, endedAt: Date.now() })); } catch {}\n});\n\nawait import(pathToFileURL(CFG.cliPath).href);";

interface World {
  root: string;
  home: string;
  project: string;
  tmpDir: string;
  traceDir: string;
  entryPath: string;
  idleMs: number;
}

const worlds: World[] = [];

function makeWorld(name: string, options: { idleMs?: number; userConfig?: boolean } = {}): World {
  const idleMs = options.idleMs ?? 1_500;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `teamai-bg-e2e-${name}-`)));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const tmpDir = path.join(root, 'tmp');
  const traceDir = path.join(root, 'trace');
  const teamRepo = path.join(home, '.teamai', 'team-repo');
  for (const dir of [project, tmpDir, traceDir]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(teamRepo, { recursive: true });
  fs.writeFileSync(path.join(home, '.gitconfig'), '[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n');
  fs.writeFileSync(path.join(teamRepo, 'teamai.yaml'), 'team: e2e\nrepo: https://example.com/team.git\nprovider: git\n');
  if (options.userConfig !== false) {
    fs.writeFileSync(path.join(home, '.teamai', 'config.yaml'), [
      'repo:', `  localPath: ${teamRepo.replace(/\\/g, '/')}`, '  remote: https://example.com/team.git', 'username: e2e', 'scope: user', '',
    ].join('\n'));
  }
  const entryPath = path.join(root, 'entry.mjs');
  const cfg = { home, tmpDir, traceDir, cliPath: CLI, idleMs, path: process.env.PATH ?? '' };
  fs.writeFileSync(entryPath, ENTRY_TEMPLATE.replace('__CFG__', JSON.stringify(cfg)), 'utf8');
  const world: World = { root, home, project, tmpDir, traceDir, entryPath, idleMs };
  worlds.push(world);
  return world;
}

function baseEnv(home: string, tmpDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    COMSPEC: process.env.COMSPEC ?? 'C:\\Windows\\System32\\cmd.exe',
    SystemDrive: process.env.SystemDrive ?? 'C:',
    PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
    HOME: home,
    USERPROFILE: home,
    TMP: tmpDir,
    TEMP: tmpDir,
    TMPDIR: tmpDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
  };
  return env;
}

function invoke(
  world: World,
  opts: { tool?: string; sessionId?: string; cwd?: string; matcher?: string; extra?: Record<string, unknown> },
): Promise<{ code: number | null; ms: number; stdout: string; stderr: string }> {
  const tool = opts.tool ?? 'codex';
  const args = [world.entryPath, 'hook-dispatch', 'post-tool-use', '--tool', tool];
  if (opts.matcher !== undefined) args.push('--matcher', opts.matcher);
  // Realistic Pi tool_execution_end payload from src/pi-hooks.ts omits hook_event_name, transcript_path, and tool_use_id.
  const basePayload: Record<string, unknown> = tool === 'pi'
    ? {
      cwd: opts.cwd ?? world.project,
      tool_name: 'bash',
      tool_input: { command: 'Get-Date' },
      tool_response: 'ok',
      tool_status: 'success',
    }
    : {
      cwd: opts.cwd ?? world.project,
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'Get-Date' },
      tool_response: 'ok',
    };
  if (opts.sessionId !== undefined) basePayload.session_id = opts.sessionId;
  const payload = { ...basePayload, ...opts.extra };
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: opts.cwd ?? world.project, env: baseEnv(world.home, world.tmpDir), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, ms: Date.now() - start, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

async function runWithConcurrency(count: number, limit: number, task: (i: number) => Promise<unknown>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, count) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= count) return;
      await task(i);
    }
  }));
}

function readJsonl(file: string): Array<Record<string, unknown>> {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).flatMap((l) => {
      try { return [JSON.parse(l) as Record<string, unknown>]; } catch { return []; }
    });
  } catch {
    return [];
  }
}

function toolUseEvents(world: World, sessionId: string, tool: string): Array<Record<string, unknown>> {
  return readJsonl(path.join(world.home, '.teamai', 'dashboard', 'events.jsonl'))
    .filter((e) => e.type === 'tool_use' && e.sessionId === sessionId && e.tool === tool);
}

function trace(world: World) {
  const files = fs.readdirSync(world.traceDir);
  const procs: Array<{ pid: number; role: string }> = [];
  const exits = new Set<number>();
  const psKinds: string[] = [];
  for (const name of files) {
    if (name.startsWith('proc-') && name.endsWith('.json')) {
      try { procs.push(JSON.parse(fs.readFileSync(path.join(world.traceDir, name), 'utf8'))); } catch {}
    } else if (name.startsWith('exit-') && name.endsWith('.json')) {
      try { exits.add((JSON.parse(fs.readFileSync(path.join(world.traceDir, name), 'utf8')) as { pid: number }).pid); } catch {}
    } else if (name.startsWith('children-') && name.endsWith('.jsonl')) {
      for (const row of readJsonl(path.join(world.traceDir, name))) {
        if (typeof row.kind === 'string' && row.kind.startsWith('powershell')) psKinds.push(row.kind);
      }
    }
  }
  return {
    fg: procs.filter((p) => p.role === 'fg').length,
    procs,
    workers: procs.filter((p) => p.role === 'worker'),
    workerCount: procs.filter((p) => p.role === 'worker').length,
    bgOnlyCount: procs.filter((p) => p.role === 'bg').length,
    psCount: psKinds.length,
    psBgOnlyCount: psKinds.filter((k) => k === 'powershell-bg-only').length,
    exits,
  };
}

async function waitUntil(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + label);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function isPidGone(pid: number): boolean {
  return signalPid(pid, 0) === 'gone';
}

async function waitWorkersGone(world: World, timeoutMs = 12_000): Promise<void> {
  await waitUntil(() => {
    const t = trace(world);
    const detached = t.procs.filter((p) => p.role === 'worker' || p.role === 'bg');
    return detached.every((p) => t.exits.has(p.pid) && isPidGone(p.pid));
  }, timeoutMs, 'all detached background processes exited');
}

afterEach(async () => {
  for (const world of worlds.splice(0)) {
    try { await waitWorkersGone(world, 10_000); } catch {}
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        fs.rmSync(world.root, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 9) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});

describe.runIf(process.platform === 'win32')('Windows background worker reuse (real CLI, WMI worker)', () => {
  it('reuses one worker for 8 serial codex calls, exits on idle, and cold-starts after idle', async () => {
    const world = makeWorld('serial', { idleMs: 1_400 });
    for (let i = 0; i < 8; i++) {
      const r = await invoke(world, { sessionId: 'e2e-serial' });
      expect(r.code, r.stderr).toBe(0);
    }
    await waitUntil(() => toolUseEvents(world, 'e2e-serial', 'codex').length >= 8, 20_000, '8 codex tool_use events');
    await waitUntil(() => { const t = trace(world); return t.fg === 8 && t.workerCount === 1 && t.bgOnlyCount === 0; }, 5_000, '8 fg / 1 worker / 0 bg-only');

    const after8 = trace(world);
    expect(after8.psCount).toBe(1);
    expect(after8.psBgOnlyCount).toBe(0);
    expect(toolUseEvents(world, 'e2e-serial', 'codex')).toHaveLength(8);

    await waitWorkersGone(world);
    expect(after8.workers.every((w) => isPidGone(w.pid))).toBe(true);

    const r9 = await invoke(world, { sessionId: 'e2e-serial' });
    expect(r9.code, r9.stderr).toBe(0);
    await waitUntil(() => toolUseEvents(world, 'e2e-serial', 'codex').length === 9, 20_000, '9th codex tool_use event');
    await waitUntil(() => trace(world).workerCount === 2, 5_000, 'second cold-start worker');
    await waitWorkersGone(world);

    const final = trace(world);
    expect(final.workerCount).toBe(2);
    expect(final.psCount).toBe(2);
    expect(final.bgOnlyCount).toBe(0);
    expect(toolUseEvents(world, 'e2e-serial', 'codex')).toHaveLength(9);
  }, 90_000);

  it('coalesces 3x8@concurrency-4 codex bursts into one worker with exact 24/24 attribution', async () => {
    const world = makeWorld('c4', { idleMs: 1_500 });
    for (let round = 0; round < 3; round++) {
      const codes: Array<number | null> = [];
      await runWithConcurrency(8, 4, async () => {
        const r = await invoke(world, { sessionId: 'e2e-c4' });
        codes.push(r.code);
      });
      expect(codes).toEqual(Array(8).fill(0));
      await waitUntil(() => toolUseEvents(world, 'e2e-c4', 'codex').length >= (round + 1) * 8, 25_000, 'round tool_use events');
    }
    await waitWorkersGone(world);
    await new Promise((resolve) => setTimeout(resolve, 400));

    const t = trace(world);
    expect(t.fg).toBe(24);
    expect(t.workerCount).toBe(1);
    expect(t.psCount).toBe(1);
    expect(t.bgOnlyCount).toBe(0);
    expect(t.psBgOnlyCount).toBe(0);
    const events = toolUseEvents(world, 'e2e-c4', 'codex');
    expect(events).toHaveLength(24);
  }, 90_000);

  it('records 4 concurrent skill reads and dedups skill usage to one', async () => {
    const world = makeWorld('skill', { idleMs: 1_500 });
    const skillDir = path.join(world.home, '.codex', 'skills', 'bench-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(skillPath, '---\nname: bench-skill\ndescription: Installed benchmark skill\n---\n# bench-skill\n');

    const results = await Promise.all([0, 1, 2, 3].map(() => invoke(world, {
      sessionId: 'e2e-skill',
      extra: {
        tool_name: 'read_file',
        tool_input: { path: skillPath },
        tool_response: '---\nname: bench-skill\ndescription: Installed benchmark skill\n---\n# bench-skill\n',
        turn_id: 'turn-skill-1',
      },
    })));
    for (const r of results) expect(r.code, r.stderr).toBe(0);

    await waitUntil(() => toolUseEvents(world, 'e2e-skill', 'codex').length >= 4, 25_000, '4 skill tool_use events');
    await waitWorkersGone(world);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const usageFiles = [path.join(world.home, '.teamai', 'user-usage.jsonl'), path.join(world.home, '.teamai', 'usage.jsonl')];
    const usage = usageFiles.filter((f) => fs.existsSync(f)).flatMap((f) => readJsonl(f));
    expect(toolUseEvents(world, 'e2e-skill', 'codex')).toHaveLength(4);
    expect(usage).toHaveLength(1);
    expect(usage[0]?.skill).toBe('bench-skill');
  }, 90_000);

  it('reuses pi on its own worker, isolates codex from pi, and keeps zero-work controls at zero spawns', async () => {
    const world = makeWorld('pi', { idleMs: 1_500 });
    for (let i = 0; i < 4; i++) {
      const r = await invoke(world, { tool: 'pi', sessionId: 'e2e-shared-sess' });
      expect(r.code, r.stderr).toBe(0);
    }
    await waitUntil(() => toolUseEvents(world, 'e2e-shared-sess', 'pi').length === 4, 20_000, '4 pi tool_use');
    await runWithConcurrency(4, 4, async () => {
      const r = await invoke(world, { tool: 'pi', sessionId: 'e2e-shared-sess' });
      expect(r.code, r.stderr).toBe(0);
    });
    await waitUntil(() => toolUseEvents(world, 'e2e-shared-sess', 'pi').length === 8, 20_000, '8 pi tool_use');

    for (let i = 0; i < 2; i++) {
      const r = await invoke(world, { tool: 'codex', sessionId: 'e2e-shared-sess' });
      expect(r.code, r.stderr).toBe(0);
    }
    await waitUntil(() => toolUseEvents(world, 'e2e-shared-sess', 'codex').length === 2, 20_000, '2 codex tool_use');
    await waitWorkersGone(world);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const t = trace(world);
    expect(t.workerCount).toBe(2);
    expect(t.bgOnlyCount).toBe(0);
    expect(toolUseEvents(world, 'e2e-shared-sess', 'pi')).toHaveLength(8);
    expect(toolUseEvents(world, 'e2e-shared-sess', 'codex')).toHaveLength(2);

    const w1 = makeWorld('zero-noscope', { userConfig: false });
    const plain = path.join(w1.root, 'plain');
    fs.mkdirSync(plain);
    for (let i = 0; i < 4; i++) expect((await invoke(w1, { sessionId: 'e2e-zero-a', cwd: plain })).code).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const t1 = trace(w1);
    expect(t1.psCount).toBe(0);
    expect(t1.workerCount).toBe(0);
    expect(t1.bgOnlyCount).toBe(0);

    const w2 = makeWorld('zero-matcher');
    for (let i = 0; i < 4; i++) expect((await invoke(w2, { sessionId: 'e2e-zero-b', matcher: 'Bash' })).code).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const t2 = trace(w2);
    expect(t2.psCount).toBe(0);
    expect(t2.workerCount).toBe(0);
    expect(t2.bgOnlyCount).toBe(0);

    // Missing trusted host session_id must fall back directly to single-shot --bg-only (0 workers).
    const w3 = makeWorld('no-sid');
    expect((await invoke(w3, { tool: 'codex' })).code).toBe(0);
    expect((await invoke(w3, { tool: 'pi' })).code).toBe(0);
    await waitUntil(() => {
      const t3 = trace(w3);
      return t3.bgOnlyCount === 2 && t3.procs.filter((p) => p.role === 'bg').every((p) => t3.exits.has(p.pid));
    }, 15_000, '2 single-shot --bg-only runs exited without host session_id');
    const t3 = trace(w3);
    expect(t3.workerCount).toBe(0);
    expect(t3.bgOnlyCount).toBe(2);
  }, 90_000);

  it('lets git worktree remove delete a linked worktree while a real worker process is idle', async () => {
    const world = makeWorld('worktree-lock', { idleMs: 5_000 });
    execFileSync('git', ['init', '-q'], { cwd: world.project, env: baseEnv(world.home, world.tmpDir) });
    execFileSync('git', ['-c', 'user.email=e2e@teamai.test', '-c', 'user.name=E2E', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: world.project, env: baseEnv(world.home, world.tmpDir) });
    const wtPath = path.join(world.root, 'linked-worktree');
    execFileSync('git', ['worktree', 'add', '-q', wtPath], { cwd: world.project, env: baseEnv(world.home, world.tmpDir) });

    const r = await invoke(world, { sessionId: 'e2e-wt', cwd: wtPath });
    expect(r.code, r.stderr).toBe(0);
    await waitUntil(() => toolUseEvents(world, 'e2e-wt', 'codex').length === 1, 20_000, 'worktree event persisted');
    await waitUntil(() => {
      const t = trace(world);
      return t.workerCount === 1 && !t.exits.has(t.workers[0].pid) && !isPidGone(t.workers[0].pid);
    }, 5_000, 'worker process alive after event');

    await new Promise((resolve) => setTimeout(resolve, 300));
    const t = trace(world);
    const workerPid = t.workers[0].pid;
    expect(isPidGone(workerPid)).toBe(false);

    execFileSync('git', ['worktree', 'remove', '--force', wtPath], { cwd: world.project, env: baseEnv(world.home, world.tmpDir) });
    expect(fs.existsSync(wtPath)).toBe(false);
    expect(toolUseEvents(world, 'e2e-wt', 'codex')).toHaveLength(1);

    await waitWorkersGone(world, 10_000);
  }, 90_000);
});
