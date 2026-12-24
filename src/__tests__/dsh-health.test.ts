import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import fse from 'fs-extra';

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  detectProjectConfig: vi.fn().mockResolvedValue(null),
  loadLocalConfig: vi.fn(),
  loadTeamConfig: vi.fn(),
  loadMemberSettings: vi.fn().mockResolvedValue({}),
  loadStateForScope: vi.fn().mockResolvedValue({}),
}));

vi.mock('@teamai/shared/log', () => ({
  log: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), success: vi.fn(), warn: vi.fn(), dim: vi.fn() },
  setStderrOnly: vi.fn(),
  isSilent: () => false,
  setSilent: vi.fn(),
}));

import { loadLocalConfig, loadTeamConfig } from '../config.js';
import { buildChecks, resolveDoctorContext } from '../doctor.js';
import {
  DSH_PROFILE_OVERRIDE_CHECK_NAME,
  DSH_SESSION_LOG_BYTE_BUDGET,
  DSH_SESSION_LOG_CHECK_NAME,
  DSH_SESSION_LOG_FILE_BYTE_BUDGET,
  DSH_SESSION_LOG_LIMIT,
  buildDshRuntimeHealthChecks,
  findDshProfileBridgeOverrides,
  scanDshSessionLogs,
} from '../dsh-health.js';
import type { LocalConfig, TeamaiConfig } from '../types.js';

const zstdCompressSync = (zlib as unknown as { zstdCompressSync?: (buffer: Buffer) => Buffer }).zstdCompressSync;
const hasZstd = typeof zstdCompressSync === 'function';

function compressZstd(buffer: Buffer): Buffer {
  if (!zstdCompressSync) throw new Error('zstd is unavailable in this Node.js runtime');

  return zstdCompressSync(buffer);
}

const eventLine = (type: string, data: Record<string, unknown>): string => JSON.stringify({ type, seq: 1, time: 1_700_000_000_000, data });
const invoked = (handlerId: string, point = 'PostToolUse', dialect = 'claude'): string => eventLine('hook/invoked', { turn: 1, point, dialect, handlerId });
const result = (handlerId: string, stderrSummary: string, extra: Record<string, unknown> = {}): string => eventLine('hook/result', {
  turn: 1, point: 'PostToolUse', handlerId, decision: 'pass', stderrSummary, durationMs: 500, ...extra,
});
const FILLER = `${JSON.stringify({ type: 'tool/result', data: { text: 'x'.repeat(1024) } })}\n`;
const ALC = 'windows-acl-run: AclSandbox init failed and 1 cleanup operation(s) also failed';
const WORKSPACE = 'Error: sandbox mode "workspace-write" is requested but no sandbox is configured';

