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

interface HookFile {
  hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
}

let root = '';
let home = '';
let teamRepo = '';
let main = '';
let saved: Record<string, string | undefined> = {};

const teamConfig = { toolPaths: { dsh: { skills: '.dsh/skills' } }, sharing: { hooks: { autoApply: true, requireTeamScripts: false } } } as unknown as TeamaiConfig;

function config(projectRoot: string, dataHome: string): LocalConfig {
  return {
    repo: { localPath: teamRepo, remote: 'acme/shop' }, username: 'tester', additionalRoles: [],
    scope: 'project', projectRoot, dataHome, enabledAgents: ['dsh'],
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

function hookCommands(): string[] {
  const file = bridgedTeamHookFile('dsh');
  if (!fs.existsSync(file)) return [];
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as HookFile;
  return (data.hooks?.SessionStart ?? []).flatMap((entry) => entry.hooks?.flatMap((hook) => hook.command === undefined ? [] : [hook.command]) ?? []);
}

function manifestCommands(): string[] {
  const file = path.join(home, '.teamai', 'managed-hooks.json');
  if (!fs.existsSync(file)) return [];
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Array<{ event?: string; id?: string; command?: string }>>;
  return (data.dsh ?? []).filter((record) => record.event === 'SessionStart' && record.id === 'hello').flatMap((record) => record.command === undefined ? [] : [record.command]);
}

async function reconcile(projectRoot: string, dataHome: string): Promise<void> {
  await reconcileTeamHooksForConfig(teamConfig, config(projectRoot, dataHome), { auto: true, filterAgents: ['dsh'] });
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-removed-hooks-41-')));
  home = path.join(root, 'home');
  teamRepo = path.join(root, 'team');
  main = path.join(root, 'shop');
  saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DSH_HOME: process.env.DSH_HOME };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.DSH_HOME;
  fs.mkdirSync(path.join(home, '.dsh'), { recursive: true });
  fs.mkdirSync(path.join(teamRepo, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(teamRepo, 'hooks', 'hooks.yaml'), [
    'hooks:', '  - id: hello', '    description: Greet session', '    event: SessionStart', '    command: echo hello-from-team', '',
  ].join('\n'));
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe('removed-checkout hook cleanup in a shared HOME manifest (#41)', () => {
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

    await reconcile(main, dataMain);
    await reconcile(feature, dataMain);
    await reconcile(project, dataOther);
    expect(hookCommands()).toHaveLength(3);

    git(main, 'worktree', 'remove', '--force', feature);
    fs.rmSync(project, { recursive: true, force: true });
    expect(fs.existsSync(feature)).toBe(false);
    expect(fs.existsSync(project)).toBe(false);
    const stale = await staleWorkspaces(dataMain, main);
    expect(stale.some(({ root: staleRoot }) => staleRoot !== null && path.resolve(staleRoot) === path.resolve(feature))).toBe(true);

    await reconcile(main, dataMain);

    // The A worktree went through the staleRoots branch; B's own missing gate is not this project's to prune.
    expect((await staleWorkspaces(dataMain, main)).some(({ root: staleRoot }) => staleRoot !== null && path.resolve(staleRoot) === path.resolve(feature))).toBe(true);
    const commands = hookCommands();
    const recorded = manifestCommands();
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
    await reconcile(main, dataHome);
    await reconcile(feature, dataHome);
    expect(await staleWorkspaces(dataHome, main)).toEqual([]);
    expect(hookCommands()).toHaveLength(2);

    fs.renameSync(feature, `${feature}-unavailable`);
    expect(await staleWorkspaces(dataHome, main)).toEqual([]);

    await reconcile(main, dataHome);
    expect(await pruneWorkspaceDirs(dataHome, main)).toEqual([]);
    expect(hookCommands()).toHaveLength(2);
    expect(manifestCommands()).toHaveLength(2);
    expect(hookCommands().some((command) => command.includes(feature))).toBe(true);
  });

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
});
