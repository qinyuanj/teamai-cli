import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { log } from '@teamai/shared/log';
import { readRegularFileSync } from '@teamai/shared/regular-file';
import { signalPid } from '@teamai/shared/process-group';
import type { LocalConfig } from './types.js';

export const BG_WORKER_PROTOCOL = 1;

const IDLE_TIMEOUT_DEFAULT_MS = 4_000;
const IDLE_ENV = 'TEAMAI_BG_WORKER_IDLE_MS';
const IDLE_ENV_SCHEMA = z.coerce.number().int().min(50).max(600_000);

const ACK_TIMEOUT_DEFAULT_MS = 4_500;
const STARTER_TIMEOUT_DEFAULT_MS = 8_000;
const LOCK_TIMEOUT_DEFAULT_MS = 2_000;
const HEARTBEAT_DEFAULT_MS = 1_000;
const HEARTBEAT_STALE_MS = 30_000;
const LOCK_ORPHAN_AGE_MS = 3_000;
const DEAD_STARTER_GRACE_MS = 300;
const TMP_TTL_MS = 60_000;
const PASS_TIMEOUT_DEFAULT_MS = 60_000;
const POLL_DEFAULT_MS = 20;

const ENTRY_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;

const WorkerStateSchema = z.object({
  protocol: z.literal(BG_WORKER_PROTOCOL),
  phase: z.enum(['starting', 'ready', 'stopping']),
  workerId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  starterPid: z.number().int().positive(),
  starterToken: z.string().min(1),
  workerPid: z.number().int().positive().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  readyAt: z.number().optional(),
});

export type BgWorkerState = z.infer<typeof WorkerStateSchema>;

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

const LockOwnerSchema = z.object({
  token: z.string().min(1),
  pid: z.number().int().positive(),
  createdAt: z.number(),
});

export interface BgWorkerSubmitRequest {
  readonly dir: string;
  readonly event: string;
  readonly tool: string;
  readonly matcher: string;
  readonly payload: string;
  readonly home: string;
}

export interface BgWorkerSubmitDeps {
  readonly spawnWorker: (workerId: string) => Promise<boolean>;
  readonly ackTimeoutMs?: number;
  readonly starterTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
  readonly pollMs?: number;
}

export interface BgWorkerRunRequest {
  readonly dir: string;
  readonly workerId: string;
  readonly idleTimeoutMs?: number;
  readonly passTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
  readonly pollMs?: number;
  readonly heartbeatMs?: number;
}

export interface BgWorkerRunDeps {
  readonly runEvent: (envelope: BgWorkerEnvelope) => Promise<void>;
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
    state: path.join(dir, 'state.json'),
    lock: path.join(dir, 'lock'),
    owner: path.join(dir, 'lock', 'owner.json'),
    pending: path.join(dir, 'pending'),
    claimed: path.join(dir, 'claimed'),
    processing: path.join(dir, 'processing'),
    tmp: path.join(dir, 'tmp'),
  };
}

type Layout = ReturnType<typeof pathsFor>;

function ensureLayout(dir: string): Layout {
  const p = pathsFor(dir);
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });

  for (const sub of [p.pending, p.claimed, p.processing, p.tmp]) {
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

function readState(p: Layout): BgWorkerState | null {
  try {
    const parsed = WorkerStateSchema.safeParse(JSON.parse(readRegularFileSync(p.state, 'utf8')));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function writeStateAtomic(p: Layout, state: BgWorkerState): void {
  const tmp = path.join(p.tmp, `state-${randomUUID()}.json`);
  fs.writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', flag: 'wx', mode: 0o600 });

  try {
    fs.renameSync(tmp, p.state);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // The temp file is already gone.
    }

    throw error;
  }
}

function listEntries(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => ENTRY_NAME_RE.test(name));
  } catch {
    return [];
  }
}

async function reclaimStaleLock(p: Layout): Promise<void> {
  let stat: fs.Stats;

  try {
    stat = fs.statSync(p.lock);
  } catch {
    return;
  }

  const age = Date.now() - stat.mtimeMs;
  let ownerPid: number | undefined;

  try {
    const parsed = LockOwnerSchema.safeParse(JSON.parse(readRegularFileSync(p.owner, 'utf8')));

    if (parsed.success) ownerPid = parsed.data.pid;
  } catch {
    ownerPid = undefined;
  }

  const holderGone = ownerPid !== undefined && signalPid(ownerPid, 0) === 'gone' && age > DEAD_STARTER_GRACE_MS;
  const noOwner = ownerPid === undefined && age > LOCK_ORPHAN_AGE_MS;

  if (!holderGone && !noOwner) return;

  const tomb = path.join(p.tmp, `lock-tomb-${randomUUID()}`);

  try {
    fs.renameSync(p.lock, tomb);
    fs.rmSync(tomb, { recursive: true, force: true });
  } catch {
    // Another contender reclaimed it or the holder released it first.
  }
}

