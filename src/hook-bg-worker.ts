import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { log } from '@teamai/shared/log';
import { readRegularFileSync } from '@teamai/shared/regular-file';
import { signalPid } from '@teamai/shared/process-group';
import type { LocalConfig } from './types.js';

export const BG_WORKER_PROTOCOL = 2;

const IDLE_TIMEOUT_DEFAULT_MS = 4_000;
const IDLE_ENV = 'TEAMAI_BG_WORKER_IDLE_MS';
const IDLE_ENV_SCHEMA = z.coerce.number().int().min(50).max(600_000);

export const BG_WORKER_ACK_TIMEOUT_MS = 3_800;

// Must exceed the longest post-tool-use background handler timeout (120s for local-agent/pull) plus margin.
export const BG_WORKER_PASS_TIMEOUT_MS = 135_000;
export const BG_WORKER_MAX_ENVELOPE_BYTES = 1_048_576;
export const BG_WORKER_MAX_PENDING_ITEMS = 64;

const STARTER_TIMEOUT_DEFAULT_MS = 8_000;
const HEARTBEAT_DEFAULT_MS = 1_000;
const DEAD_STARTER_GRACE_MS = 300;
const TMP_TTL_MS = 60_000;
const ABANDONED_PENDING_TTL_MS = 10 * 60 * 1_000;
const ABANDONED_DIR_TTL_MS = 60 * 60 * 1_000;
const POLL_DEFAULT_MS = 20;
const WITHDRAW_RETRIES = 3;
const WITHDRAW_RETRY_DELAY_MS = 15;

const ENTRY_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const TICKET_NAME_RE = /^gen-(\d+)\.ticket\.json$/;
const GEN_FILE_RE = /^gen-(\d+)\.(?:ticket|ready|hb|stop)\.json$/;

const GenerationTicketSchema = z.object({
  protocol: z.literal(BG_WORKER_PROTOCOL),
  generation: z.number().int().positive(),
  workerId: z.string().min(1),
  starterPid: z.number().int().positive(),
  createdAt: z.number(),
  starterDeadlineAt: z.number(),
});

export type GenerationTicket = z.infer<typeof GenerationTicketSchema>;

const GenerationReadySchema = z.object({
  protocol: z.literal(BG_WORKER_PROTOCOL),
  generation: z.number().int().positive(),
  workerId: z.string().min(1),
  workerPid: z.number().int().positive(),
  readyAt: z.number(),
});

export type GenerationReady = z.infer<typeof GenerationReadySchema>;

const GenerationHeartbeatSchema = z.object({
  protocol: z.literal(BG_WORKER_PROTOCOL),
  generation: z.number().int().positive(),
  workerId: z.string().min(1),
  workerPid: z.number().int().positive(),
  updatedAt: z.number(),
});

export type GenerationHeartbeat = z.infer<typeof GenerationHeartbeatSchema>;

export type BgWorkerStopReason = 'idle' | 'spawn-failed' | 'superseded' | 'handler-timeout' | 'pass-timeout';

export type BgWorkerTerminateReason = 'handler-timeout' | 'pass-timeout';

const GenerationStopSchema = z.object({
  protocol: z.literal(BG_WORKER_PROTOCOL),
  generation: z.number().int().positive(),
  workerId: z.string().min(1),
  reason: z.enum(['idle', 'spawn-failed', 'superseded', 'handler-timeout', 'pass-timeout']),
  stoppedAt: z.number(),
});

export type GenerationStop = z.infer<typeof GenerationStopSchema>;

export const BgWorkerEnvelopeSchema = z.object({
  protocol: z.literal(BG_WORKER_PROTOCOL),
  dispatchId: z.string().regex(/^[0-9a-f-]{36}$/),
  event: z.string().min(1),
  tool: z.string().min(1),
  matcher: z.string().min(1),
  payload: z.string(),
  home: z.string().min(1),
  submittedAt: z.number(),
});

export type BgWorkerEnvelope = z.infer<typeof BgWorkerEnvelopeSchema>;

export type BgWorkerSubmitOutcome = 'worker' | 'fallback' | 'unknown';

export interface BgWorkerSubmitRequest {
  readonly dir: string;
  readonly event: string;
  readonly tool: string;
  readonly matcher: string;
  readonly payload: string;
  readonly home: string;
}

