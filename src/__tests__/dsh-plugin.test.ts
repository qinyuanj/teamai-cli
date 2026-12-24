import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import {
  buildDshPluginSource,
  dshPluginFileName,
  isTeamaiDshPlugin,
  removeDshPluginFiles,
  syncDshPluginArtifact,
} from '../dsh-plugin.js';

const ALLOWED_IMPORTS = new Set(['node:child_process', 'node:crypto', 'node:fs', 'node:path']);

describe('native DSH Cordis plugin generator', () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'teamai-dsh-plugin-'));
  });

  afterEach(async () => {
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  it('generates a self-contained ESM Cordis plugin that imports only Node builtins and exports apply', async () => {
    const source = buildDshPluginSource({ teamHooksFile: path.join(tmp, 'team-hooks.json') });

    expect(source.startsWith('// [teamai]')).toBe(true);
    expect(source).toContain('export function apply(ctx, config)');
    expect(source).not.toContain('@deepseek-ai');
    expect(source).not.toMatch(/export\s+(?:const|let|var|\{[^}]*\})\s*(?:inject|Config)\b/);
    expect(source).not.toMatch(/\b(?:schemastery|package\.json|engines|peerDependencies)\b/);

    const imports = [...source.matchAll(/^import\s+[^;]*?from\s+["']([^"']+)["'];?$/gm)].map((match) => match[1]);

    expect(imports.length).toBeGreaterThan(0);
    for (const specifier of imports) {
      expect(specifier.startsWith('node:')).toBe(true);
      expect(ALLOWED_IMPORTS.has(specifier)).toBe(true);
    }

    const file = path.join(tmp, 'outside-node-modules', 'teamai-hooks.test.mjs');
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, source, 'utf8');
    expect(file).not.toContain('node_modules');

    const mod = await import(`${pathToFileURL(file).href}?case=generator`) as { apply?: unknown };
    expect(Object.keys(mod)).toEqual(['apply']);
    expect(typeof mod.apply).toBe('function');
  });

  it('versions the generated plugin file by the content hash of its source bytes', async () => {
    const source = buildDshPluginSource({ teamHooksFile: path.join(tmp, 'team-hooks.json') });
    const hash = createHash('sha256').update(Buffer.from(source, 'utf8')).digest('hex').slice(0, 12);
    const file = dshPluginFileName(source);

    expect(file).toBe(`teamai-hooks.${hash}.mjs`);

    const dir = path.join(tmp, 'plugins');
    const first = await syncDshPluginArtifact(dir, { source });

    expect(first.foreign).toBe(false);
    expect(first.changed).toBe(true);
    expect(first.artifact).toEqual({ path: path.join(dir, file), fileName: file, hash });
    expect(await fsp.readFile(first.artifact.path, 'utf8')).toBe(source);

    const again = await syncDshPluginArtifact(dir, { source });
    expect(again.changed).toBe(false);
    expect(again.removed).toEqual([]);
    expect(await fsp.readdir(dir)).toEqual([file]);
  });

  it('rotates to a new hash file and removes only superseded teamai-owned plugin files', async () => {
    const dir = path.join(tmp, 'plugins');
    const first = buildDshPluginSource({ teamHooksFile: path.join(tmp, 'one', 'team-hooks.json') });
    const second = buildDshPluginSource({ teamHooksFile: path.join(tmp, 'two', 'team-hooks.json') });
    const one = await syncDshPluginArtifact(dir, { source: first });
    const foreign = path.join(dir, 'teamai-hooks.aaaaaaaaaaaa.mjs');
    const foreignSource = '// user-authored plugin that only mentions [teamai] inside\nexport function apply() {}\n';
    await fsp.writeFile(foreign, foreignSource, 'utf8');
    await fsp.writeFile(path.join(dir, 'notes.txt'), 'keep', 'utf8');

    const two = await syncDshPluginArtifact(dir, { source: second });

    expect(two.changed).toBe(true);
    expect(two.removed).toEqual([one.artifact.path]);
    expect(fs.existsSync(one.artifact.path)).toBe(false);
    expect(await fsp.readFile(two.artifact.path, 'utf8')).toBe(second);
    expect(await fsp.readFile(foreign, 'utf8')).toBe(foreignSource);
    expect(await fsp.readFile(path.join(dir, 'notes.txt'), 'utf8')).toBe('keep');
  });

  it('never overwrites a foreign file that occupies the current hashed name', async () => {
    const dir = path.join(tmp, 'plugins');
    const source = buildDshPluginSource({ teamHooksFile: path.join(tmp, 'team-hooks.json') });
    const target = path.join(dir, dshPluginFileName(source));
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(target, '// someone else\nexport function apply() {}\n', 'utf8');

    const result = await syncDshPluginArtifact(dir, { source });

    expect(result.foreign).toBe(true);
    expect(result.changed).toBe(false);
    expect(await fsp.readFile(target, 'utf8')).toBe('// someone else\nexport function apply() {}\n');
  });

  it('removes generated plugin files only when the teamai marker begins the file', async () => {
    const dir = path.join(tmp, 'plugins');
    const source = buildDshPluginSource({ teamHooksFile: path.join(tmp, 'team-hooks.json') });
    const owned = await syncDshPluginArtifact(dir, { source });
    const foreign = path.join(dir, 'teamai-hooks.bbbbbbbbbbbb.mjs');
    await fsp.writeFile(foreign, '// a foreign file that mentions [teamai] later\n', 'utf8');

    expect(isTeamaiDshPlugin(source)).toBe(true);
    expect(isTeamaiDshPlugin(await fsp.readFile(foreign, 'utf8'))).toBe(false);

    expect(await removeDshPluginFiles(dir)).toEqual([owned.artifact.path]);
    expect(fs.existsSync(owned.artifact.path)).toBe(false);
    expect(fs.existsSync(foreign)).toBe(true);
  });
});