async function acquireLock(p: Layout, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    try {
      fs.mkdirSync(p.lock);
      const token = randomUUID();

      try {
        fs.writeFileSync(p.owner, JSON.stringify({ token, pid: process.pid, createdAt: Date.now() }), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      } catch (error) {
        // Without an owner record a reclaimer only acts after the orphan age, so this short lock stays safe.
        log.debug(`hook-bg-worker: lock owner record failed: ${messageOf(error)}`);
      }

      return token;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') return null;
      await reclaimStaleLock(p);
    }

    if (Date.now() >= deadline) return null;
    await sleep(25);
  }
}

async function releaseLock(p: Layout, token: string): Promise<void> {
  let owner: z.infer<typeof LockOwnerSchema> | null = null;

  try {
    const parsed = LockOwnerSchema.safeParse(JSON.parse(readRegularFileSync(p.owner, 'utf8')));

    if (parsed.success) owner = parsed.data;
  } catch {
    owner = null;
  }

  if (!owner || owner.token !== token) return;

  const tomb = path.join(p.tmp, `lock-tomb-${token}`);

  try {
    fs.renameSync(p.lock, tomb);
  } catch {
    return;
  }

  try {
    const moved = LockOwnerSchema.safeParse(JSON.parse(readRegularFileSync(path.join(tomb, 'owner.json'), 'utf8')));

    if (moved.success && moved.data.token === token) {
      fs.rmSync(tomb, { recursive: true, force: true });
    } else {
      fs.renameSync(tomb, p.lock);
    }
  } catch {
    try {
      fs.rmSync(tomb, { recursive: true, force: true });
    } catch {
      // Left for tmp cleanup.
    }
  }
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

function isAcked(p: Layout, dispatchId: string): boolean {
  return !fs.existsSync(path.join(p.pending, `${dispatchId}.json`));
}

function withdrawPending(p: Layout, dispatchId: string): boolean {
  const file = path.join(p.pending, `${dispatchId}.json`);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.unlinkSync(file);

      return true;
    } catch (error) {
      const code = errorCode(error);

      if (code === 'ENOENT') return false;

      if (attempt === 1) return false;
    }
  }

  return false;
}

function needsStartup(state: BgWorkerState | null, now: number, starterTimeoutMs: number): boolean {
  if (!state) return true;

  if (state.phase === 'stopping') return true;

  if (state.phase === 'starting') {
    if (now - state.updatedAt > starterTimeoutMs) return true;

    return signalPid(state.starterPid, 0) === 'gone' && now - state.updatedAt > DEAD_STARTER_GRACE_MS;
  }

  const pid = state.workerPid;

  if (pid === undefined || signalPid(pid, 0) === 'gone') return true;

  return now - state.updatedAt > HEARTBEAT_STALE_MS;
}

type StartResult = 'started' | 'already-starting' | 'spawn-failed';

async function ensureGenerationStarted(
  p: Layout,
  spawnWorker: (workerId: string) => Promise<boolean>,
  starterTimeoutMs: number,
  lockTimeoutMs: number,
): Promise<StartResult> {
  const token = await acquireLock(p, lockTimeoutMs);

  if (token === null) return 'already-starting';
  let workerId = '';
  let spawned = false;

  try {
    const current = readState(p);

    if (!needsStartup(current, Date.now(), starterTimeoutMs)) return 'already-starting';
    workerId = randomUUID();

    const next: BgWorkerState = {
      protocol: BG_WORKER_PROTOCOL,
      phase: 'starting',
      workerId,
      generation: (current?.generation ?? 0) + 1,
      starterPid: process.pid,
      starterToken: token,
      createdAt: current?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    };

    writeStateAtomic(p, next);
    spawned = true;
  } finally {
    await releaseLock(p, token);
  }

  if (!spawned || !workerId) return 'already-starting';
  let ok = false;

  try {
    ok = await spawnWorker(workerId);
  } catch (error) {
    log.debug(`hook-bg-worker: worker spawn threw: ${messageOf(error)}`);
    ok = false;
  }

  if (ok) return 'started';

  const cleanupToken = await acquireLock(p, lockTimeoutMs);

  if (cleanupToken !== null) {
    try {
      const current = readState(p);

      if (current && current.workerId === workerId && current.phase === 'starting') {
        writeStateAtomic(p, { ...current, phase: 'stopping', updatedAt: Date.now() });
      }
    } finally {
      await releaseLock(p, cleanupToken);
    }
  }

  return 'spawn-failed';
}