export interface BgWorkerSubmitDeps {
  readonly spawnWorker: (workerId: string, remainingMs: number) => Promise<boolean>;
  readonly ackTimeoutMs?: number;
  readonly starterTimeoutMs?: number;
  readonly pollMs?: number;
  readonly maxEnvelopeBytes?: number;
  readonly maxPendingItems?: number;
}

export interface BgWorkerRunRequest {
  readonly dir: string;
  readonly workerId: string;
  readonly idleTimeoutMs?: number;
  readonly passTimeoutMs?: number;
  readonly pollMs?: number;
  readonly heartbeatMs?: number;
  readonly tmpTtlMs?: number;
  readonly abandonedPendingTtlMs?: number;
  readonly abandonedDirTtlMs?: number;
  readonly sweepBaseDir?: string;
}

export type BgWorkerEventOutcome = 'ok' | 'tainted' | void;

export interface BgWorkerRunDeps {
  readonly runEvent: (envelope: BgWorkerEnvelope) => Promise<BgWorkerEventOutcome>;
  readonly onTerminate?: (reason: BgWorkerTerminateReason) => void;
}

export interface LatestGenerationSnapshot {
  readonly generation: number;
  readonly ticket: GenerationTicket | null;
  readonly ready: GenerationReady | null;
  readonly stop: GenerationStop | null;
}

export function readBgWorkerIdleTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env[IDLE_ENV];

  if (raw === undefined || raw === '') return IDLE_TIMEOUT_DEFAULT_MS;
  const parsed = IDLE_ENV_SCHEMA.safeParse(raw);

  return parsed.success ? parsed.data : IDLE_TIMEOUT_DEFAULT_MS;
}

function errorCode(cause: unknown): string | undefined {
  const parsed = z.object({ code: z.string() }).safeParse(cause);

  return parsed.success ? parsed.data.code : undefined;
}

function messageOf(cause: unknown): string {
  const parsed = z.object({ message: z.string() }).safeParse(cause);

  return parsed.success ? parsed.data.message : 'unknown cause';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function safeRealpath(target: string): string | null {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}

function pathsFor(dir: string) {
  return {
    dir,
    pending: path.join(dir, 'pending'),
    tmp: path.join(dir, 'tmp'),
  };
}

type Layout = ReturnType<typeof pathsFor>;

function ticketPath(p: Layout, gen: number): string {
  return path.join(p.dir, `gen-${gen}.ticket.json`);
}

function readyPath(p: Layout, gen: number): string {
  return path.join(p.dir, `gen-${gen}.ready.json`);
}

function hbPath(p: Layout, gen: number): string {
  return path.join(p.dir, `gen-${gen}.hb.json`);
}

function stopPath(p: Layout, gen: number): string {
  return path.join(p.dir, `gen-${gen}.stop.json`);
}

function ensureLayout(dir: string): Layout {
  const p = pathsFor(dir);
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });

  for (const sub of [p.pending, p.tmp]) {
    fs.mkdirSync(sub, { recursive: true, mode: 0o700 });
  }

  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(p.dir, 0o700);
    } catch {
      // Permissions already restrict access or the filesystem ignores chmod.
    }
  }

  return p;
}

function readJsonWithSchema<T>(file: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(readRegularFileSync(file, 'utf8')));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

type GenerationRecord = GenerationTicket | GenerationReady | GenerationHeartbeat | GenerationStop;

function writeJsonAtomic(p: Layout, target: string, value: GenerationRecord): void {
  const tmp = path.join(p.tmp, `w-${randomUUID()}.json`);
  fs.writeFileSync(tmp, JSON.stringify(value), { encoding: 'utf8', flag: 'wx', mode: 0o600 });

  try {
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Temp file already removed.
    }

    throw error;
  }
}

/** Publish an immutable file without replacing an existing one; returns false on EEXIST. */
function publishImmutableJson(p: Layout, target: string, value: GenerationTicket): boolean {
  const tmp = path.join(p.tmp, `t-${randomUUID()}.json`);
  fs.writeFileSync(tmp, JSON.stringify(value), { encoding: 'utf8', flag: 'wx', mode: 0o600 });

  try {
    // Hard link from a completed temp file is atomic, never half-written, and fails with EEXIST if another starter won.
    fs.linkSync(tmp, target);

    return true;
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false;
    throw error;
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Temp file already removed.
    }
  }
}

