/* oxlint-disable teamai/no-unknown-parameters, teamai/no-runtime-typeof, teamai/no-unknown-returns, teamai/no-known-value-widening, teamai/regular-file-reads, teamai/step-path-writes, teamai/signal-owner, teamai/no-unsafe-dictionary-type -- the generated DSH plugin is self-contained program text: it bundles no zod or teamai helper, so it parses DSH payloads by hand at its boundary, reads the team-hooks file directly, and guards each child.kill with the child's pid */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface DshPluginRuntimeDefaults {
  builtins: readonly string[];
  timeouts: Readonly<Record<string, number>>;
}

export interface DshPluginRuntimeHost {
  spawn: typeof spawn;
  randomUUID: typeof randomUUID;
  fs: typeof fs;
  path: typeof path;
  process: NodeJS.Process;
  Buffer: typeof Buffer;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  teamHooksFile: string;
  defaults: DshPluginRuntimeDefaults;
}

export interface DshPluginContext {
  on(event: string, handler: (...args: unknown[]) => unknown): void;
  get?(name: string): unknown;
}

export interface DshPluginRuntimeModule {
  apply(ctx: DshPluginContext, config: unknown): void;
  decodeHookBlock(value: unknown, fallback: string): string | undefined;
  decodeHookContext(value: unknown): string | undefined;
  decodeTeamContext(value: unknown): string | undefined;
}

type PlainObject = Record<string, unknown>;

type Callable = (...args: unknown[]) => unknown;

type DshRun = { code: number | null; stdout: string };

/**
 * Build the DSH plugin runtime from the checked TypeScript source. The factory
 * is self-contained: the generated plugin stringifies it and supplies every
 * host dependency, so the shipped ESM imports only Node builtins.
 */
