/**
 * Bounded, read-only DeepSeek Harness runtime health: recent session-log hook
 * results from the retired Claude bridge, and leftover profile patch rows.
 */

import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { Transform } from 'node:stream';
import zlib from 'node:zlib';
import YAML from 'yaml';
import { z } from 'zod';
import { openRegularFile } from '@teamai/shared/regular-file';
import type { Check, CheckOutcome } from './doctor.js';
import { DSH_LEGACY_BRIDGE_ID, DSH_LEGACY_BRIDGE_PACKAGE, DSH_PATCH_FILE } from './dsh-hooks.js';
import { toolHome } from './tool-home.js';
import { listDirs, listFilesRecursive, readFileSafe } from './utils/fs.js';

/** How many of the newest DSH session log files doctor reads. */
export const DSH_SESSION_LOG_LIMIT = 8;

/** Read (plain JSONL) or decompressed (zstd) bytes doctor spends on one session log. */
export const DSH_SESSION_LOG_FILE_BYTE_BUDGET = 512 * 1024;

/** Total read (plain JSONL) or decompressed (zstd) bytes doctor spends across the newest logs. */
export const DSH_SESSION_LOG_BYTE_BUDGET = 2 * 1024 * 1024;

export const DSH_SESSION_LOG_CHECK_NAME = 'DeepSeek Harness session logs show no recent Claude hook bridge AclSandbox or workspace-write failures';
export const DSH_PROFILE_OVERRIDE_CHECK_NAME = 'DeepSeek Harness profile patches have no leftover teamai-hooks-claude-code rows';

const SESSION_LOG_FILE = /^session\.v\d+\.jsonl(?:\.zstd)?$/;
const CLAUDE_DIALECTS = new Set(['claude', 'claude-code']);
const BRIDGE_FAILURE_MARKERS = ['AclSandbox', 'sandbox mode "workspace-write" is requested'];

const HookLineSchema = z.object({
  type: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

const HookInvokedSchema = z.object({
  dialect: z.string(),
  handlerId: z.string(),
  point: z.string().optional(),
});

const HookResultSchema = z.object({
  handlerId: z.string(),
  point: z.string().optional(),
  decision: z.string().optional(),
  stderrSummary: z.string().optional(),
  durationMs: z.number().optional(),
});

export interface DshBridgeHookFailure {
  sessionFile: string;
  handlerId: string;
  point: string;
  dialect: string;
  decision: string;
  stderrSummary: string;
  durationMs: number;
}

export interface DshSessionLogScan {
  sessionsDir: string;
  scannedFiles: string[];
  skippedFiles: number;
  zstdSkipped: number;
  bytesRead: number;
  failures: DshBridgeHookFailure[];
}

export interface DshSessionLogScanOptions {
  sessionsDir?: string;
  limit?: number;
  byteBudget?: number;
  fileByteBudget?: number;
}

export interface DshProfileBridgeOverride {
  profile: string;
  path: string;
  rows: number;
}

function scanHookLines(text: string, sessionFile: string, failures: DshBridgeHookFailure[]): void {
  const invocations = new Map<string, { dialect: string; point: string }>();

  for (const line of text.split('\n')) {
    if (!line.includes('hook/')) continue;
    let raw: unknown;

    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }

    const parsed = HookLineSchema.safeParse(raw);

    if (!parsed.success) continue;
    const data = parsed.data.data ?? parsed.data;

    if (parsed.data.type === 'hook/invoked') {
      const invoked = HookInvokedSchema.safeParse(data);

      if (invoked.success) invocations.set(invoked.data.handlerId, { dialect: invoked.data.dialect, point: invoked.data.point ?? '' });
      continue;
    }

    if (parsed.data.type !== 'hook/result') continue;
    const result = HookResultSchema.safeParse(data);

    if (!result.success) continue;
    const stderr = result.data.stderrSummary ?? '';

    if (!BRIDGE_FAILURE_MARKERS.some((marker) => stderr.includes(marker))) continue;
    const invocation = invocations.get(result.data.handlerId);

    if (invocation === undefined || !CLAUDE_DIALECTS.has(invocation.dialect)) continue;
    failures.push({
      sessionFile,
      handlerId: result.data.handlerId,
      point: result.data.point ?? invocation.point,
      dialect: invocation.dialect,
      decision: result.data.decision ?? '',
      stderrSummary: stderr,
      durationMs: result.data.durationMs ?? 0,
    });
  }
}

async function readPrefix(file: string, length: number): Promise<Buffer> {
  const handle = await openRegularFile(file);

  try {
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;

    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);

      if (bytesRead === 0) break;
      offset += bytesRead;
    }

    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function newZstdDecompressor(): Transform | null {
  // SAFETY: Node exposes zstd stream functions at runtime, while the bundled Node 20 types omit them.
  const zlibWithZstd = zlib as typeof zlib & { createZstdDecompress?: () => Transform };
  const factory = zlibWithZstd.createZstdDecompress;

  return factory === undefined ? null : factory.call(zlibWithZstd);
}

function decompressCapped(buffer: Buffer, cap: number, stream: Transform): Promise<{ text: string; bytes: number }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      stream.destroy();
      resolve({ text: Buffer.concat(chunks).toString('utf8'), bytes: size });
    };

    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      const take = chunk.length > cap - size ? chunk.subarray(0, cap - size) : chunk;

      chunks.push(take);
      size += take.length;

      if (size >= cap) finish();
    });
    stream.on('end', finish);
    stream.on('error', finish);
    stream.end(buffer);
  });
}

