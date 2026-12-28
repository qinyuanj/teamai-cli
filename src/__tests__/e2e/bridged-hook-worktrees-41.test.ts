/**
 * E2E (#41): a removed worktree's gated bridged team-hook entry is cleaned on
 * the unchanged-revision pull of a survivor. OpenCode and Pi keep one gated
 * SessionStart entry per checkout in HOME; the manifest and the hook file must
 * lose the removed checkout's entry together, on the fast path and after a new
 * team revision.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForDetachedChildren } from '../helpers/detached-processes.js';

const CLI = fileURLToPath(new URL('../../../dist/index.js', import.meta.url));
const TOOLS = ['opencode', 'pi'] as const;

interface Repo {
  sandbox: string;
  home: string;
  env: NodeJS.ProcessEnv;
  main: string;
  feature: string;
  seed: string;
  remote: string;
  url: string;
  teamai: (args: string[], cwd: string) => { code: number | null; output: string };
  git: (cwd: string, ...args: string[]) => void;
}

const sandboxes: string[] = [];

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A git-mode project scope with a throwaway team repo, an OpenCode and a Pi SessionStart team hook. */
async function setup(): Promise<Repo> {
  const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-bridged-hooks-41-')));
  sandboxes.push(sandbox);
  const home = path.join(sandbox, 'home');
  const main = path.join(sandbox, 'shop');
  const feature = path.join(sandbox, 'feature-wt');
  const seed = path.join(sandbox, 'seed');
  const remote = path.join(sandbox, 'shop.git');
  const url = 'https://git.example.com/team/shop.git';
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
  fs.mkdirSync(main, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    FORCE_COLOR: '0',
  };
  for (const name of ['CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'TEAMAI_GIT_HOOK', 'TEAMAI_PREPARE_CHECKOUT']) delete env[name];

  const git = (cwd: string, ...args: string[]): void => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    expect(result.status, `git ${args.join(' ')}: ${result.stdout}${result.stderr}`).toBe(0);
  };
  const teamai = (args: string[], cwd: string): { code: number | null; output: string } => {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8', timeout: 120_000 });
    return { code: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
  };
  const ok = (args: string[], cwd: string): string => {
    const result = teamai(args, cwd);
    expect(result.code, `teamai ${args.join(' ')}: ${result.output}`).toBe(0);
    return result.output;
  };

  writeFile(path.join(seed, 'teamai.yaml'), [
    'team: shop', `repo: ${url}`, 'provider: git', 'reviewers: []',
    'sharing:', '  hooks:', '    autoApply: true', '    requireTeamScripts: false', '',
  ].join('\n'));
  writeFile(path.join(seed, 'hooks', 'hooks.yaml'), [
    'hooks:', '  - id: hello', '    description: Greet session', '    event: SessionStart', '    command: echo hello-from-team', '',
  ].join('\n'));
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'seed');
  git(sandbox, 'clone', '-q', '--bare', seed, remote);
  git(sandbox, 'config', '--global', `url.${remote}.insteadOf`, url);

  writeFile(path.join(main, 'README.md'), '# shop\n');
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'shop');
  git(main, 'remote', 'add', 'origin', 'https://127.0.0.1:9/acme/shop.git');

  ok(['init', url, '--provider', 'git', '--agent', TOOLS.join(','), '--scope', 'project', '--force'], main);
  return { sandbox, home, env, main, feature, seed, remote, url, teamai, git };
}

const json = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The team's SessionStart entries in `tool`'s bridged hook file. */
function entries(repo: Repo, tool: string): Array<{ hooks: Array<{ command?: string }>; description?: string }> {
  const file = path.join(repo.home, '.teamai', 'team-hooks', `${tool}.json`);
  if (!fs.existsSync(file)) return [];
  return (json(file).hooks?.SessionStart ?? [])
    .filter((entry: { description?: string }) => entry.description?.startsWith('[teamai:hook:hello]'));
}

/** The team's SessionStart records in HOME's managed-hooks manifest. */
function records(repo: Repo, tool: string): Array<{ event?: string; id?: string; command?: string }> {
  const file = path.join(repo.home, '.teamai', 'managed-hooks.json');
  if (!fs.existsSync(file)) return [];
  return (json(file)[tool] ?? [])
    .filter((record: { event?: string; id?: string }) => record.event === 'SessionStart' && record.id === 'hello');
}

const commandsOf = (repo: Repo, tool: string): string[] =>
  entries(repo, tool).flatMap((entry) => entry.hooks.flatMap((hook) => hook.command === undefined ? [] : [hook.command]));
const recordCommandsOf = (repo: Repo, tool: string): string[] => records(repo, tool).flatMap((record) => record.command === undefined ? [] : [record.command]);