export function createDshPluginRuntime(host: DshPluginRuntimeHost): DshPluginRuntimeModule {
  const {
    spawn: spawnChild,
    randomUUID: newId,
    fs: nodeFs,
    path: pathModule,
    process: proc,
    Buffer: NodeBuffer,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    teamHooksFile,
    defaults,
  } = host;

  const DEFAULT_BUILTINS = defaults.builtins;
  const DEFAULT_TIMEOUT_SECONDS = defaults.timeouts;
  const STDOUT_LIMIT = 1024 * 1024;
  const STDERR_LIMIT = 64 * 1024;
  const TEAM_HOOKS_CAP_MS = 600000;
  const TIMER_MAX_MS = 2147483647;

  const isPlainObject = (value: unknown): value is PlainObject =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

  const objectOf = (value: unknown): PlainObject | undefined => isPlainObject(value) ? value : undefined;
  const isCallable = (value: unknown): value is Callable => typeof value === 'function';
  const arrayOf = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

  const nonEmptyString = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value : undefined;

  const textOf = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim().length > 0 ? value : undefined;

  const isAbsolutePath = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && pathModule.isAbsolute(value);

  const blockReasonOf = (value: unknown, fallback: string): string | undefined => {
    const obj = objectOf(value);

    if (!obj) return undefined;

    if (obj.block === true) return fallback;
    const block = textOf(obj.block);

    if (block !== undefined) return block;
    const specific = objectOf(obj.hookSpecificOutput);

    const denied = obj.decision === 'block' || obj.decision === 'deny'
      || (specific !== undefined && specific.permissionDecision === 'deny');

    if (!denied) return undefined;

    return textOf(specific ? specific.permissionDecisionReason : undefined)
      ?? textOf(obj.reason)
      ?? fallback;
  };

  const hookContextOf = (value: unknown): string | undefined => {
    const obj = objectOf(value);

    if (!obj) return undefined;
    const specific = objectOf(obj.hookSpecificOutput);

    return textOf(specific ? specific.additionalContext : undefined) ?? textOf(obj.additionalContext);
  };

  const teamContextOf = (value: unknown): string | undefined => {
    const obj = objectOf(value);

    return obj ? textOf(obj.context) : undefined;
  };

  const apply = (ctx: DshPluginContext, config: unknown): void => {
    try {
      const cfg = objectOf(config) ?? {};
      const ENTRY = nonEmptyString(cfg.entry);
      const configuredBuiltins: readonly unknown[] = Array.isArray(cfg.builtins) ? cfg.builtins : DEFAULT_BUILTINS;
      const builtins = new Set(configuredBuiltins.filter((name): name is string => typeof name === 'string'));
      const timeouts = objectOf(cfg.timeouts) ?? {};

      const isEnabled = (name: string): boolean => ENTRY !== undefined && builtins.has(name);

      const timeoutMs = (event: string): number => {
        const fallback = DEFAULT_TIMEOUT_SECONDS[event] || 10;
        const seconds = timeouts[event];
        const value = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : fallback;

        return Math.min(TIMER_MAX_MS, Math.max(1, Math.round(value * 1000)));
      };

      const sessionOf = (agent: unknown, exec: unknown): PlainObject | undefined => {
        const directAgent = objectOf(agent);
        const direct = directAgent ? objectOf(directAgent.session) : undefined;
        const hostObject = objectOf(exec);
        const hostAgent = hostObject ? objectOf(hostObject.agent) : undefined;
        const nested = hostAgent ? objectOf(hostAgent.session) : undefined;

        return direct ?? nested ?? undefined;
      };

      const sessionIdOf = (agent: unknown, exec: unknown): string | undefined => {
        const session = sessionOf(agent, exec);

        return session ? nonEmptyString(session.id) : undefined;
      };

      const transcriptOf = (agent: unknown, exec: unknown): string => {
        const session = sessionOf(agent, exec);

        if (!session) return '';
        const header = objectOf(session.header);
        const candidates = [session.transcriptPath, header ? header.transcriptPath : undefined, session.logPath];

        for (const candidate of candidates) {
          if (typeof candidate === 'string' && candidate.length > 0) return candidate;
        }

        return '';
      };

      const cwdOf = (agent: unknown, exec: unknown): string => {
        const session = sessionOf(agent, exec);

        if (session) {
          try {
            const getService = ctx.get;
            const service = isCallable(getService) ? getService.call(ctx, 'workingDirectory') : undefined;
            const serviceObject = objectOf(service);
            const getter = serviceObject ? serviceObject.get : undefined;
            const value = isCallable(getter) && serviceObject ? getter.call(serviceObject, session) : undefined;

            if (isAbsolutePath(value)) return value;
          } catch {}
        }

        const hostObject = objectOf(exec);
        const executionHost = hostObject ? objectOf(hostObject.host) : undefined;
        const hostCwd = executionHost ? executionHost.cwd : undefined;

        if (isAbsolutePath(hostCwd)) return hostCwd;
        const header = session ? objectOf(session.header) : undefined;
        const headerCwd = header ? header.cwd : undefined;

        if (isAbsolutePath(headerCwd)) return headerCwd;

        return proc.cwd();
      };

      const basePayload = (agent: unknown, exec: unknown): PlainObject => {
        const payload: PlainObject = { cwd: cwdOf(agent, exec), transcript_path: transcriptOf(agent, exec) };
        const sessionId = sessionIdOf(agent, exec);

        if (sessionId !== undefined) payload.session_id = sessionId;

        return payload;
      };

      const userMessage = (text: string) => {
        const block = Object.freeze({ type: 'text', text });
        const content = Object.freeze([block]);
        const source = Object.freeze({ kind: 'teamai-hooks' });

        return Object.freeze({ id: newId(), role: 'user', content, source });
      };

      const runChild = (args: string[], payload: PlainObject, limitMs: number): Promise<DshRun | null> => new Promise((resolve) => {
        if (ENTRY === undefined) return resolve(null);
        let child: ReturnType<typeof spawnChild> | undefined;
        let timer: ReturnType<typeof setTimer> | undefined;
        let settled = false;
        let outBytes = 0;
        let errBytes = 0;
        const out: Buffer[] = [];
        const onError = (): void => finish(null);

        const onClose = (code: number | null): void => {
          finish({ code, stdout: NodeBuffer.concat(out).toString('utf8') });
        };

        const onStdout = (chunk: unknown): void => {
          if (settled) return;
          const buffer = NodeBuffer.isBuffer(chunk) ? chunk : NodeBuffer.from(String(chunk));
          outBytes += buffer.length;

          if (outBytes > STDOUT_LIMIT) {
            try { if (child && child.pid !== undefined) child.kill(); } catch {}

            return finish(null);
          }

          out.push(buffer);
        };

        const onStderr = (chunk: unknown): void => {
          if (settled || errBytes > STDERR_LIMIT) return;
          errBytes += NodeBuffer.isBuffer(chunk) ? chunk.length : String(chunk).length;
        };

        const finish = (value: DshRun | null): void => {
          if (settled) return;
          settled = true;

          if (timer !== undefined) clearTimer(timer);

          try {
            if (child) {
              child.removeListener('error', onError);
              child.removeListener('close', onClose);

              if (child.stdout) child.stdout.removeListener('data', onStdout);

              if (child.stderr) child.stderr.removeListener('data', onStderr);
            }
          } catch {}

          try {
            if (child) {
              if (child.stdout) child.stdout.destroy();

              if (child.stderr) child.stderr.destroy();

              if (child.stdin) child.stdin.destroy();
            }
          } catch {}

          resolve(value);
        };

        try {
          child = spawnChild(proc.execPath, [ENTRY, 'hook-dispatch', ...args], {
            cwd: typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : proc.cwd(),
            shell: false,
            windowsHide: true,
            env: Object.assign({}, proc.env, { ELECTRON_RUN_AS_NODE: '1' }),
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch {
          return resolve(null);
        }

        timer = setTimer(() => {
          try { if (child && child.pid !== undefined) child.kill(); } catch {}

          finish(null);
        }, Math.min(TIMER_MAX_MS, Math.max(1, limitMs)));
        child.once('error', onError);
        child.once('close', onClose);

        if (child.stdout) child.stdout.on('data', onStdout);

        if (child.stderr) child.stderr.on('data', onStderr);

        if (child.stdin) child.stdin.on('error', () => {});

        try {
          if (child.stdin) child.stdin.end(JSON.stringify(payload));
        } catch {
          try { if (child.pid !== undefined) child.kill(); } catch {}

          finish(null);
        }
      });

      const dispatch = async (event: string, payload: PlainObject, extra: string[] | undefined, limitMs: number): Promise<DshRun | null> => {
        try {
          return await runChild([event, '--tool', 'dsh', ...(extra ?? [])], payload, limitMs);
        } catch {
          return null;
        }
      };

      const jsonValues = (text: string): unknown[] | undefined => {
        try {
          const value: unknown = JSON.parse(text);

          return [value];
        } catch {}

        const values: unknown[] = [];

        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();

          if (!trimmed) continue;

          try {
            const value: unknown = JSON.parse(trimmed);
            values.push(value);
          } catch {
            return undefined;
          }
        }

        return values.length > 0 ? values : undefined;
      };

      const parseReply = (run: DshRun | null | undefined): PlainObject | undefined => {
        if (!run) return undefined;
        const text = run.stdout.trim();

        if (!text) return undefined;
        const values = jsonValues(text);

        if (!values) return undefined;
        const objects: PlainObject[] = [];

        for (const value of values) {
          const obj = objectOf(value);

          if (obj) objects.push(obj);
        }

        if (objects.length === 0) return undefined;

        if (objects.length === 1) return objects[0];
        let block: string | undefined;
        const contexts: string[] = [];
        const teamContexts: string[] = [];

        for (const obj of objects) {
          const reason = blockReasonOf(obj, 'Blocked by teamai hook');

          if (block === undefined && reason !== undefined) block = reason;
          const context = hookContextOf(obj);

          if (context !== undefined) contexts.push(context);
          const teamContext = teamContextOf(obj);

          if (teamContext !== undefined) teamContexts.push(teamContext);
        }

        const reply: PlainObject = {};

        if (block !== undefined) reply.block = block;

        if (teamContexts.length > 0) reply.context = teamContexts.join('\n');

        if (contexts.length > 0) {
          const firstSpecific = objectOf(objects[0]!.hookSpecificOutput);
          reply.hookSpecificOutput = {
            hookEventName: firstSpecific && typeof firstSpecific.hookEventName === 'string' ? firstSpecific.hookEventName : 'SessionStart',
            additionalContext: contexts.join('\n'),
          };
        }

        return reply;
      };

      const contextOfBuiltin = (run: DshRun | null | undefined): string | undefined => {
        if (!run) return undefined;
        const text = run.stdout.trim();

        if (!text) return undefined;
        const values = jsonValues(text);

        if (values) {
          const parts: string[] = [];

          for (const value of values) {
            if (typeof value === 'string') {
              if (value.trim().length > 0) parts.push(value);
              continue;
            }

            const context = hookContextOf(value);

            if (context !== undefined) parts.push(context);
          }

          return parts.length > 0 ? parts.join('\n') : undefined;
        }

        return text.startsWith('{') || text.startsWith('[') ? undefined : text;
      };

      const stopReasonOf = (value: unknown): string | undefined => {
        const obj = objectOf(value);

        if (!obj) return undefined;
        const block = blockReasonOf(obj, 'Blocked by teamai hook');

        if (block !== undefined) return block;

        return hookContextOf(obj);
      };

      const teamCache: { key: string | null; value: PlainObject | null } = { key: '', value: null };

      const readTeamHooks = (): PlainObject | null => {
        try {
          const stat = nodeFs.statSync(teamHooksFile);
          const key = String(stat.mtimeMs) + ':' + String(stat.size);

          if (teamCache.key === key) return teamCache.value;
          let value: PlainObject = {};

          try {
            const parsed: unknown = JSON.parse(nodeFs.readFileSync(teamHooksFile, 'utf8'));
            const parsedObject = objectOf(parsed);
            const hooks = parsedObject ? objectOf(parsedObject.hooks) : undefined;

            if (hooks) value = hooks;
          } catch {}

          teamCache.key = key;
          teamCache.value = value;

          return value;
        } catch {
          teamCache.key = '';
          teamCache.value = null;

          return null;
        }
      };

      const teamEntries = (event: string): PlainObject[] => {
        const hooks = readTeamHooks();
        const entries: unknown[] = hooks && Array.isArray(hooks[event]) ? hooks[event] : [];
        const result: PlainObject[] = [];

        for (const entry of entries) {
          const obj = objectOf(entry);

          if (obj && Array.isArray(obj.hooks) && arrayOf(obj.hooks).length > 0) result.push(obj);
        }

        return result;
      };

      const teamTimeoutMs = (entries: PlainObject[]): number => {
        let seconds = 0;

        for (const entry of entries) {
          for (const hook of arrayOf(entry.hooks)) {
            const hookObject = objectOf(hook);
            const value = hookObject && typeof hookObject.timeout === 'number' && Number.isFinite(hookObject.timeout) && hookObject.timeout > 0 ? hookObject.timeout : 60;

            if (value > seconds) seconds = value;
          }
        }

        return Math.min(TEAM_HOOKS_CAP_MS, Math.max(1000, Math.round(seconds * 1000) + 500));
      };

      const runTeam = async (event: string, payload: PlainObject, entries: PlainObject[]): Promise<PlainObject | undefined> =>
        parseReply(await dispatch(event, payload, ['--team-hooks'], teamTimeoutMs(entries)));

      const on = (event: string, handler: (...args: unknown[]) => unknown): void => {
        try { ctx.on(event, handler); } catch {}
      };

      const textOfContent = (content: unknown): string | undefined => {
        const parts = arrayOf(content);
        const texts: string[] = [];

        for (const part of parts) {
          const block = objectOf(part);

          if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
        }

        return Array.isArray(content) ? texts.join('\n') : undefined;
      };

      const toolPayloadOf = (exec: unknown, result: unknown): PlainObject => {
        const obj = objectOf(exec);
        const agent = obj ? objectOf(obj.agent) : undefined;
        const payload = basePayload(agent, obj);

        if (obj) {
          payload.tool_name = obj.name;
          payload.tool_input = obj.arguments === undefined ? {} : obj.arguments;
        }

        if (result !== undefined) {
          const res = objectOf(result);
          payload.tool_response = textOfContent(res ? res.content : undefined);
          payload.tool_status = res && res.isError === true ? 'failure' : 'success';
        }

        return payload;
      };

      on('tools/post-execute', async (...args: unknown[]) => {
        const exec = args[0];
        const result = args[1];
        const next = args[2];
        const callNext = async (): Promise<unknown> => isCallable(next) ? await next() : undefined;
        let nextCalled = false;
        let downstream: unknown;

        try {
          const obj = objectOf(exec);

          if (!obj || obj.parent != null) {
            nextCalled = true;

            return await callNext();
          }

          const entries = teamEntries('PostToolUse');

          if (ENTRY === undefined || entries.length === 0) {
            nextCalled = true;

            return await callNext();
          }

          const payload = toolPayloadOf(obj, result);
          const reply = await runTeam('PostToolUse', payload, entries);
          nextCalled = true;
          downstream = await callNext();
          const down = objectOf(downstream);

          if (down) {
            let decision: PlainObject = down;
            const reason = blockReasonOf(reply, 'Blocked by teamai hook');

            if (reason !== undefined) {
              const feedback = arrayOf(decision.feedback);
              decision = { ...decision, kind: 'block', feedback: [{ type: 'text', text: reason }, ...feedback] };
            }

            const context = teamContextOf(reply);

            if (context !== undefined) {
              const contexts = arrayOf(decision.additionalContexts);
              decision = { ...decision, additionalContexts: [userMessage(context), ...contexts] };
            }

            return decision;
          }

          return downstream;
        } catch {
          if (nextCalled) return downstream;
          nextCalled = true;

          return callNext();
        }
      });

      on('tools/pre-execute', async (...args: unknown[]) => {
        const exec = args[0];
        const next = args[1];
        const callNext = async (): Promise<unknown> => isCallable(next) ? await next() : undefined;
        let nextCalled = false;
        let downstream: unknown;

        try {
          const obj = objectOf(exec);

          if (!obj || obj.parent != null) {
            nextCalled = true;

            return await callNext();
          }

          const entries = teamEntries('PreToolUse');

          if (ENTRY === undefined || entries.length === 0) {
            nextCalled = true;

            return await callNext();
          }

          const payload = toolPayloadOf(obj, undefined);
          const reply = await runTeam('PreToolUse', payload, entries);
          const reason = blockReasonOf(reply, 'Blocked by teamai hook');

          if (reason !== undefined) return { kind: 'deny', reason };
          nextCalled = true;
          downstream = await callNext();

          return downstream;
        } catch {
          if (nextCalled) return downstream;
          nextCalled = true;

          return callNext();
        }
      });

      on('tools/result', (...args: unknown[]) => {
        try {
          const obj = objectOf(args[0]);

          if (!obj || obj.parent != null) return undefined;

          if (!isEnabled('post-tool-use')) return undefined;
          const payload = toolPayloadOf(obj, args[1]);
          dispatch('post-tool-use', payload, [], timeoutMs('post-tool-use')).then(() => undefined, () => undefined);
        } catch {}

        return undefined;
      });

      on('agent/turn-stopping', async (...args: unknown[]) => {
        try {
          const payload = objectOf(args[0]) ?? {};
          const agent = objectOf(payload.agent);
          const base = basePayload(agent, undefined);
          const jobs: Array<{ team: boolean; run: Promise<DshRun | null> }> = [];

          if (isEnabled('stop')) jobs.push({ team: false, run: dispatch('stop', base, [], timeoutMs('stop')) });
          const entries = teamEntries('Stop');

          if (ENTRY !== undefined && entries.length > 0) jobs.push({ team: true, run: dispatch('Stop', base, ['--team-hooks'], teamTimeoutMs(entries)) });
          const results = await Promise.all(jobs.map(async (job) => ({ team: job.team, run: await job.run })));
          const reasons: string[] = [];

          for (const result of results) {
            const reply = parseReply(result.run);
            const reason = result.team ? blockReasonOf(reply, 'Blocked by teamai hook') : stopReasonOf(reply);

            if (typeof reason === 'string' && reason.length > 0) reasons.push(reason);
          }

          const steer = agent ? agent.steer : undefined;

          if (reasons.length > 0 && agent && isCallable(steer)) steer.call(agent, userMessage(reasons.join('\n\n')));
        } catch {}
      });

      const promptTextOf = (messages: unknown): string => {
        const parts: string[] = [];

        for (const message of arrayOf(messages)) {
          const msg = objectOf(message);

          if (!msg || (msg.role !== undefined && msg.role !== 'user') || !Array.isArray(msg.content)) continue;

          for (const part of arrayOf(msg.content)) {
            const block = objectOf(part);

            if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
          }
        }

        return parts.join('\n');
      };

      on('agent/pre-step', async (...args: unknown[]) => {
        const raw = args[0];
        const next = args[1];
        const callNext = async (): Promise<unknown> => isCallable(next) ? await next() : undefined;
        let nextCalled = false;
        let downstream: unknown;

        try {
          const payload = objectOf(raw) ?? {};
          const messages: unknown[] = Array.isArray(payload.messages) ? payload.messages : [];

          if (messages.length === 0) {
            nextCalled = true;

            return await callNext();
          }

          const entries = teamEntries('UserPromptSubmit');
          const runBuiltin = isEnabled('prompt-submit');
          const hasTeam = ENTRY !== undefined && entries.length > 0;

          if (!runBuiltin && !hasTeam) {
            nextCalled = true;

            return await callNext();
          }

          const agent = objectOf(payload.agent);
          const base = basePayload(agent, undefined);
          base.prompt = promptTextOf(messages);
          const jobs: Array<{ team: boolean; run: Promise<DshRun | null> }> = [];

          if (runBuiltin) jobs.push({ team: false, run: dispatch('prompt-submit', base, [], timeoutMs('prompt-submit')) });

          if (hasTeam) jobs.push({ team: true, run: dispatch('UserPromptSubmit', base, ['--team-hooks'], teamTimeoutMs(entries)) });
          const results = await Promise.all(jobs.map(async (job) => ({ team: job.team, run: await job.run })));
          let blocked = false;
          const parts: string[] = [];

          for (const result of results) {
            const reply = parseReply(result.run);

            if (blockReasonOf(reply, 'Blocked by teamai hook') !== undefined) blocked = true;

            if (result.team) {
              const text = teamContextOf(reply);

              if (text !== undefined) parts.push(text);
            } else {
              const text = contextOfBuiltin(result.run);

              if (text !== undefined) parts.push(text);
            }
          }

          if (blocked) return { kind: 'reject' };
          nextCalled = true;
          downstream = await callNext();
          const context = parts.join('\n\n');
          const down = objectOf(downstream);

          if (context && down && down.kind === 'enter') {
            const current = arrayOf(down.messages);

            return { ...down, messages: [...current, userMessage(context)] };
          }

          return downstream;
        } catch {
          if (nextCalled) return downstream;
          nextCalled = true;

          return callNext();
        }
      });

      on('agent/created', async (...args: unknown[]) => {
        try {
          const payload = objectOf(args[0]) ?? {};
          const agent = objectOf(payload.agent);
          const base = basePayload(agent, undefined);

          if (typeof payload.source === 'string') base.source = payload.source;
          const jobs: Array<{ team: boolean; run: Promise<DshRun | null> }> = [];

          if (isEnabled('session-start')) jobs.push({ team: false, run: dispatch('session-start', base, [], timeoutMs('session-start')) });
          const entries = teamEntries('SessionStart');

          if (ENTRY !== undefined && entries.length > 0) jobs.push({ team: true, run: dispatch('SessionStart', base, ['--team-hooks'], teamTimeoutMs(entries)) });
          const results = await Promise.all(jobs.map(async (job) => ({ team: job.team, run: await job.run })));
          const parts: string[] = [];

          for (const result of results) {
            const text = result.team ? teamContextOf(parseReply(result.run)) : contextOfBuiltin(result.run);

            if (text !== undefined) parts.push(text);
          }

          const inject = agent ? agent.inject : undefined;

          if (parts.length > 0 && agent && isCallable(inject)) inject.call(agent, userMessage(parts.join('\n\n')));
        } catch {}
      });
    } catch {}
  };

  return { apply, decodeHookBlock: blockReasonOf, decodeHookContext: hookContextOf, decodeTeamContext: teamContextOf };
}

const defaultRuntime = createDshPluginRuntime({
  spawn,
  randomUUID,
  fs,
  path,
  process,
  Buffer,
  setTimeout,
  clearTimeout,
  teamHooksFile: '',
  defaults: { builtins: [], timeouts: {} },
});

export function decodeHookBlock(value: unknown, fallback: string): string | undefined {
  return defaultRuntime.decodeHookBlock(value, fallback);
}

export function decodeHookContext(value: unknown): string | undefined {
  return defaultRuntime.decodeHookContext(value);
}

export function decodeTeamContext(value: unknown): string | undefined {
  return defaultRuntime.decodeTeamContext(value);
}