export async function scanDshSessionLogs(options: DshSessionLogScanOptions = {}): Promise<DshSessionLogScan> {
  const sessionsDir = options.sessionsDir ?? path.join(toolHome('dsh'), 'sessions');
  const limit = Math.max(0, Math.floor(options.limit ?? DSH_SESSION_LOG_LIMIT));
  const byteBudget = Math.max(0, Math.floor(options.byteBudget ?? DSH_SESSION_LOG_BYTE_BUDGET));
  const fileByteBudget = Math.max(0, Math.floor(options.fileByteBudget ?? DSH_SESSION_LOG_FILE_BYTE_BUDGET));
  const perFile = Math.min(fileByteBudget, byteBudget);
  const scan: DshSessionLogScan = { sessionsDir, scannedFiles: [], skippedFiles: 0, zstdSkipped: 0, bytesRead: 0, failures: [] };

  const candidates = (await listFilesRecursive(sessionsDir))
    .filter((relative) => SESSION_LOG_FILE.test(path.basename(relative)));

  const found: Array<{ file: string; mtimeMs: number; size: number }> = [];

  for (const relative of candidates) {
    const file = path.resolve(sessionsDir, relative);

    try {
      const info = await stat(file);

      if (info.isFile()) found.push({ file, mtimeMs: info.mtimeMs, size: info.size });
    } catch {
      // The log vanished or is unreadable; it contributes nothing.
    }
  }

  found.sort((left, right) => right.mtimeMs - left.mtimeMs || left.file.localeCompare(right.file));
  const selected = found.slice(0, limit);
  scan.skippedFiles = found.length - selected.length;
  let remaining = byteBudget;

  for (const entry of selected) {
    const budgetForFile = Math.min(remaining, perFile);

    if (budgetForFile <= 0) {
      scan.skippedFiles += 1;
      continue;
    }

    let text: string;

    if (entry.file.endsWith('.zstd')) {
      const stream = newZstdDecompressor();

      if (stream === null) {
        scan.zstdSkipped += 1;
        continue;
      }

      let compressed: Buffer;

      try {
        compressed = await readPrefix(entry.file, Math.min(entry.size, budgetForFile));
      } catch {
        stream.destroy();
        continue;
      }

      const decompressed = await decompressCapped(compressed, budgetForFile, stream);

      remaining -= decompressed.bytes;
      scan.bytesRead += decompressed.bytes;
      text = decompressed.text;
    } else {
      let plain: Buffer;

      try {
        plain = await readPrefix(entry.file, Math.min(entry.size, budgetForFile));
      } catch {
        continue;
      }

      remaining -= plain.length;
      scan.bytesRead += plain.length;
      text = plain.toString('utf8');
    }

    scan.scannedFiles.push(entry.file);
    scanHookLines(text, entry.file, scan.failures);
  }

  return scan;
}

