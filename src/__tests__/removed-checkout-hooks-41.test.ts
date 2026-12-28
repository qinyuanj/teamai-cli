import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgedTeamHookFile } from '../bridged-team-hooks.js';
import { reconcileTeamHooksForConfig } from '../hooks.js';
import { isLiveCheckout, isLiveProjectCheckout } from '../utils/git.js';
import { pruneWorkspaceDirs, staleWorkspaces, writeWorkspaceRoot } from '../utils/partition.js';
import type { LocalConfig, TeamaiConfig } from '../types.js';

// #41 review: a shared HOME manifest holds every project's gated team hooks, so a
// path that cannot be read now is not proof of a removed checkout, and a worktree
// still registered with Git stays live while its directory is unavailable.

const oldGit = vi.hoisted(() => ({ rejectZ: false, rejectAll: false }));
vi.mock('@teamai/shared/exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@teamai/shared/exec')>();
  const execCommand: typeof actual.execCommand = (command, args, options) => {
    const worktreeList = command === 'git' && args.includes('worktree') && args.includes('list');

    if (worktreeList && (oldGit.rejectAll || oldGit.rejectZ && args.includes('-z'))) {
      return Promise.resolve({ code: 129, stdout: '', stderr: 'error: unknown switch `z\'\n' });
    }

    return actual.execCommand(command, args, options);
  };

  return { ...actual, execCommand };
});

const TOOLS = ['opencode', 'pi'] as const;

interface HookFile {
  hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
}

let root = '';
let home = '';
let teamRepo = '';
let main = '';
let saved: Record<string, string | undefined> = {};

function teamConfigFor(tool: string): TeamaiConfig {
  return { toolPaths: { [tool]: { skills: `.${tool}/skills` } }, sharing: { hooks: { autoApply: true, requireTeamScripts: false } } } as unknown as TeamaiConfig;
}

function config(projectRoot: string, dataHome: string, tool: string): LocalConfig {
  return {
    repo: { localPath: teamRepo, remote: 'acme/shop' }, username: 'tester', additionalRoles: [],
    scope: 'project', projectRoot, dataHome, enabledAgents: [tool],
  } as unknown as LocalConfig;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: {
      ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
}

function makeRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
}

function hookCommands(tool: string): string[] {
  const file = bridgedTeamHookFile(tool);
  if (!fs.existsSync(file)) return [];
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as HookFile;
  return (data.hooks?.SessionStart ?? []).flatMap((entry) => entry.hooks?.flatMap((hook) => hook.command === undefined ? [] : [hook.command]) ?? []);
}

function manifestCommands(tool: string): string[] {
  const file = path.join(home, '.teamai', 'managed-hooks.json');
  if (!fs.existsSync(file)) return [];
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Array<{ event?: string; id?: string; command?: string }>>;
  return (data[tool] ?? []).filter((record) => record.event === 'SessionStart' && record.id === 'hello').flatMap((record) => record.command === undefined ? [] : [record.command]);
}

async function reconcile(projectRoot: string, dataHome: string, tool: string): Promise<void> {
  await reconcileTeamHooksForConfig(teamConfigFor(tool), config(projectRoot, dataHome, tool), { auto: true, filterAgents: [tool] });
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-removed-hooks-41-')));
  home = path.join(root, 'home');
  teamRepo = path.join(root, 'team');
  main = path.join(root, 'shop');
  saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  delete process.env.OPENCODE_CONFIG_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
  oldGit.rejectZ = false;
  oldGit.rejectAll = false;
  fs.mkdirSync(path.join(teamRepo, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(teamRepo, 'hooks', 'hooks.yaml'), [
    'hooks:', '  - id: hello', '    description: Greet session', '    event: SessionStart', '    command: echo hello-from-team', '',
  ].join('\n'));
});