/** Both files agree: each team entry carries exactly the command the manifest records for it. */
function expectConsistent(repo: Repo, tool: string, expectedRoots: readonly string[]): void {
  const commands = commandsOf(repo, tool);
  const recorded = recordCommandsOf(repo, tool);
  expect(commands.sort(), `${tool} hook file`).toEqual([...recorded].sort());
  expect(commands).toHaveLength(expectedRoots.length);
  for (const root of expectedRoots) expect(commands.some((command) => command.includes(root)), `${tool} entry for ${root}`).toBe(true);
}

describe('bridged team hooks of a removed worktree (#41, real CLI)', () => {
  beforeAll(() => {
    if (!fs.existsSync(CLI)) throw new Error(`CLI binary not found at ${CLI}. Run "npm run build" first.`);
  });

  afterEach(async () => {
    await waitForDetachedChildren();
    for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('removes the stale entry on the unchanged-revision pull, then keeps one updated entry after a new team revision', async () => {
    const repo = await setup();

    const first = repo.teamai(['pull', '--silent'], repo.main);
    expect(first.code, first.output).toBe(0);
    for (const tool of TOOLS) expectConsistent(repo, tool, [repo.main]);

    repo.git(repo.main, 'worktree', 'add', '-q', '-b', 'feature', repo.feature);
    await waitForDetachedChildren();
    const featurePull = repo.teamai(['pull', '--silent'], repo.feature);
    expect(featurePull.code, featurePull.output).toBe(0);
    for (const tool of TOOLS) expectConsistent(repo, tool, [repo.main, repo.feature]);

    repo.git(repo.main, 'worktree', 'remove', '--force', repo.feature);
    expect(fs.existsSync(repo.feature)).toBe(false);

    const silent = repo.teamai(['pull', '--silent'], repo.main);
    expect(silent.code, silent.output).toBe(0);
    for (const tool of TOOLS) expectConsistent(repo, tool, [repo.main]);

    const unchanged = repo.teamai(['pull'], repo.main);
    expect(unchanged.code, unchanged.output).toBe(0);
    expect(unchanged.output).toContain('Already synced at');
    for (const tool of TOOLS) {
      expectConsistent(repo, tool, [repo.main]);
      expect(commandsOf(repo, tool).some((command) => command.includes(repo.feature))).toBe(false);
    }

    writeFile(path.join(repo.seed, 'hooks', 'hooks.yaml'), [
      'hooks:', '  - id: hello', '    description: Greet session', '    event: SessionStart', '    command: echo hello-v2-from-team', '',
    ].join('\n'));
    repo.git(repo.seed, 'commit', '-q', '-am', 'v2');
    repo.git(repo.seed, 'push', '-q', repo.remote, 'main');

    const updated = repo.teamai(['pull'], repo.main);
    expect(updated.code, updated.output).toBe(0);
    expect(updated.output).not.toContain('Already synced');
    for (const tool of TOOLS) {
      expectConsistent(repo, tool, [repo.main]);
      expect(commandsOf(repo, tool).every((command) => command.includes('echo hello-v2-from-team'))).toBe(true);
    }
  }, 180_000);

  it('keeps a surviving worktree\'s and another project\'s live entries when a removed worktree\'s entry goes', async () => {
    const repo = await setup();
    const ok = (args: string[], cwd: string): string => {
      const result = repo.teamai(args, cwd);
      expect(result.code, `teamai ${args.join(' ')}: ${result.output}`).toBe(0);
      return result.output;
    };
    const keep = path.join(repo.sandbox, 'keep-wt');
    const other = path.join(repo.sandbox, 'other');
    const rootsOf = (tool: string): string[] => commandsOf(repo, tool).flatMap((command) => [repo.main, keep, repo.feature, other].filter((root) => command.includes(root)));

    ok(['pull', '--silent'], repo.main);
    repo.git(repo.main, 'worktree', 'add', '-q', '-b', 'keep', keep);
    await waitForDetachedChildren();
    ok(['pull', '--silent'], keep);
    repo.git(repo.main, 'worktree', 'add', '-q', '-b', 'feature', repo.feature);
    await waitForDetachedChildren();
    ok(['pull', '--silent'], repo.feature);

    writeFile(path.join(other, 'README.md'), '# other\n');
    repo.git(other, 'init', '-q', '-b', 'main');
    repo.git(other, 'add', '-A');
    repo.git(other, 'commit', '-q', '-m', 'other');
    ok(['init', repo.url, '--provider', 'git', '--agent', TOOLS.join(','), '--scope', 'project', '--force'], other);
    ok(['pull', '--silent'], other);
    for (const tool of TOOLS) expectConsistent(repo, tool, [repo.main, keep, repo.feature, other]);

    repo.git(repo.main, 'worktree', 'remove', '--force', repo.feature);
    ok(['pull'], repo.main);

    for (const tool of TOOLS) {
      expectConsistent(repo, tool, [repo.main, keep, other]);
      expect(rootsOf(tool)).toEqual(expect.arrayContaining([repo.main, keep, other]));
      expect(rootsOf(tool).some((command) => command.includes(repo.feature))).toBe(false);
    }
  }, 240_000);
});