export async function findDshProfileBridgeOverrides(options: { profilesDir?: string } = {}): Promise<DshProfileBridgeOverride[]> {
  const profilesDir = options.profilesDir ?? path.join(toolHome('dsh'), 'profiles');
  const overrides: DshProfileBridgeOverride[] = [];

  for (const profile of (await listDirs(profilesDir)).sort()) {
    const file = path.join(profilesDir, profile, DSH_PATCH_FILE);
    const content = await readFileSafe(file);

    if (content === null) continue;
    let doc: YAML.Document;

    try {
      doc = YAML.parseDocument(content, { logLevel: 'silent' });
    } catch {
      continue;
    }

    if (doc.errors.length > 0 || !YAML.isSeq(doc.contents)) continue;
    let rows = 0;

    for (const row of doc.contents.items) {
      if (!YAML.isMap(row)) continue;

      if (row.get('id') === DSH_LEGACY_BRIDGE_ID) rows += 1;
      const insert = row.get('insert');

      if (!YAML.isSeq(insert)) continue;

      for (const entry of insert.items) {
        if (!YAML.isMap(entry)) continue;

        if (entry.get('id') === DSH_LEGACY_BRIDGE_ID || entry.get('name') === DSH_LEGACY_BRIDGE_PACKAGE) rows += 1;
      }
    }

    if (rows > 0) overrides.push({ profile, path: file, rows });
  }

  return overrides;
}

function bridgeFailureSummary(failures: DshBridgeHookFailure[]): string {
  const shown = failures.slice(0, 3).map((failure) => {
    const stderr = failure.stderrSummary.replace(/\s+/g, ' ').trim().slice(0, 240);

    return `${failure.sessionFile} (${failure.point}, handler ${failure.handlerId}): ${stderr}`;
  });

  const more = failures.length > shown.length ? `; and ${failures.length - shown.length} more` : '';

  return `${shown.join('; ')}${more}`;
}

/** Doctor-only checks: they read the newest session logs and profile patches, never write. */
export async function buildDshRuntimeHealthChecks(): Promise<Check[]> {
  const scan = await scanDshSessionLogs();
  const overrides = await findDshProfileBridgeOverrides();

  const logFix = scan.failures.length === 0
    ? undefined
    : `${scan.failures.length} recent DeepSeek Harness hook/result failure(s) came from the retired Claude hook bridge: ${bridgeFailureSummary(scan.failures)}. `
      + 'Run `teamai pull` to remove the retired teamai-hooks-claude-code row and load the native plugin, then restart or recompose DeepSeek Harness.';

  const profileFix = overrides.length === 0
    ? undefined
    : `The leftover - id: teamai-hooks-claude-code row in ${overrides.map((override) => `${override.path} (${override.rows} row${override.rows === 1 ? '' : 's'})`).join(', ')} `
      + 'targets the retired Claude hook bridge teamai no longer installs, so it is redundant: DeepSeek Harness skips it at boot. '
      + 'Delete the leftover row by hand at any time; teamai never edits profile cordis.patch.yml files.';

  const logCheck: Check = {
    name: DSH_SESSION_LOG_CHECK_NAME,
    source: 'local',
    check: async (): Promise<CheckOutcome> => scan.failures.length === 0,
  };

  if (logFix !== undefined) logCheck.fix = logFix;

  const profileCheck: Check = {
    name: DSH_PROFILE_OVERRIDE_CHECK_NAME,
    source: 'local',
    check: async (): Promise<CheckOutcome> => (overrides.length === 0 ? true : 'warn'),
  };

  if (profileFix !== undefined) profileCheck.fix = profileFix;

  return [logCheck, profileCheck];
}