function listEntries(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => ENTRY_NAME_RE.test(name));
  } catch {
    return [];
  }
}

function highestGeneration(p: Layout): number {
  let max = 0;

  try {
    for (const name of fs.readdirSync(p.dir)) {
      const match = TICKET_NAME_RE.exec(name);

      if (!match) continue;
      const gen = Number.parseInt(match[1], 10);

      if (Number.isSafeInteger(gen) && gen > max) max = gen;
    }
  } catch {
    return 0;
  }

  return max;
}

export function inspectLatestGeneration(dir: string): LatestGenerationSnapshot | null {
  const p = pathsFor(dir);
  const generation = highestGeneration(p);

  if (generation === 0) return null;

  return {
    generation,
    ticket: readJsonWithSchema(ticketPath(p, generation), GenerationTicketSchema),
    ready: readJsonWithSchema(readyPath(p, generation), GenerationReadySchema),
    stop: readJsonWithSchema(stopPath(p, generation), GenerationStopSchema),
  };
}

function findGenerationForWorker(p: Layout, workerId: string): number | null {
  let matched = 0;

  try {
    for (const name of fs.readdirSync(p.dir)) {
      const match = TICKET_NAME_RE.exec(name);

      if (!match) continue;
      const gen = Number.parseInt(match[1], 10);
      const ticket = readJsonWithSchema(path.join(p.dir, name), GenerationTicketSchema);

      if (ticket && ticket.workerId === workerId && gen > matched) matched = gen;
    }
  } catch {
    return null;
  }

  return matched > 0 ? matched : null;
}

function needsElection(latest: LatestGenerationSnapshot | null, now: number): boolean {
  if (!latest) return true;

  if (latest.stop) return true;

  if (latest.ready) {
    // Never preempt a live worker because a legitimate handler is still running.
    return signalPid(latest.ready.workerPid, 0) === 'gone';
  }

  if (!latest.ticket) return true;

  if (now >= latest.ticket.starterDeadlineAt) return true;

  return signalPid(latest.ticket.starterPid, 0) === 'gone' && now - latest.ticket.createdAt > DEAD_STARTER_GRACE_MS;
}

function writeStopMarker(p: Layout, generation: number, workerId: string, reason: BgWorkerStopReason): void {
  const stop: GenerationStop = {
    protocol: BG_WORKER_PROTOCOL,
    generation,
    workerId,
    reason,
    stoppedAt: Date.now(),
  };

  try {
    writeJsonAtomic(p, stopPath(p, generation), stop);
  } catch (error) {
    log.debug(`hook-bg-worker: stop marker write failed: ${messageOf(error)}`);
  }
}

function isActiveOwner(p: Layout, generation: number, workerId: string): boolean {
  if (highestGeneration(p) !== generation) return false;

  if (fs.existsSync(stopPath(p, generation))) return false;
  const ticket = readJsonWithSchema(ticketPath(p, generation), GenerationTicketSchema);

  return ticket !== null && ticket.workerId === workerId;
}

export function bgWorkerBaseDir(): string {
  const userKey = createHash('sha256').update(os.userInfo().username).digest('hex').slice(0, 16);

  return path.join(os.tmpdir(), 'teamai-bg-workers', userKey);
}

export interface BgWorkerScopeIdentity {
  readonly scopeKey: string;
  readonly tool: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly home: string;
  readonly installKey: string;
}

export function scopeIdentityOf(config: LocalConfig | null): string {
  if (!config) return 'no-scope';
  const localPath = safeRealpath(config.repo.localPath) ?? path.resolve(config.repo.localPath);
  const root = config.projectRoot ? (safeRealpath(config.projectRoot) ?? config.projectRoot) : '';

  return JSON.stringify({
    scope: config.scope,
    kind: config.repo.kind ?? 'git',
    localPath,
    remote: config.repo.remote,
    url: config.repo.url ?? '',
    projectRoot: root,
  });
}

