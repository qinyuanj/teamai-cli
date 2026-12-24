import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CLI = fileURLToPath(new URL('../../../dist/index.js', import.meta.url));

describe('teamai hooks remove --tool dsh', () => {
  let home: string;
  let repo: string;

  const run = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], {
    cwd: home,
    env: {
      ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: path.join(home, '.dsh'),
      XDG_CONFIG_HOME: path.join(home, '.config'), FORCE_COLOR: '0', TEAMAI_NONINTERACTIVE: '1',
    },
    encoding: 'utf8', timeout: 30_000,
  });

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-dsh-remove-cli-home-'));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-dsh-remove-cli-repo-'));
    fs.mkdirSync(path.join(home, '.teamai'), { recursive: true });
    fs.writeFileSync(path.join(home, '.teamai', 'config.yaml'), `repo:\n  localPath: ${repo}\n  remote: https://example.com/repo.git\nusername: tester\nscope: user\nadditionalRoles: []\n`);
    fs.writeFileSync(path.join(repo, 'teamai.yaml'), 'team: test-team\nrepo: https://example.com/repo.git\n');
    fs.mkdirSync(path.join(home, '.dsh'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('injects and then removes only DSH native artifacts while keeping another tool', async () => {
    const inject = run(['hooks', 'inject', '--silent']);
    expect(inject.status, inject.stdout + inject.stderr).toBe(0);
    const patch = path.join(home, '.dsh', 'cordis.patch.yml');
    expect(fs.existsSync(patch)).toBe(true);
    const pluginDir = path.join(home, '.teamai', 'dsh');
    const plugins = fs.readdirSync(pluginDir).filter((name) => /^teamai-hooks\.[0-9a-f]{12}\.mjs$/.test(name));
    expect(plugins).toHaveLength(1);
    const pluginFile = path.join(pluginDir, plugins[0]!);
    const plugin = await import(`${pathToFileURL(pluginFile).href}?e2e=${Date.now()}`) as {
      apply?: (ctx: { on(event: string, handler: (...args: unknown[]) => unknown): void }, config: unknown) => void;
    };
    expect(typeof plugin.apply).toBe('function');
    const handlers = new Map<string, unknown>();
    plugin.apply!({ on(event, handler) { handlers.set(event, handler); } }, { entry: path.join(home, 'missing-cli.js') });
    expect([...handlers.keys()].sort()).toEqual([
      'agent/created', 'agent/pre-step', 'agent/turn-stopping', 'tools/post-execute', 'tools/pre-execute', 'tools/result',
    ]);
    const bridged = path.join(home, '.teamai', 'team-hooks', 'dsh.json');
    const claude = path.join(home, '.claude', 'settings.json');
    expect(fs.existsSync(claude)).toBe(true);
    const claudeBefore = fs.readFileSync(claude, 'utf8');

    const remove = run(['hooks', 'remove', '--tool', 'dsh']);
    expect(remove.status, remove.stdout + remove.stderr).toBe(0);
    expect(remove.stdout).toContain('Hooks removed from dsh');
    expect(fs.existsSync(patch)).toBe(false);
    expect(fs.existsSync(path.join(pluginDir, plugins[0]!))).toBe(false);
    expect(fs.existsSync(bridged)).toBe(false);
    expect(fs.readFileSync(claude, 'utf8')).toBe(claudeBefore);
  });
});