export async function submitBackgroundToWorker(
  request: BgWorkerSubmitRequest,
  deps: BgWorkerSubmitDeps,
): Promise<'worker' | 'fallback'> {
  let p: Layout;

  try {
    p = ensureLayout(request.dir);
  } catch (error) {
    log.debug(`hook-bg-worker: queue directory unavailable: ${messageOf(error)}`);

    return 'fallback';
  }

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

  const tmp = path.join(p.tmp, `${dispatchId}-${randomUUID()}.json`);

  try {
    fs.writeFileSync(tmp, JSON.stringify(envelope), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, path.join(p.pending, `${dispatchId}.json`));
  } catch (error) {
    log.debug(`hook-bg-worker: envelope publish failed: ${messageOf(error)}`);

    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Nothing left to clean.
    }

    return 'fallback';
  }

  const ackTimeoutMs = deps.ackTimeoutMs ?? ACK_TIMEOUT_DEFAULT_MS;
  const starterTimeoutMs = deps.starterTimeoutMs ?? STARTER_TIMEOUT_DEFAULT_MS;
  const lockTimeoutMs = deps.lockTimeoutMs ?? LOCK_TIMEOUT_DEFAULT_MS;
  const pollMs = deps.pollMs ?? POLL_DEFAULT_MS;
  const deadline = Date.now() + ackTimeoutMs;

  for (;;) {
    if (isAcked(p, dispatchId)) return 'worker';
    const now = Date.now();

    if (now >= deadline) break;

    if (needsStartup(readState(p), now, starterTimeoutMs)) {
      const result = await ensureGenerationStarted(p, deps.spawnWorker, starterTimeoutMs, lockTimeoutMs);

      if (result === 'spawn-failed') {
        return withdrawPending(p, dispatchId) ? 'fallback' : 'worker';
      }
    }

    const remaining = deadline - Date.now();

    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
  }

  if (isAcked(p, dispatchId)) return 'worker';

  // Atomic unlink decides ownership: only an unlink that removed the file proves the worker never claimed it.
  return withdrawPending(p, dispatchId) ? 'fallback' : 'worker';
}

function sweepTmp(p: Layout, now: number): void {
  let names: string[];

  try {
    names = fs.readdirSync(p.tmp);
  } catch {
    return;
  }

  for (const name of names) {
    const full = path.join(p.tmp, name);

    try {
      const stat = fs.lstatSync(full);

      if (now - stat.mtimeMs < TMP_TTL_MS) continue;
      fs.rmSync(full, { recursive: true, force: true });
    } catch {
      // Already removed.
    }
  }
}

function requeueClaimed(p: Layout): void {
  for (const name of listEntries(p.claimed)) {
    try {
      fs.renameSync(path.join(p.claimed, name), path.join(p.pending, name));
    } catch {
      // Lost a race with another mover; that mover owns it now.
    }
  }
}

function dropOrphanedProcessing(p: Layout): void {
  // Never replay a pass that a dead worker had already started.
  for (const name of listEntries(p.processing)) {
    try {
      fs.rmSync(path.join(p.processing, name), { force: true });
    } catch {
      // Already removed.
    }
  }
}

function claimPendingBatch(p: Layout): string[] {
  const names = listEntries(p.pending);
  const stamped: Array<{ name: string; mtime: number }> = [];

  for (const name of names) {
    try {
      stamped.push({ name, mtime: fs.statSync(path.join(p.pending, name)).mtimeMs });
    } catch {
      // Disappeared before stat.
    }
  }

  stamped.sort((a, b) => a.mtime - b.mtime);
  const claimed: string[] = [];

  for (const item of stamped) {
    try {
      fs.renameSync(path.join(p.pending, item.name), path.join(p.claimed, item.name));
      claimed.push(item.name);
    } catch {
      // Another generation's worker claimed it first; that worker owns it.
    }
  }

  return claimed;
}

function ownsWorker(p: Layout, workerId: string): boolean {
  const state = readState(p);

  return state !== null && state.workerId === workerId && state.phase === 'ready';
}