export function computeBgWorkerDir(identity: BgWorkerScopeIdentity, baseDir = bgWorkerBaseDir()): string | null {
  if (!identity.sessionId || !identity.installKey || !identity.home) return null;
  const canonicalCwd = safeRealpath(identity.cwd);

  if (!canonicalCwd) return null;
  const parts = [os.userInfo().username, identity.installKey, identity.scopeKey, identity.tool, identity.sessionId, canonicalCwd];
  const key = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);

  return path.join(baseDir, key);
}

type WithdrawResult = 'withdrawn' | 'already-consumed' | 'unknown';

async function withdrawPending(p: Layout, dispatchId: string): Promise<WithdrawResult> {
  const file = path.join(p.pending, `${dispatchId}.json`);

  for (let attempt = 0; attempt < WITHDRAW_RETRIES; attempt++) {
    try {
      // Only a successful unlink proves no worker consumed this envelope.
      fs.unlinkSync(file);

      return 'withdrawn';
    } catch (error) {
      const code = errorCode(error);

      if (code === 'ENOENT') return 'already-consumed';

      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt + 1 < WITHDRAW_RETRIES) {
        await sleep(WITHDRAW_RETRY_DELAY_MS);
        continue;
      }

      log.debug(`hook-bg-worker: pending withdraw ambiguous (${code ?? messageOf(error)}) for ${dispatchId}`);

      return 'unknown';
    }
  }

  return 'unknown';
}

type ElectResult = 'started' | 'already-starting' | 'spawn-failed';

async function tryElectGeneration(
  p: Layout,
  nextGen: number,
  spawnWorker: (workerId: string, remainingMs: number) => Promise<boolean>,
  starterTimeoutMs: number,
  remainingMs: number,
): Promise<ElectResult> {
  const workerId = randomUUID();
  const now = Date.now();

  const ticket: GenerationTicket = {
    protocol: BG_WORKER_PROTOCOL,
    generation: nextGen,
    workerId,
    starterPid: process.pid,
    createdAt: now,
    starterDeadlineAt: now + starterTimeoutMs,
  };

  if (!publishImmutableJson(p, ticketPath(p, nextGen), ticket)) return 'already-starting';

  let ok = false;

  try {
    ok = await spawnWorker(workerId, remainingMs);
  } catch (error) {
    log.debug(`hook-bg-worker: worker spawn threw: ${messageOf(error)}`);
    ok = false;
  }

  if (ok) return 'started';

  writeStopMarker(p, nextGen, workerId, 'spawn-failed');

  return 'spawn-failed';
}

export async function submitBackgroundToWorker(
  request: BgWorkerSubmitRequest,
  deps: BgWorkerSubmitDeps,
): Promise<BgWorkerSubmitOutcome> {
  const maxBytes = deps.maxEnvelopeBytes ?? BG_WORKER_MAX_ENVELOPE_BYTES;
  const maxPending = deps.maxPendingItems ?? BG_WORKER_MAX_PENDING_ITEMS;
  const dispatchId = randomUUID();

  const envelope: BgWorkerEnvelope = {
    protocol: BG_WORKER_PROTOCOL,
    dispatchId,
    event: request.event,
    tool: request.tool,
    matcher: request.matcher,
    payload: request.payload,
    home: request.home,
    submittedAt: Date.now(),
  };

  const serialized = JSON.stringify(envelope);

  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    log.debug(`hook-bg-worker: envelope exceeds ${maxBytes} bytes; using single-shot fallback`);

    return 'fallback';
  }

  let p: Layout;

  try {
    p = ensureLayout(request.dir);
  } catch (error) {
    log.debug(`hook-bg-worker: queue directory unavailable: ${messageOf(error)}`);

    return 'fallback';
  }

  if (listEntries(p.pending).length >= maxPending) {
    log.debug(`hook-bg-worker: pending queue reached limit (${maxPending}); using single-shot fallback`);

    return 'fallback';
  }

  const pendingFile = path.join(p.pending, `${dispatchId}.json`);
  const tmp = path.join(p.tmp, `${dispatchId}-${randomUUID()}.json`);

  // Pre-publish boundary: any failure here leaves nothing in pending/, so fallback is safe.
  try {
    fs.writeFileSync(tmp, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, pendingFile);
  } catch (error) {
    log.debug(`hook-bg-worker: envelope publish failed: ${messageOf(error)}`);

    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Temp file already gone.
    }

    return 'fallback';
  }

  // Post-publish boundary: once in pending/, fallback is ONLY allowed after a confirmed unlink.
  const ackTimeoutMs = deps.ackTimeoutMs ?? BG_WORKER_ACK_TIMEOUT_MS;
  const starterTimeoutMs = deps.starterTimeoutMs ?? STARTER_TIMEOUT_DEFAULT_MS;
  const pollMs = deps.pollMs ?? POLL_DEFAULT_MS;
  const deadline = Date.now() + ackTimeoutMs;

  try {
    for (;;) {
      if (!fs.existsSync(pendingFile)) return 'worker';
      const now = Date.now();
      const remaining = deadline - now;

      if (remaining <= 0) break;
      const latest = inspectLatestGeneration(p.dir);

      if (needsElection(latest, now)) {
        const nextGen = (latest?.generation ?? 0) + 1;
        const result = await tryElectGeneration(p, nextGen, deps.spawnWorker, starterTimeoutMs, remaining);

        if (result === 'spawn-failed') break;
      }

      const left = deadline - Date.now();

      if (left <= 0) break;
      await sleep(Math.min(pollMs, left));
    }
  } catch (error) {
    log.debug(`hook-bg-worker: post-publish coordination error: ${messageOf(error)}`);
  }

  if (!fs.existsSync(pendingFile)) return 'worker';
  const withdrawn = await withdrawPending(p, dispatchId);

  if (withdrawn === 'withdrawn') return 'fallback';

  if (withdrawn === 'already-consumed') return 'worker';

  return 'unknown';
}

