import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fse from 'fs-extra';
import YAML from 'yaml';

vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), dim: vi.fn() },
}));

import { inspectDshHookInstallation, reconcileDshHooks, resolveDshHomePatchPath, resolveDshPatchPath } from '../dsh-hooks.js';
import { reconcileHooksToAllTools } from '../hooks.js';
import { resolveCliEntry } from '../builtin-hooks.js';
import { hookAdapterDir } from '../locate.js';
import { DSH_PLUGIN_DEFAULT_TIMEOUTS, buildDshPluginSource, dshPluginFileName } from '../dsh-plugin.js';
import { bridgedTeamHookFile } from '../bridged-team-hooks.js';
import { log } from '@teamai/shared/log';
import type { HookDef } from '../types.js';

describe('DeepSeek Harness native hooks', () => {
  let tmp: string;
  let home: string;
  let dshHome: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    tmp = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-dsh-hooks-'));
    home = path.join(tmp, 'home');
    await fse.ensureDir(home);
    dshHome = path.join(home, '.dsh');
    previousHome = process.env.HOME;
    process.env.HOME = home;
    vi.stubEnv('DSH_HOME', dshHome);
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    vi.unstubAllEnvs();
    await fse.remove(tmp);
  });

  const toolPaths = { dsh: { skills: '.dsh/skills' } } as Record<string, { settings?: string }>;
  const manifest = () => path.join(tmp, 'managed-hooks.json');
  const pluginDir = () => hookAdapterDir('dsh-hooks');
  const homePatchFile = () => path.join(dshHome, 'cordis.patch.yml');
  const teamaiEntries = async (): Promise<Array<{ id?: string; name?: string; config?: Record<string, unknown> }>> => {
    if (!await fse.pathExists(homePatchFile())) return [];
    const rows = YAML.parseDocument(await fse.readFile(homePatchFile(), 'utf8'), { logLevel: 'silent' }).toJS() as Array<{ insert?: Array<Record<string, unknown>> }>;
    return rows.flatMap((row) => Array.isArray(row?.insert) ? row.insert as Array<{ id?: string; name?: string; config?: Record<string, unknown> }> : []);
  };

  it('installs one hashed native plugin and mounts its teamai-hooks row in $DSH_HOME/cordis.patch.yml', async () => {
    await fse.ensureDir(dshHome);
    const profilePatch = path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml');
    const memberProfile = '# member profile settings\n- id: member-only\n  disabled: true\n';
    await fse.outputFile(profilePatch, memberProfile);

    await reconcileHooksToAllTools(toolPaths, home, [], manifest());

    const entries = (await teamaiEntries()).filter((entry) => entry.id === 'teamai-hooks');
    expect(entries).toHaveLength(1);
    const row = entries[0];
    expect(typeof row.name).toBe('string');
    const pluginFile = row.name as string;
    expect(path.isAbsolute(pluginFile)).toBe(true);
    expect(path.dirname(pluginFile)).toBe(pluginDir());
    expect(path.basename(pluginFile)).toMatch(/^teamai-hooks\.[0-9a-f]{12}\.mjs$/);
    expect(await fse.pathExists(pluginFile)).toBe(true);
    const source = await fse.readFile(pluginFile, 'utf8');
    expect(source).toBe(buildDshPluginSource());
    expect(row.config).toEqual({
      entry: resolveCliEntry(),
      builtins: ['session-start', 'stop', 'post-tool-use', 'prompt-submit'],
      timeouts: { ...DSH_PLUGIN_DEFAULT_TIMEOUTS },
    });
    expect(await fse.readFile(profilePatch, 'utf8')).toBe(memberProfile);
    expect(await fse.pathExists(path.join(pluginDir(), 'hooks.json'))).toBe(false);
    expect(await fse.pathExists(resolveDshPatchPath())).toBe(false);

    const status = await inspectDshHookInstallation();
    expect(status.installed).toBe(true);
    expect(status.ready).toBe(true);
    expect(status.problems).toEqual([]);
  });

  it('never creates a missing DSH home or patch file', async () => {
    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    await reconcileDshHooks({ manifestPath: manifest() });

    expect(await fse.pathExists(dshHome)).toBe(false);
    expect(await fse.pathExists(resolveDshHomePatchPath())).toBe(false);
    expect(await fse.pathExists(pluginDir())).toBe(false);
  });

  it('respects DSH_HOME for the home patch while keeping plugins in teamai data storage', async () => {
    const moved = path.join(tmp, 'moved-dsh-home');
    await fse.ensureDir(moved);
    vi.stubEnv('DSH_HOME', moved);

    await reconcileHooksToAllTools(toolPaths, home, [], manifest());

    expect(await fse.pathExists(path.join(moved, 'cordis.patch.yml'))).toBe(true);
    expect(await fse.pathExists(path.join(home, '.dsh'))).toBe(false);
    const rows = YAML.parse(await fse.readFile(path.join(moved, 'cordis.patch.yml'), 'utf8')) as Array<{ insert?: Array<{ id?: string; name?: string }> }>;
    const entry = rows.flatMap((value) => value.insert ?? []).find((value) => value.id === 'teamai-hooks');
    expect(entry?.name).toBeDefined();
    expect(path.dirname(entry?.name ?? '')).toBe(pluginDir());
  });

  it('is a no-op when reconciled again with no changes', async () => {
    await fse.ensureDir(dshHome);
    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    const row = (await teamaiEntries()).find((entry) => entry.id === 'teamai-hooks')!;
    const pluginFile = row.name as string;
    const old = new Date('2020-01-02T03:04:05.000Z');
    await fse.utimes(homePatchFile(), old, old);
    await fse.utimes(pluginFile, old, old);
    const patch = await fse.readFile(homePatchFile(), 'utf8');
    const source = await fse.readFile(pluginFile, 'utf8');

    await reconcileHooksToAllTools(toolPaths, home, [], manifest());

    expect(await fse.readFile(homePatchFile(), 'utf8')).toBe(patch);
    expect(await fse.readFile(pluginFile, 'utf8')).toBe(source);
    expect((await fse.stat(homePatchFile())).mtimeMs).toBe(old.getTime());
    expect((await fse.stat(pluginFile)).mtimeMs).toBe(old.getTime());
  });

  it('honors builtin.disabled and timeout overrides in the mounted config', async () => {
    await fse.ensureDir(dshHome);
    await reconcileHooksToAllTools(toolPaths, home, [], manifest(), {
      builtinOverride: {
        disabled: ['Hook dispatch stop'],
        overrides: { 'Hook dispatch post-tool-use wildcard': { timeout: 42 } },
      },
    });

    const row = (await teamaiEntries()).find((entry) => entry.id === 'teamai-hooks')!;
    expect((row.config as { builtins: string[] }).builtins).toEqual(['session-start', 'post-tool-use', 'prompt-submit']);
    expect((row.config as { timeouts: Record<string, number> }).timeouts).toEqual({
      'session-start': 15, 'post-tool-use': 42, 'prompt-submit': 10,
    });
  });

  it('migrates the legacy bridge config and overlay without losing team-hook records', async () => {
    await fse.ensureDir(dshHome);
    const legacyHooks = path.join(pluginDir(), 'hooks.json');
    const legacyOverlay = resolveDshPatchPath();
    const legacyRecord = { id: 'legacy-team', event: 'UserPromptSubmit', matcher: '*', command: 'echo legacy-team' };
    await fse.outputJson(manifest(), { dsh: [legacyRecord] });
    await fse.outputJson(legacyHooks, {
      hooks: {
        SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: 'teamai hook-dispatch session-start --tool dsh' }] }],
        UserPromptSubmit: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo legacy-team', timeout: 5 }], description: '[teamai:hook:legacy-team] legacy' }],
      },
    });
    await fse.outputFile(legacyOverlay, '# teamai mounts its hooks from $DSH_HOME/cordis.patch.yml. Passing this file to dsh --patch is no longer needed.\n[]\n');
    await fse.writeFile(homePatchFile(), [
      '# my tweaks',
      '- id: telemetry',
      '  disabled: true',
      '- insert:',
      '    - id: teamai-hooks-claude-code',
      '      name: "@deepseek-ai/dsh-hooks-claude-code"',
      '      config:',
      `        configPath: ${JSON.stringify(legacyHooks)}`,
      '',
    ].join('\n'));

    await reconcileDshHooks({ manifestPath: manifest() });

    expect(await fse.pathExists(legacyHooks)).toBe(false);
    expect(await fse.pathExists(legacyOverlay)).toBe(false);
    expect((await fse.readJson(manifest())).dsh).toEqual([legacyRecord]);
    const patch = await fse.readFile(homePatchFile(), 'utf8');
    expect(patch).toContain('# my tweaks');
    const entries = await teamaiEntries();
    expect(entries.filter((entry) => entry.id === 'teamai-hooks')).toHaveLength(1);
    expect(entries.some((entry) => entry.id === 'teamai-hooks-claude-code' || entry.name === '@deepseek-ai/dsh-hooks-claude-code')).toBe(false);
    expect(YAML.parse(patch)).toContainEqual({ id: 'telemetry', disabled: true });
  });

  it('writes migrated team hooks into the home-scoped bridged file and keeps their manifest records', async () => {
    await fse.ensureDir(dshHome);
    const teamDef: HookDef = {
      source: 'team', key: 'legacy-team', event: 'UserPromptSubmit', matcher: '*', command: 'echo legacy-team',
      description: '[teamai:hook:legacy-team] legacy',
    };
    await fse.outputJson(path.join(pluginDir(), 'hooks.json'), { hooks: {} });

    await reconcileHooksToAllTools(toolPaths, home, [teamDef], manifest());

    const bridged = await fse.readJson(bridgedTeamHookFile('dsh')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    expect(bridged.hooks.UserPromptSubmit?.some((entry) => entry.hooks[0]?.command === 'echo legacy-team')).toBe(true);
    expect((await fse.readJson(manifest())).dsh.map((record: { id: string }) => record.id)).toContain('legacy-team');
    expect(await fse.pathExists(path.join(pluginDir(), 'hooks.json'))).toBe(false);
  });

  it('preserves member rows, comments, and !!js expressions across repeated reconciles', async () => {
    await fse.ensureDir(dshHome);
    const before = [
      '# my tweaks',
      '- id: telemetry',
      '  disabled: true',
      '  handler: !!js/function |',
      '    function () { return true; }',
      '- insert:',
      '    - id: member-plugin',
      '      name: member-package',
      '      config:',
      '        keep: true',
      '    - id: teamai-hooks',
      '      name: /old/plugin.mjs',
      '      config: {}',
      '',
    ].join('\n');
    const memberBytes = [
      '# my tweaks',
      '- id: telemetry',
      '  disabled: true',
      '  handler: !!js/function |',
      '    function () { return true; }',
      '- insert:',
      '    - id: member-plugin',
      '      name: member-package',
      '      config:',
      '        keep: true',
      '',
    ].join('\n');
    await fse.writeFile(homePatchFile(), before);

    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    const first = await fse.readFile(homePatchFile(), 'utf8');
    expect(first.startsWith(memberBytes)).toBe(true);
    expect(first.indexOf('!!js/function')).toBe(memberBytes.indexOf('!!js/function'));
    expect((await teamaiEntries()).filter((entry) => entry.id === 'teamai-hooks')).toHaveLength(1);

    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    expect(await fse.readFile(homePatchFile(), 'utf8')).toBe(first);
  });

  it('keeps member bytes and the comment beside a removed TeamAI item, and removes the row exactly', async () => {
    await fse.ensureDir(dshHome);
    const member = [
      '# header',
      '- id: telemetry   # keep spaces',
      '  disabled: true',
      '  handler: !!js/function |',
      '    function () { return true; }',
      '# note before the teamai row',
      '- insert:',
      '    # team note before our row',
      '    - id: teamai-hooks',
      '      name: /old/plugin.mjs',
      '      config: {}',
      '- insert:',
      '    - id: member-plugin',
      '      name: member-package',
      '',
    ].join('\n');
    const withoutTeamaiRow = [
      '# header',
      '- id: telemetry   # keep spaces',
      '  disabled: true',
      '  handler: !!js/function |',
      '    function () { return true; }',
      '# note before the teamai row',
      '    # team note before our row',
      '- insert:',
      '    - id: member-plugin',
      '      name: member-package',
      '',
    ].join('\n');
    await fse.writeFile(homePatchFile(), member);

    await reconcileDshHooks({ manifestPath: manifest(), removeAll: true });

    expect(await fse.readFile(homePatchFile(), 'utf8')).toBe(withoutTeamaiRow);
  });

  it('preserves member trailing newlines and comment bytes across a mount and removal round trip', async () => {
    await fse.ensureDir(dshHome);
    const member = [
      '# top',
      '- insert:',
      '    - id: member-plugin',
      '      name: member-package',
      '# tail',
      '',
      '',
    ].join('\n');
    await fse.writeFile(homePatchFile(), member);

    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    const mounted = await fse.readFile(homePatchFile(), 'utf8');
    expect(mounted.startsWith(member)).toBe(true);

    await reconcileHooksToAllTools(toolPaths, home, [], manifest(), { removeAll: true });
    expect(await fse.readFile(homePatchFile(), 'utf8')).toBe(member);
  });

  it('removes several legacy and current TeamAI insert entries, no-insert rows staying intact', async () => {
    await fse.ensureDir(dshHome);
    const patch = [
      '# header',
      '- id: member-override',
      '  disabled: true',
      '- insert:',
      '    - id: teamai-hooks-claude-code',
      '      name: "@deepseek-ai/dsh-hooks-claude-code"',
      '- insert:',
      '    - id: member-plugin',
      '      name: member-package',
      '    - id: teamai-hooks',
      '      name: /old/plugin.mjs',
      '      config: {}',
      '- insert:',
      '    - id: teamai-hooks-claude-code',
      '      name: "@deepseek-ai/dsh-hooks-claude-code"',
      '- insert:',
      '    - name: "@deepseek-ai/dsh-hooks-claude-code"',
      '',
    ].join('\n');
    await fse.writeFile(homePatchFile(), patch);

    await reconcileDshHooks({ manifestPath: manifest() });

    const entries = await teamaiEntries();
    expect(entries.filter((entry) => entry.id === 'teamai-hooks')).toHaveLength(1);
    expect(entries.some((entry) => entry.id === 'teamai-hooks-claude-code' || entry.name === '@deepseek-ai/dsh-hooks-claude-code')).toBe(false);
    expect(entries).toContainEqual({ id: 'member-plugin', name: 'member-package' });
    const rows = YAML.parse(await fse.readFile(homePatchFile(), 'utf8')) as unknown[];
    expect(rows).toContainEqual({ id: 'member-override', disabled: true });
    const first = await fse.readFile(homePatchFile(), 'utf8');
    expect(first).toContain('# header');

    await reconcileDshHooks({ manifestPath: manifest() });
    expect(await fse.readFile(homePatchFile(), 'utf8')).toBe(first);
  });

  it('keeps a flow-style member patch valid while replacing its TeamAI row', async () => {
    await fse.ensureDir(dshHome);
    const member = '[{"id":"member"},{"insert":[{"id":"teamai-hooks","name":"/old/plugin.mjs","config":{}}]}]\n';
    await fse.writeFile(homePatchFile(), member);

    await reconcileDshHooks({ manifestPath: manifest() });

    const after = await fse.readFile(homePatchFile(), 'utf8');
    expect(after.startsWith('[{"id":"member"},')).toBe(true);
    expect((await teamaiEntries()).filter((entry) => entry.id === 'teamai-hooks')).toHaveLength(1);
    expect(YAML.parse(after) as unknown[]).toContainEqual({ id: 'member' });

    await reconcileDshHooks({ manifestPath: manifest() });
    expect(await fse.readFile(homePatchFile(), 'utf8')).toBe(after);
  });

  it('leaves an unparseable home patch alone and warns in English', async () => {
    await fse.ensureDir(dshHome);
    await fse.writeFile(homePatchFile(), 'id: [unclosed\n');
    vi.mocked(log.warn).mockClear();

    await reconcileHooksToAllTools(toolPaths, home, [], manifest());

    expect(await fse.readFile(homePatchFile(), 'utf8')).toBe('id: [unclosed\n');
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.stringContaining('not a YAML patch list'));
    const status = await inspectDshHookInstallation();
    expect(status.installed).toBe(false);
    expect(status.patchUnparseable).toBe(true);
  });

  it('preserves a comment-only empty member patch through install and removal', async () => {
    await fse.ensureDir(dshHome);
    const mine = '# my tweaks\n[]\n';
    await fse.writeFile(homePatchFile(), mine);

    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    expect(await fse.readFile(homePatchFile(), 'utf8')).toContain('# my tweaks');

    await reconcileHooksToAllTools(toolPaths, home, [], manifest(), { removeAll: true });
    const after = await fse.readFile(homePatchFile(), 'utf8');
    expect(after).toContain('# my tweaks');
    expect(YAML.parse(after)).toEqual([]);
  });

  it('warns in English and keeps an unparseable patch during removal', async () => {
    await fse.ensureDir(dshHome);
    await fse.writeFile(homePatchFile(), 'id: [unclosed\n');
    vi.mocked(log.warn).mockClear();

    await reconcileDshHooks({ manifestPath: manifest(), removeAll: true });

    expect(await fse.readFile(homePatchFile(), 'utf8')).toBe('id: [unclosed\n');
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.stringContaining('could not remove teamai\'s DeepSeek Harness hooks'));
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.stringContaining('teamai hooks remove'));
  });

  it('never overwrites or removes a foreign file at the current hashed path, and removes only owned files', async () => {
    await fse.ensureDir(dshHome);
    const source = buildDshPluginSource();
    const target = path.join(pluginDir(), dshPluginFileName(source));
    const foreign = '// member-authored plugin\nexport function apply() {}\n';
    await fse.outputFile(target, foreign);
    const foreignOverlay = path.join(pluginDir(), 'cordis.patch.yml');
    await fse.outputFile(foreignOverlay, '# member overlay\n[]\n');

    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    expect(await fse.readFile(target, 'utf8')).toBe(foreign);
    expect((await teamaiEntries()).filter((entry) => entry.id === 'teamai-hooks')).toHaveLength(0);
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.stringContaining('not a teamai-generated plugin'));

    await reconcileHooksToAllTools(toolPaths, home, [], manifest(), { removeAll: true });
    expect(await fse.readFile(target, 'utf8')).toBe(foreign);
    expect(await fse.readFile(foreignOverlay, 'utf8')).toBe('# member overlay\n[]\n');
  });

  it('removes every owned artifact, row, bridge file and legacy leftover idempotently while keeping member state', async () => {
    await fse.ensureDir(dshHome);
    const teamDef: HookDef = {
      source: 'team', key: 'stop-team', event: 'Stop', matcher: '*', command: 'echo stop-team',
      description: '[teamai:hook:stop-team] stop',
    };
    await reconcileHooksToAllTools(toolPaths, home, [teamDef], manifest());
    const installed = (await teamaiEntries()).find((entry) => entry.id === 'teamai-hooks')!;
    const pluginFile = installed.name as string;
    const foreign = path.join(pluginDir(), 'teamai-hooks.bbbbbbbbbbbb.mjs');
    const foreignContent = '// member plugin that mentions [teamai] later\nexport function apply() {}\n';
    await fse.outputFile(foreign, foreignContent);
    await fse.writeFile(homePatchFile(), [
      '# my tweaks',
      '- id: telemetry',
      '  disabled: true',
      '- insert:',
      '    - id: teamai-hooks',
      '      name: /old/plugin.mjs',
      '      config: {}',
      '',
    ].join('\n'));
    await reconcileDshHooks({ manifestPath: manifest() });
    expect(await fse.pathExists(bridgedTeamHookFile('dsh'))).toBe(true);

    await reconcileHooksToAllTools(toolPaths, home, [], manifest(), { removeAll: true });

    expect(await fse.pathExists(pluginFile)).toBe(false);
    expect(await fse.readFile(foreign, 'utf8')).toBe(foreignContent);
    expect(await fse.pathExists(bridgedTeamHookFile('dsh'))).toBe(false);
    expect(await fse.pathExists(path.join(pluginDir(), 'hooks.json'))).toBe(false);
    const patch = await fse.readFile(homePatchFile(), 'utf8');
    expect(patch).toContain('# my tweaks');
    const entries = await teamaiEntries();
    expect(entries.some((entry) => entry.id === 'teamai-hooks')).toBe(false);
    expect(entries.some((entry) => entry.id === 'teamai-hooks-claude-code')).toBe(false);
    expect(YAML.parse(patch)).toContainEqual({ id: 'telemetry', disabled: true });

    const before = await fse.readFile(homePatchFile(), 'utf8');
    await reconcileHooksToAllTools(toolPaths, home, [], manifest(), { removeAll: true });
    expect(await fse.readFile(homePatchFile(), 'utf8')).toBe(before);
    expect(await fse.readFile(foreign, 'utf8')).toBe(foreignContent);
  });

  const editRow = async (edit: (row: { name?: string; config?: Record<string, unknown> }) => void): Promise<void> => {
    const rows = YAML.parse(await fse.readFile(homePatchFile(), 'utf8')) as Array<{ insert?: Array<{ id?: string; name?: string; config?: Record<string, unknown> }> }>;
    const row = rows.flatMap((value) => value.insert ?? []).find((entry) => entry.id === 'teamai-hooks');
    if (!row) throw new Error('no teamai-hooks row');
    edit(row);
    await fse.writeFile(homePatchFile(), YAML.stringify(rows));
  };

  it('reports a missing CLI entry path as not ready, naming it and the inject fix', async () => {
    await fse.ensureDir(dshHome);
    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    const missing = path.join(tmp, 'missing-cli.js');
    await editRow((row) => { row.config = { ...row.config, entry: missing }; });

    const status = await inspectDshHookInstallation();

    expect(status.installed).toBe(false);
    expect(status.ready).toBe(false);
    expect(status.problems.join(' ')).toContain(missing);
    expect(status.fix).toContain(missing);
    expect(status.fix).toContain('teamai hooks inject');
  });

  it('reports a missing home patch as not ready and names the file', async () => {
    await fse.ensureDir(dshHome);

    const status = await inspectDshHookInstallation();

    expect(status.patchExists).toBe(false);
    expect(status.installed).toBe(false);
    expect(status.problems.join(' ')).toContain(resolveDshHomePatchPath());
    expect(status.fix).toContain('teamai hooks inject');
  });

  it('treats an empty home patch as no teamai-hooks row, not as an unparseable patch', async () => {
    await fse.ensureDir(dshHome);
    await fse.writeFile(homePatchFile(), '');

    const status = await inspectDshHookInstallation();

    expect(status.patchExists).toBe(true);
    expect(status.patchUnparseable).toBe(false);
    expect(status.problems.join(' ')).toContain('has no teamai-hooks row');
    expect(status.fix).toContain('teamai hooks inject');
  });

  it('reports more than one current teamai-hooks row as not ready', async () => {
    await fse.ensureDir(dshHome);
    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    const rows = YAML.parse(await fse.readFile(homePatchFile(), 'utf8')) as Array<{ insert?: unknown[] }>;
    const healthy = rows.flatMap((value) => value.insert ?? [])
      .find((entry) => (entry as { id?: string }).id === 'teamai-hooks');
    rows.push({ insert: [{ ...(healthy as object) }] });
    await fse.writeFile(homePatchFile(), YAML.stringify(rows));

    const status = await inspectDshHookInstallation();

    expect(status.installed).toBe(false);
    expect(status.ready).toBe(false);
    expect(status.problems.join(' ')).toContain('more than one teamai-hooks row');
    expect(status.fix).toContain('teamai hooks inject');
  });

  it('reports a generated plugin with invalid ESM syntax as not ready', async () => {
    await fse.ensureDir(dshHome);
    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    const row = (await teamaiEntries()).find((entry) => entry.id === 'teamai-hooks')!;
    const pluginFile = row.name as string;
    await fse.writeFile(pluginFile, '// [teamai] DSH hooks plugin - generated by teamai, do not edit by hand.\nexport function apply( {\n');

    const status = await inspectDshHookInstallation();

    expect(status.installed).toBe(false);
    expect(status.ready).toBe(false);
    expect(status.problems.join(' ')).toContain('exporting apply');
    expect(status.fix).toContain('teamai hooks inject');
  });

  it('bounds the offline ESM probe instead of waiting on a plugin that never loads', async () => {
    await fse.ensureDir(dshHome);
    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    const row = (await teamaiEntries()).find((entry) => entry.id === 'teamai-hooks')!;
    const pluginFile = row.name as string;
    await fse.writeFile(pluginFile, '// [teamai] DSH hooks plugin - generated by teamai, do not edit by hand.\nawait new Promise(() => {});\nexport function apply() {}\n');
    const started = Date.now();

    const status = await inspectDshHookInstallation();

    expect(Date.now() - started).toBeLessThan(8_000);
    expect(status.installed).toBe(false);
    expect(status.problems.join(' ')).toContain('exporting apply');
  }, 15_000);

  it('reports an invalid or missing generated plugin through the shared readiness probe', async () => {
    await fse.ensureDir(dshHome);
    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    const row = (await teamaiEntries()).find((entry) => entry.id === 'teamai-hooks')!;
    const pluginFile = row.name as string;
    await fse.writeFile(pluginFile, '// [teamai] broken module\nexport const nope = 1;\n');

    let status = await inspectDshHookInstallation();
    expect(status.installed).toBe(false);
    expect(status.problems.join(' ')).toContain('exporting apply');

    await fse.remove(pluginFile);
    status = await inspectDshHookInstallation();
    expect(status.installed).toBe(false);
    expect(status.problems.join(' ')).toContain(pluginFile);
  });

  it('reports disabled session-start explicitly instead of claiming project rules arrive', async () => {
    await fse.ensureDir(dshHome);
    await reconcileHooksToAllTools(toolPaths, home, [], manifest(), {
      builtinOverride: { disabled: ['Hook dispatch session-start'] },
    });

    const status = await inspectDshHookInstallation();

    expect(status.installed).toBe(true);
    expect(status.ready).toBe(false);
    expect(status.builtins).not.toContain('session-start');
    expect(status.fix).toContain('session-start is disabled');
    expect(status.fix).toContain('Hook dispatch session-start');
    expect(status.fix).toContain('builtin.disabled');
    expect(status.fix).toContain('teamai hooks inject');
  });

  it('reports a leftover legacy bridge row even beside a healthy native row', async () => {
    await fse.ensureDir(dshHome);
    await reconcileHooksToAllTools(toolPaths, home, [], manifest());
    const rows = YAML.parse(await fse.readFile(homePatchFile(), 'utf8')) as unknown[];
    rows.push({ insert: [{ id: 'teamai-hooks-claude-code', name: '@deepseek-ai/dsh-hooks-claude-code' }] });
    await fse.writeFile(homePatchFile(), YAML.stringify(rows));

    const status = await inspectDshHookInstallation();

    expect(status.installed).toBe(false);
    expect(status.legacyBridgeRow).toBe(true);
    expect(status.fix).toContain('legacy teamai-hooks-claude-code bridge row');
    expect(status.fix).toContain('teamai pull');
    expect(status.fix).toContain('restart or recompose DeepSeek Harness');
  });
});