afterEach(() => {
  oldGit.rejectZ = false;
  oldGit.rejectAll = false;
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each(TOOLS)('removed-checkout hook cleanup in a shared HOME manifest (#41) for %s', (tool) => {
  it('keeps another project\'s gated entry when its checkout path is missing while pruning this project\'s stale gate', async () => {
    makeRepo(main);
    const feature = path.join(root, 'feature-wt');
    git(main, 'worktree', 'add', '-q', '-b', 'feature', feature);
    const project = path.join(root, 'other-project');
    makeRepo(project);
    const dataMain = path.join(root, 'data-main');
    const dataOther = path.join(root, 'data-other');
    await writeWorkspaceRoot(dataMain, main);
    await writeWorkspaceRoot(dataMain, feature);

    await reconcile(main, dataMain, tool);
    await reconcile(feature, dataMain, tool);
    await reconcile(project, dataOther, tool);
    expect(hookCommands(tool)).toHaveLength(3);

    git(main, 'worktree', 'remove', '--force', feature);
    fs.rmSync(project, { recursive: true, force: true });
    expect(fs.existsSync(feature)).toBe(false);
    expect(fs.existsSync(project)).toBe(false);
    const stale = await staleWorkspaces(dataMain, main);
    expect(stale.some(({ root: staleRoot }) => staleRoot !== null && path.resolve(staleRoot) === path.resolve(feature))).toBe(true);

    await reconcile(main, dataMain, tool);

    // The A worktree went through the staleRoots branch; B's own missing gate is not this project's to prune.
    expect((await staleWorkspaces(dataMain, main)).some(({ root: staleRoot }) => staleRoot !== null && path.resolve(staleRoot) === path.resolve(feature))).toBe(true);
    const commands = hookCommands(tool);
    const recorded = manifestCommands(tool);
    expect(commands).toHaveLength(2);
    expect(recorded.sort()).toEqual([...commands].sort());
    expect(commands.some((command) => command.includes(feature))).toBe(false);
    expect(commands.some((command) => command.includes(project))).toBe(true);
    expect(commands.some((command) => command.includes(main))).toBe(true);
  });

  it('keeps a registered worktree whose directory is temporarily unavailable', async () => {
    makeRepo(main);
    const feature = path.join(root, 'feature-wt');
    git(main, 'worktree', 'add', '-q', '-b', 'feature', feature);
    const dataHome = path.join(root, 'data');
    await writeWorkspaceRoot(dataHome, main);
    await writeWorkspaceRoot(dataHome, feature);
    await reconcile(main, dataHome, tool);
    await reconcile(feature, dataHome, tool);
    expect(await staleWorkspaces(dataHome, main)).toEqual([]);
    expect(hookCommands(tool)).toHaveLength(2);

    fs.renameSync(feature, `${feature}-unavailable`);
    expect(await staleWorkspaces(dataHome, main)).toEqual([]);

    await reconcile(main, dataHome, tool);
    expect(await pruneWorkspaceDirs(dataHome, main)).toEqual([]);
    expect(hookCommands(tool)).toHaveLength(2);
    expect(manifestCommands(tool)).toHaveLength(2);
    expect(hookCommands(tool).some((command) => command.includes(feature))).toBe(true);
  });
});

describe('checkout liveness is conservative (#41)', () => {
  it.each(['EACCES', 'EPERM', 'EIO'])('treats a .git marker check that fails with %s as unknown, not removed', async (code) => {
    vi.spyOn(fs.promises, 'lstat').mockRejectedValue(Object.assign(new Error(code), { code }));
    const checkout = path.join(root, 'checkout');

    expect([await isLiveCheckout(checkout, 'C:/common'), await isLiveProjectCheckout(checkout, 'C:/anchor')]).toEqual([true, true]);
  });

  it.each(['ENOENT', 'ENOTDIR'])('treats a .git marker check that fails with %s as proven absent', async (code) => {
    vi.spyOn(fs.promises, 'lstat').mockRejectedValue(Object.assign(new Error(code), { code }));
    const checkout = path.join(root, 'checkout');

    expect([await isLiveCheckout(checkout, 'C:/common'), await isLiveProjectCheckout(checkout, 'C:/anchor')]).toEqual([false, false]);
  });

  it('keeps a checkout whose .git marker exists but git metadata cannot be read', async () => {
    const checkout = path.join(root, 'checkout');
    fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });

    expect([await isLiveCheckout(checkout, path.join(root, 'common')), await isLiveProjectCheckout(checkout, checkout)]).toEqual([true, true]);
  });
});

describe('worktree registration on git before 2.36 (#41 review)', () => {
  it('finds a removed worktree stale when worktree list -z is unavailable', async () => {
    makeRepo(main);
    const feature = path.join(root, 'feature-wt');
    git(main, 'worktree', 'add', '-q', '-b', 'feature', feature);
    const dataHome = path.join(root, 'data');
    await writeWorkspaceRoot(dataHome, main);
    await writeWorkspaceRoot(dataHome, feature);
    git(main, 'worktree', 'remove', '--force', feature);
    oldGit.rejectZ = true;

    const stale = await staleWorkspaces(dataHome, main);

    expect(stale.some(({ root: staleRoot }) => staleRoot !== null && path.resolve(staleRoot) === path.resolve(feature))).toBe(true);
  });

  it('keeps a candidate when git cannot list worktrees either way', async () => {
    makeRepo(main);
    const feature = path.join(root, 'feature-wt');
    git(main, 'worktree', 'add', '-q', '-b', 'feature', feature);
    const dataHome = path.join(root, 'data');
    await writeWorkspaceRoot(dataHome, main);
    await writeWorkspaceRoot(dataHome, feature);
    git(main, 'worktree', 'remove', '--force', feature);
    oldGit.rejectAll = true;

    expect(await staleWorkspaces(dataHome, main)).toEqual([]);
  });
});