function sweepTmp(tmpDir: string, now: number, ttlMs: number): void {
  let names: string[];

  try {
    names = fs.readdirSync(tmpDir);
  } catch {
    return;
  }

  for (const name of names) {
    const full = path.join(tmpDir, name);

    try {
      const stat = fs.lstatSync(full);

      if (stat.isSymbolicLink() || now - stat.mtimeMs < ttlMs) continue;
      fs.rmSync(full, { recursive: true, force: true });
    } catch {
      // Already removed.
    }
  }
}

function sweepPriorGenerations(p: Layout, keepFromGen: number): void {
  let names: string[];

  try {
    names = fs.readdirSync(p.dir);
  } catch {
    return;
  }

  for (const name of names) {
    const match = GEN_FILE_RE.exec(name);

    if (!match) continue;
    const gen = Number.parseInt(match[1], 10);

    if (gen < keepFromGen) {
      try {
        fs.rmSync(path.join(p.dir, name), { force: true });
      } catch {
        // Already removed.
      }
    }
  }
}

function removeIfEmpty(dir: string): void {
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    // Not empty or already gone.
  }
}

function sweepSiblingWorkerDirs(
  baseDir: string,
  selfName: string,
  now: number,
  tmpTtlMs: number,
  abandonedPendingTtlMs: number,
  abandonedDirTtlMs: number,
): void {
  let entries: fs.Dirent[];

  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.name === selfName || entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const siblingDir = path.join(baseDir, entry.name);
    const sibling = pathsFor(siblingDir);
    sweepTmp(sibling.tmp, now, tmpTtlMs);

    const latest = inspectLatestGeneration(siblingDir);

    if (!needsElection(latest, now)) continue;

    for (const name of listEntries(sibling.pending)) {
      const full = path.join(sibling.pending, name);

      try {
        const stat = fs.lstatSync(full);

        if (!stat.isSymbolicLink() && now - stat.mtimeMs >= abandonedPendingTtlMs) {
          fs.rmSync(full, { force: true });
        }
      } catch {
        // Already removed.
      }
    }

    try {
      for (const name of fs.readdirSync(siblingDir)) {
        if (!GEN_FILE_RE.test(name)) continue;
        const full = path.join(siblingDir, name);
        const stat = fs.lstatSync(full);

        if (!stat.isSymbolicLink() && now - stat.mtimeMs >= abandonedDirTtlMs) {
          fs.rmSync(full, { force: true });
        }
      }

      const dirStat = fs.lstatSync(siblingDir);

      if (!dirStat.isSymbolicLink() && now - dirStat.mtimeMs >= abandonedDirTtlMs) {
        removeIfEmpty(sibling.pending);
        removeIfEmpty(sibling.tmp);
        removeIfEmpty(siblingDir);
      }
    } catch {
      // Sibling disappeared concurrently.
    }
  }
}

