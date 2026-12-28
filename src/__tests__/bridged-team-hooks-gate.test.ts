import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const runHookCommand = vi.hoisted(() => vi.fn());
const lstatFailure = vi.hoisted(() => ({ code: undefined as string | undefined }));

vi.mock('../hook-command.js', () => ({ runHookCommand }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();

  return {
    ...actual,
    lstat: (file: string) => lstatFailure.code === undefined ? actual.lstat(file)
      : Promise.reject(Object.assign(new Error(lstatFailure.code), { code: lstatFailure.code })),
  };
});

import { bridgedTeamHookFile, runBridgedTeamHooks } from '../bridged-team-hooks.js';

const originalHome = process.env.HOME;
const originalProfile = process.env.USERPROFILE;
let root = '';
let home = '';
let live = '';

/** A POSIX `$PWD` gate as teamai renders it for a project-scoped team hook. */
const gate = (gateRoot: string, command: string): string =>
  `if [ "$PWD" = '${gateRoot}' ] || case "$PWD" in '${gateRoot}'/*) true;; *) false;; esac; then (${command}); fi`;

const entry = (command: string, id: string) => ({
  matcher: '*', hooks: [{ type: 'command', command }], description: `[teamai:hook:${id}]`,
});

const install = (tool: string, hooks: Record<string, unknown[]>): void => {
  const file = bridgedTeamHookFile(tool);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ hooks }));
};

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-bridge-gate-')));
  home = path.join(root, 'home');
  live = path.join(root, 'live');
  fs.mkdirSync(home);
  fs.mkdirSync(live);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  lstatFailure.code = undefined;
  runHookCommand.mockReset().mockImplementation(async (command: string) => ({ code: 0, stdout: command, stderr: '', timedOut: false }));
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalProfile;
  lstatFailure.code = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

/** The POSIX gate a Windows render writes: the native spelling, then the MSYS one. */
const windowsGate = (native: string, msys: string, command: string): string =>
  `if [ "$PWD" = '${native}' ] || [ "$PWD" = '${msys}' ] || case "$PWD" in '${native}'/*|'${msys}'/*) true;; *) false;; esac; then (${command}); fi`;

const msysPath = (native: string): string => {
  const drive = /^([A-Za-z]):[\\/]*(.*)$/.exec(native);

  return drive ? `/${drive[1].toLowerCase()}/${drive[2].replaceAll('\\', '/')}`.replace(/\/+$/, '') : native;
};

describe('a bridged team hook behind a $PWD gate whose root is absent (#41)', () => {
  it('skips the entry before spawning its shell, and still runs the live worktree and ungated entries', async () => {
    const absent = path.join(root, 'removed-worktree');
    const absentCommand = gate(absent, 'echo absent');
    const liveCommand = gate(live, 'echo live');
    const ungatedCommand = 'echo ungated';
    install('opencode', {
      SessionStart: [
        entry(absentCommand, 'absent'),
        entry(liveCommand, 'live'),
        entry(ungatedCommand, 'ungated'),
      ],
    });

    const reply = await runBridgedTeamHooks('opencode', 'SessionStart', JSON.stringify({ cwd: live }));

    expect(runHookCommand.mock.calls.map(([command]) => command)).toEqual([liveCommand, ungatedCommand]);
    expect(JSON.parse(reply.stdout)).toEqual({ context: [liveCommand, ungatedCommand].join('\n\n') });
  });

  it('keeps a gated entry whose root exists although its checkout is temporarily unavailable', async () => {
    const unavailable = path.join(root, 'unavailable-worktree');
    fs.mkdirSync(unavailable);
    const command = gate(unavailable, 'echo unavailable');
    install('pi', { SessionStart: [entry(command, 'unavailable')] });

    const reply = await runBridgedTeamHooks('pi', 'SessionStart', JSON.stringify({ cwd: live }));

    expect(runHookCommand.mock.calls.map(([called]) => called)).toEqual([command]);
    expect(JSON.parse(reply.stdout)).toEqual({ context: command });
  });

  it.each(['EACCES', 'EPERM', 'EBUSY'])('keeps a gated entry whose root check fails with %s', async (code) => {
    const command = gate(path.join(root, 'mount'), 'echo kept');
    install('opencode', { SessionStart: [entry(command, 'kept')] });
    lstatFailure.code = code;

    const reply = await runBridgedTeamHooks('opencode', 'SessionStart', JSON.stringify({ cwd: live }));

    expect(runHookCommand.mock.calls.map(([called]) => called)).toEqual([command]);
    expect(JSON.parse(reply.stdout)).toEqual({ context: command });
  });

  it.each(['ENOENT', 'ENOTDIR'])('skips a gated entry whose root check fails with %s', async (code) => {
    const command = gate(path.join(root, 'gone'), 'echo skipped');
    install('opencode', { SessionStart: [entry(command, 'skipped')] });
    lstatFailure.code = code;

    const reply = await runBridgedTeamHooks('opencode', 'SessionStart', JSON.stringify({ cwd: live }));

    expect(runHookCommand).not.toHaveBeenCalled();
    expect(reply.stdout).toBe('');
  });

  it.runIf(process.platform === 'win32')('parses the native root of the two-condition Windows gate and runs only the live entry', async () => {
    const liveCommand = windowsGate(live, msysPath(live), 'echo live-windows');
    const away = path.join(root, 'away-windows');
    const awayCommand = windowsGate(away, msysPath(away), 'echo away-windows');
    install('opencode', { SessionStart: [entry(awayCommand, 'away'), entry(liveCommand, 'live-windows')] });

    const reply = await runBridgedTeamHooks('opencode', 'SessionStart', JSON.stringify({ cwd: live }));

    expect(runHookCommand.mock.calls.map(([called]) => called)).toEqual([liveCommand]);
    expect(JSON.parse(reply.stdout)).toEqual({ context: liveCommand });
  });

  it.runIf(process.platform !== 'win32')('parses the root of the single-condition POSIX gate and runs only the live entry', async () => {
    const liveCommand = gate(live, 'echo live-posix');
    const away = path.join(root, 'away-posix');
    const awayCommand = gate(away, 'echo away-posix');
    install('pi', { SessionStart: [entry(awayCommand, 'away'), entry(liveCommand, 'live-posix')] });

    const reply = await runBridgedTeamHooks('pi', 'SessionStart', JSON.stringify({ cwd: live }));

    expect(runHookCommand.mock.calls.map(([called]) => called)).toEqual([liveCommand]);
    expect(JSON.parse(reply.stdout)).toEqual({ context: liveCommand });
  });
});