async function tryIdleExit(p: Layout, workerId: string, lockTimeoutMs: number): Promise<'exit' | 'busy' | 'work'> {
  const token = await acquireLock(p, lockTimeoutMs);

  if (token === null) return 'busy';

  try {
    const state = readState(p);

    if (!state || state.workerId !== workerId || state.phase !== 'ready') return 'exit';

    if (listEntries(p.pending).length > 0) return 'work';
    writeStateAtomic(p, { ...state, phase: 'stopping', updatedAt: Date.now() });

    return 'exit';
  } finally {
    await releaseLock(p, token);
  }
}

async function runOneEnvelope(
  p: Layout,
  workerId: string,
  name: string,
  passTimeoutMs: number,
  runEvent: (envelope: BgWorkerEnvelope) => Promise<void>,
): Promise<void> {
  const processingFile = path.join(p.processing, name);

  try {
    if (!ownsWorker(p, workerId)) return;
    fs.renameSync(path.join(p.claimed, name), processingFile);
  } catch {
    return;
  }

  try {
    const parsed = BgWorkerEnvelopeSchema.safeParse(JSON.parse(readRegularFileSync(processingFile, 'utf8')));

    if (!parsed.success || `${parsed.data.dispatchId}.json` !== name) {
      log.debug(`hook-bg-worker: dropping invalid envelope ${name}`);

      return;
    }

    let timer: NodeJS.Timeout | undefined;

    try {
      await Promise.race([
        runEvent(parsed.data),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, passTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (error) {
    log.debug(`hook-bg-worker: envelope pass failed: ${messageOf(error)}`);
  } finally {
    try {
      process.chdir(os.tmpdir());
    } catch {
      // Temp dir exists; never leave cwd in a project directory.
    }

    fs.rmSync(processingFile, { force: true });
  }
}

export async function runBgWorker(request: BgWorkerRunRequest, deps: BgWorkerRunDeps): Promise<void> {
  try {
    process.chdir(os.tmpdir());
  } catch {
    return;
  }

  const p = ensureLayout(request.dir);
  const lockTimeoutMs = request.lockTimeoutMs ?? LOCK_TIMEOUT_DEFAULT_MS;
  const idleTimeoutMs = request.idleTimeoutMs ?? IDLE_TIMEOUT_DEFAULT_MS;
  const passTimeoutMs = request.passTimeoutMs ?? PASS_TIMEOUT_DEFAULT_MS;
  const pollMs = request.pollMs ?? POLL_DEFAULT_MS;
  const heartbeatMs = request.heartbeatMs ?? HEARTBEAT_DEFAULT_MS;

  const token = await acquireLock(p, Math.max(lockTimeoutMs, 5_000));

  if (token === null) return;

  try {
    const state = readState(p);

    if (!state || state.workerId !== request.workerId || state.phase !== 'starting') return;

    sweepTmp(p, Date.now());
    requeueClaimed(p);
    dropOrphanedProcessing(p);

    const now = Date.now();

    const ready: BgWorkerState = {
      ...state,
      phase: 'ready',
      workerPid: process.pid,
      updatedAt: now,
      readyAt: now,
    };

    writeStateAtomic(p, ready);
  } finally {
    await releaseLock(p, token);
  }

  const heartbeat = setInterval(() => {
    try {
      const state = readState(p);

      if (state && state.workerId === request.workerId && state.phase === 'ready') {
        writeStateAtomic(p, { ...state, workerPid: process.pid, updatedAt: Date.now() });
      }
    } catch {
      // A missed heartbeat self-heals on the next tick.
    }
  }, heartbeatMs);

  heartbeat.unref();

  try {
    const queue: string[] = [];
    let lastActivity = Date.now();

    for (;;) {
      if (!ownsWorker(p, request.workerId)) return;

      const claimedNow = claimPendingBatch(p);

      if (claimedNow.length > 0) {
        for (const name of claimedNow) queue.push(name);

        lastActivity = Date.now();
      }

      const next = queue.shift();

      if (next !== undefined) {
        await runOneEnvelope(p, request.workerId, next, passTimeoutMs, deps.runEvent);
        lastActivity = Date.now();
        continue;
      }

      const now = Date.now();

      if (now - lastActivity >= idleTimeoutMs) {
        const decision = await tryIdleExit(p, request.workerId, lockTimeoutMs);

        if (decision === 'exit') return;
        lastActivity = Date.now();
      }

      await sleep(pollMs);
    }
  } finally {
    clearInterval(heartbeat);

    try {
      process.chdir(os.tmpdir());
    } catch {
      // Idle cwd is never a worktree.
    }
  }
}