describe('DeepSeek Harness runtime health', () => {
  let tmpDir: string;
  let homeDir: string;
  let dshHome: string;

  const sessionsDir = (): string => path.join(dshHome, 'sessions');
  const profilesDir = (): string => path.join(dshHome, 'profiles');
  const sessionFile = (id: string, extension = ''): string => path.join(sessionsDir(), '--project--', id, `session.v4.jsonl${extension}`);
  const profilePatch = (name: string): string => path.join(profilesDir(), name, 'cordis.patch.yml');

  async function writeSession(id: string, lines: string[], options: { extension?: string; mtime?: number } = {}): Promise<string> {
    const file = sessionFile(id, options.extension ?? '');
    await fse.outputFile(file, lines.length === 0 ? '' : `${lines.join('\n')}\n`);
    if (options.mtime !== undefined) await fse.utimes(file, new Date(options.mtime), new Date(options.mtime));

    return file;
  }

  async function writeProfile(name: string, text: string): Promise<string> {
    const file = profilePatch(name);
    await fse.outputFile(file, text);

    return file;
  }

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-dsh-health-'));
    homeDir = path.join(tmpDir, 'home');
    dshHome = path.join(homeDir, '.dsh');
    await fse.ensureDir(dshHome);
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('DSH_HOME', dshHome);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    await fse.remove(tmpDir);
  });

  it('finds recent Claude bridge AclSandbox and workspace-write hook failures by handlerId', async () => {
    const file = await writeSession('s1', [
      invoked('claude-acl', 'PostToolUse', 'claude'),
      result('claude-acl', ALC),
      invoked('claude-ws', 'PreToolUse', 'claude-code'),
      result('claude-ws', WORKSPACE, { point: 'PreToolUse' }),
      invoked('codex-1', 'PostToolUse', 'codex'),
      result('codex-1', ALC),
      result('orphan', ALC),
      invoked('healthy', 'PostToolUse', 'claude'),
      result('healthy', 'hook completed cleanly'),
      JSON.stringify({ type: 'user/message', data: { text: ALC } }),
      JSON.stringify({ type: 'assistant/message', data: { content: [{ type: 'text', text: 'AclSandbox init failed' }] } }),
    ]);

    const scan = await scanDshSessionLogs();

    expect(scan.failures.map((failure) => failure.handlerId)).toEqual(['claude-acl', 'claude-ws']);
    expect(scan.failures[0]).toMatchObject({ sessionFile: file, dialect: 'claude', point: 'PostToolUse', decision: 'pass' });
    expect(scan.failures[0]!.stderrSummary).toContain('AclSandbox');
    expect(scan.failures[1]).toMatchObject({ dialect: 'claude-code', point: 'PreToolUse' });
    expect(scan.failures[1]!.stderrSummary).toContain('workspace-write');
    expect(scan.bytesRead).toBeLessThanOrEqual(DSH_SESSION_LOG_BYTE_BUDGET);

    const checks = await buildDshRuntimeHealthChecks();
    const logCheck = checks.find((check) => check.name === DSH_SESSION_LOG_CHECK_NAME)!;

    expect(logCheck.source).toBe('local');
    expect(await logCheck.check()).toBe(false);
    expect(logCheck.fix).toContain('AclSandbox');
    expect(logCheck.fix).toContain('workspace-write');
    expect(logCheck.fix).toContain(file);
    expect(logCheck.fix).toContain('teamai pull');
    expect(logCheck.fix).toContain('restart or recompose DeepSeek Harness');
  });

  it('reports an unrelated healthy install as clean', async () => {
    await writeSession('healthy', [
      invoked('ok', 'PostToolUse', 'claude'),
      result('ok', 'hook completed cleanly'),
      invoked('codex', 'PostToolUse', 'codex'),
      result('codex', ALC),
      JSON.stringify({ type: 'tool/result', data: { text: 'AclSandbox init failed' } }),
    ]);
    await writeSession('not-a-session', [invoked('other'), result('other', ALC)], { extension: '.bak' });
    await writeProfile('desktop', '- id: telemetry\n  disabled: true\n- insert:\n    - id: member-plugin\n      name: member-package\n');
    await writeProfile('web', '- id: teamai-hooks\n  disabled: true\n');

    const scan = await scanDshSessionLogs();
    expect(scan.failures).toEqual([]);
    const profileOverrides = await findDshProfileBridgeOverrides();
    expect(profileOverrides).toEqual([]);

    const checks = await buildDshRuntimeHealthChecks();
    expect(checks.map((check) => check.name)).toEqual([DSH_SESSION_LOG_CHECK_NAME, DSH_PROFILE_OVERRIDE_CHECK_NAME]);
    for (const check of checks) {
      expect(check.source).toBe('local');
      expect(await check.check()).toBe(true);
      expect(check.fix).toBeUndefined();
    }
  });

  it.skipIf(!hasZstd)('reads compressed multi-frame zstd session logs safely', async () => {
    const lines = [
      invoked('compressed'),
      result('compressed', ALC),
    ];
    const compressed = Buffer.concat([
      compressZstd(Buffer.from(`${lines[0]}\n`)),
      compressZstd(Buffer.from(`${lines[1]}\n`)),
    ]);
    await fse.outputFile(sessionFile('compressed', '.zstd'), compressed);

    const scan = await scanDshSessionLogs();

    expect(scan.failures.map((failure) => failure.handlerId)).toEqual(['compressed']);
    expect(scan.bytesRead).toBeLessThanOrEqual(DSH_SESSION_LOG_BYTE_BUDGET);
  });

  it.skipIf(!hasZstd)('does not crash on a corrupt compressed session log', async () => {
    await fse.outputFile(sessionFile('corrupt', '.zstd'), Buffer.from('not a zstd frame'));

    const scan = await scanDshSessionLogs();

    expect(scan.failures).toEqual([]);
    expect(scan.scannedFiles).toEqual([sessionFile('corrupt', '.zstd')]);
  });

  it('only scans the newest capped number of session logs', async () => {
    const base = Date.now() - 60_000;
    await writeSession('old-failing', [invoked('old'), result('old', ALC)], { mtime: base });

    for (let index = 0; index < DSH_SESSION_LOG_LIMIT; index += 1) {
      await writeSession(`new-${index}`, [invoked('ok'), result('ok', 'clean')], { mtime: base + 1_000 + index });
    }

    const scan = await scanDshSessionLogs();

    expect(scan.scannedFiles).toHaveLength(DSH_SESSION_LOG_LIMIT);
    expect(scan.skippedFiles).toBe(1);
    expect(scan.failures).toEqual([]);
  });

  it('caps plain JSONL bytes per file so a late failure in an oversized decoy is not read', async () => {
    const padding = FILLER.repeat(Math.ceil((DSH_SESSION_LOG_BYTE_BUDGET + 4_096) / FILLER.length));
    const file = await writeSession('oversized', []);
    await fse.writeFile(file, `${padding}${invoked('late')}\n${result('late', ALC)}\n`);

    const scan = await scanDshSessionLogs();

    expect(scan.failures).toEqual([]);
    expect(scan.bytesRead).toBeLessThanOrEqual(DSH_SESSION_LOG_FILE_BYTE_BUDGET);
    expect(scan.bytesRead).toBeGreaterThan(0);
  });

  it.skipIf(!hasZstd)('caps decompressed zstd bytes per file so a late failure in an oversized decoy is not read', async () => {
    const padding = FILLER.repeat(Math.ceil((DSH_SESSION_LOG_BYTE_BUDGET + 4_096) / FILLER.length));
    await fse.outputFile(sessionFile('oversized', '.zstd'), compressZstd(Buffer.from(`${padding}${invoked('late')}\n${result('late', ALC)}\n`)));

    const scan = await scanDshSessionLogs();

    expect(scan.failures).toEqual([]);
    expect(scan.bytesRead).toBeLessThanOrEqual(DSH_SESSION_LOG_FILE_BYTE_BUDGET);
    expect(scan.bytesRead).toBeGreaterThan(0);
  });

  it('stops reading further logs once the total byte budget across files is spent', async () => {
    const base = Date.now() - 60_000;

    for (let index = 0; index < 4; index += 1) {
      const file = sessionFile(`total-budget-${index}`);
      await fse.outputFile(file, 'x'.repeat(1_500));
      await fse.utimes(file, new Date(base + index), new Date(base + index));
    }

    const scan = await scanDshSessionLogs({ byteBudget: 2_048 });

    expect(scan.bytesRead).toBe(2_048);
    expect(scan.scannedFiles).toHaveLength(2);
    expect(scan.skippedFiles).toBe(2);
  });

  it('ignores unknown hook lines and oversized decoy logs beyond the count limit', async () => {
    const base = Date.now() - 60_000;
    const padding = FILLER.repeat(Math.ceil((DSH_SESSION_LOG_BYTE_BUDGET + 4_096) / FILLER.length));
    const oldOversized = await writeSession('old-oversized', [], { mtime: base });
    await fse.writeFile(oldOversized, `${padding}${invoked('late')}\n${result('late', ALC)}\n`);
    await fse.utimes(oldOversized, new Date(base), new Date(base));
    for (let index = 0; index < DSH_SESSION_LOG_LIMIT; index += 1) {
      await writeSession(`new-${index}`, [invoked('ok'), result('ok', 'clean')], { mtime: base + 1_000 + index });
    }

    const scan = await scanDshSessionLogs();

    expect(scan.failures).toEqual([]);
    expect(scan.scannedFiles).toHaveLength(DSH_SESSION_LOG_LIMIT);
    expect(scan.bytesRead).toBeLessThanOrEqual(DSH_SESSION_LOG_BYTE_BUDGET);
  });

  it('reports leftover legacy profile rows read-only and leaves every profile file untouched', async () => {
    const text = '# my settings\n- id: member-only\n  disabled: true\n- id: teamai-hooks-claude-code\n  disabled: true\n- insert:\n    - id: teamai-hooks-claude-code\n      name: "@deepseek-ai/dsh-hooks-claude-code"\n';
    const file = await writeProfile('desktop', text);
    await writeProfile('web', '- id: telemetry\n  disabled: true\n');
    const before = await fse.stat(file);
    const entriesBefore = (await fse.readdir(profilesDir())).sort();

    const overrides = await findDshProfileBridgeOverrides();

    expect(overrides).toEqual([{ profile: 'desktop', path: file, rows: 2 }]);

    const checks = await buildDshRuntimeHealthChecks();
    const profileCheck = checks.find((check) => check.name === DSH_PROFILE_OVERRIDE_CHECK_NAME)!;

    expect(profileCheck.source).toBe('local');
    expect(await profileCheck.check()).toBe('warn');
    expect(profileCheck.fix).toContain(file);
    expect(profileCheck.fix).toContain('redundant');
    expect(profileCheck.fix).toContain('by hand');
    expect(profileCheck.fix).toContain('never edits');
    expect(await fse.readFile(file, 'utf8')).toBe(text);
    expect((await fse.stat(file)).mtimeMs).toBe(before.mtimeMs);
    expect((await fse.readdir(profilesDir())).sort()).toEqual(entriesBefore);
  });

  it('tolerates a profile patch with YAML tags and ignores unrelated profile ids', async () => {
    await writeProfile('desktop', '- id: telemetry\n  handler: !!js/function |\n    function () { return true; }\n');
    await writeProfile('web', '- id: teamai-hooks\n  config:\n    entry: /old/cli.js\n');

    expect(await findDshProfileBridgeOverrides()).toEqual([]);
    const checks = await buildDshRuntimeHealthChecks();
    const profileCheck = checks.find((check) => check.name === DSH_PROFILE_OVERRIDE_CHECK_NAME)!;

    expect(await profileCheck.check()).toBe(true);
    expect(profileCheck.fix).toBeUndefined();
  });

  it('runs the runtime-health checks for doctor in user scope without team rules, but not in the post-pull pass', async () => {
    const repoPath = path.join(tmpDir, 'team-repo');
    const localConfig = {
      repo: { localPath: repoPath, remote: 'https://example.invalid/team.git' },
      username: 'member',
      scope: 'user',
      additionalRoles: [],
    } as unknown as LocalConfig;
    const teamConfig = {
      team: 'test',
      description: '',
      repo: 'team/repo',
      provider: 'git',
      reviewers: [],
      toolPaths: { claude: { skills: '.claude/skills' } },
      sharing: { skills: {}, rules: { enforced: [] }, docs: { localDir: '' }, env: { injectShellProfile: false } },
    } as unknown as TeamaiConfig;
    vi.mocked(loadLocalConfig).mockResolvedValue(localConfig);
    vi.mocked(loadTeamConfig).mockResolvedValue(teamConfig);

    const ctx = await resolveDoctorContext();
    if (!ctx) throw new Error('expected a resolved doctor context');

    const doctorNames = (await buildChecks(ctx, 'doctor')).map((check) => check.name);
    const pullNames = (await buildChecks(ctx, 'pull')).map((check) => check.name);

    expect(doctorNames).toContain(DSH_SESSION_LOG_CHECK_NAME);
    expect(doctorNames).toContain(DSH_PROFILE_OVERRIDE_CHECK_NAME);
    expect(pullNames).not.toContain(DSH_SESSION_LOG_CHECK_NAME);
    expect(pullNames).not.toContain(DSH_PROFILE_OVERRIDE_CHECK_NAME);
    const logCheck = (await buildChecks(ctx, 'doctor')).find((check) => check.name === DSH_SESSION_LOG_CHECK_NAME)!;
    expect(logCheck.source).toBe('local');
  });
});