function oldestPendingEntry(p: Layout): string | null {
  const names = listEntries(p.pending);

  if (names.length === 0) return null;
  let bestName: string | null = null;
  let bestMtime = Number.POSITIVE_INFINITY;

  for (const name of names) {
    try {
      const mtime = fs.statSync(path.join(p.pending, name)).mtimeMs;

      if (mtime < bestMtime || (mtime === bestMtime && (bestName === null || name < bestName))) {
        bestMtime = mtime;
        bestName = name;
      }
    } catch {
      // Disappeared before stat.
    }
  }

  return bestName;
}

type ClaimOutcome =
  | { readonly kind: 'claimed'; readonly envelope: BgWorkerEnvelope }
  | { readonly kind: 'skip' }
  | { readonly kind: 'retry-later' }
  | { readonly kind: 'lost-ownership' };

function claimOnePending(p: Layout, generation: number, workerId: string, name: string): ClaimOutcome {
  if (!isActiveOwner(p, generation, workerId)) return { kind: 'lost-ownership' };
  const pendingFile = path.join(p.pending, name);
  let raw: string;

  try {
    raw = readRegularFileSync(pendingFile, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'skip' };
    log.debug(`hook-bg-worker: unreadable envelope ${name}: ${messageOf(error)}`);

    return { kind: 'skip' };
  }

  let parsedJson: unknown;

  try {
    parsedJson = JSON.parse(raw);
  } catch {
    log.debug(`hook-bg-worker: dropping malformed envelope ${name}`);
    fs.rmSync(pendingFile, { force: true });

    return { kind: 'skip' };
  }

  const parsed = BgWorkerEnvelopeSchema.safeParse(parsedJson);

  if (!parsed.success || `${parsed.data.dispatchId}.json` !== name) {
    log.debug(`hook-bg-worker: dropping invalid envelope ${name}`);
    fs.rmSync(pendingFile, { force: true });

    return { kind: 'skip' };
  }

  if (!isActiveOwner(p, generation, workerId)) return { kind: 'lost-ownership' };

  try {
    // Atomic unlink is simultaneously ACK to foreground and sole irrevocable execution right.
    fs.unlinkSync(pendingFile);

    return { kind: 'claimed', envelope: parsed.data };
  } catch (error) {
    const code = errorCode(error);

    if (code === 'ENOENT') return { kind: 'skip' };
    log.debug(`hook-bg-worker: claim unlink deferred (${code ?? messageOf(error)}) for ${name}`);

    return { kind: 'retry-later' };
  }
}

async function runPassWithWatchdog(
  envelope: BgWorkerEnvelope,
  passTimeoutMs: number,
  runEvent: (envelope: BgWorkerEnvelope) => Promise<BgWorkerEventOutcome>,
): Promise<'ok' | 'handler-timeout' | 'pass-timeout'> {
  let timer: NodeJS.Timeout | undefined;
  let watchdogFired = false;

  const passPromise = Promise.resolve()
    .then(() => runEvent(envelope))
    .then((outcome): 'ok' | 'handler-timeout' => (outcome === 'tainted' ? 'handler-timeout' : 'ok'))
    .catch((error): 'ok' => {
      log.debug(`hook-bg-worker: envelope pass failed: ${messageOf(error)}`);

      return 'ok';
    });

  const watchdogPromise = new Promise<'pass-timeout'>((resolve) => {
    timer = setTimeout(() => {
      watchdogFired = true;
      resolve('pass-timeout');
    }, passTimeoutMs);
  });

  try {
    const result = await Promise.race([passPromise, watchdogPromise]);

    return watchdogFired ? 'pass-timeout' : result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runBgWorker(request: BgWorkerRunRequest, deps: BgWorkerRunDeps): Promise<void> {
  try {
    process.chdir(os.tmpdir());
  } catch {
    return;
  }

  const p = ensureLayout(request.dir);
  const idleTimeoutMs = request.idleTimeoutMs ?? IDLE_TIMEOUT_DEFAULT_MS;
  const passTimeoutMs = request.passTimeoutMs ?? BG_WORKER_PASS_TIMEOUT_MS;
  const pollMs = request.pollMs ?? POLL_DEFAULT_MS;
  const heartbeatMs = request.heartbeatMs ?? HEARTBEAT_DEFAULT_MS;
  const tmpTtlMs = request.tmpTtlMs ?? TMP_TTL_MS;
  const abandonedPendingTtlMs = request.abandonedPendingTtlMs ?? ABANDONED_PENDING_TTL_MS;
  const abandonedDirTtlMs = request.abandonedDirTtlMs ?? ABANDONED_DIR_TTL_MS;

  const generation = findGenerationForWorker(p, request.workerId);

  if (generation === null || !isActiveOwner(p, generation, request.workerId)) return;

  const ready: GenerationReady = {
    protocol: BG_WORKER_PROTOCOL,
    generation,
    workerId: request.workerId,
    workerPid: process.pid,
    readyAt: Date.now(),
  };

  try {
    writeJsonAtomic(p, readyPath(p, generation), ready);
  } catch (error) {
    log.debug(`hook-bg-worker: ready marker write failed: ${messageOf(error)}`);

    return;
  }

  const bootNow = Date.now();
  sweepPriorGenerations(p, generation);
  sweepTmp(p.tmp, bootNow, tmpTtlMs);

  const parentDir = path.dirname(p.dir);

  const sweepDir = request.sweepBaseDir
    ?? (safeRealpath(parentDir) === safeRealpath(bgWorkerBaseDir()) ? parentDir : undefined);

  if (sweepDir) {
    sweepSiblingWorkerDirs(sweepDir, path.basename(p.dir), bootNow, tmpTtlMs, abandonedPendingTtlMs, abandonedDirTtlMs);
  }

  // Per-generation heartbeat file: even a paused old worker can never overwrite a successor generation's files.
  const heartbeat = setInterval(() => {
    try {
      if (!isActiveOwner(p, generation, request.workerId)) return;

      const hb: GenerationHeartbeat = {
        protocol: BG_WORKER_PROTOCOL,
        generation,
        workerId: request.workerId,
        workerPid: process.pid,
        updatedAt: Date.now(),
      };

      writeJsonAtomic(p, hbPath(p, generation), hb);
    } catch {
      // A missed heartbeat self-heals on the next tick.
    }
  }, heartbeatMs);

  heartbeat.unref();

  let terminatedOnTimeout = false;

  try {
    let lastActivity = Date.now();

    for (;;) {
      if (!isActiveOwner(p, generation, request.workerId)) {
        if (!fs.existsSync(stopPath(p, generation))) writeStopMarker(p, generation, request.workerId, 'superseded');

        return;
      }

      const nextName = oldestPendingEntry(p);

      if (nextName !== null) {
        const claim = claimOnePending(p, generation, request.workerId, nextName);

        if (claim.kind === 'lost-ownership') {
          if (!fs.existsSync(stopPath(p, generation))) writeStopMarker(p, generation, request.workerId, 'superseded');

          return;
        }

        if (claim.kind === 'skip') continue;

        if (claim.kind === 'retry-later') {
          await sleep(pollMs);
          continue;
        }

        const passOutcome = await runPassWithWatchdog(claim.envelope, passTimeoutMs, deps.runEvent);

        if (passOutcome === 'pass-timeout' || passOutcome === 'handler-timeout') {
          // Uncancelled async work may still touch process-global HOME/cwd/stdin: stop this generation and exit.
          terminatedOnTimeout = true;
          clearInterval(heartbeat);
          writeStopMarker(p, generation, request.workerId, passOutcome);
          deps.onTerminate?.(passOutcome);

          return;
        }

        try {
          process.chdir(os.tmpdir());
        } catch {
          // Keep idle cwd out of project checkouts.
        }

        lastActivity = Date.now();
        continue;
      }

      if (Date.now() - lastActivity >= idleTimeoutMs) {
        writeStopMarker(p, generation, request.workerId, 'idle');

        // Stop immediately without touching pending/ again; racing submitters elect the next generation.
        return;
      }

      await sleep(pollMs);
    }
  } finally {
    clearInterval(heartbeat);

    if (!terminatedOnTimeout) {
      try {
        process.chdir(os.tmpdir());
      } catch {
        // Idle cwd is never a worktree.
      }
    }
  }
}
