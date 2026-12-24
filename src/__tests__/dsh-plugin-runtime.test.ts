import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { buildDshPluginSource } from '../dsh-plugin.js';
import {
  createDshFixture,
  loadDshPlugin,
  writeTeamHooks,
  type DshFixture,
  type DshHandler,
  type LoadedDshPlugin,
} from './helpers/dsh-plugin.js';

interface PluginConfig {
  entry?: string;
  builtins?: string[];
  timeouts?: Record<string, number>;
}

interface TestMessage {
  id?: string;
  role?: string;
  content?: Array<{ type?: string; text?: string }>;
  source?: { kind?: string };
}

describe('generated DSH Cordis plugin apply(ctx, config)', () => {
  let tmp: string;
  let fixture: DshFixture;
  let teamHooksFile: string;

  beforeEach(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'teamai-dsh-runtime-'));
    fixture = createDshFixture(path.join(tmp, 'fixture'));
    teamHooksFile = path.join(tmp, 'home', 'team-hooks', 'dsh.json');
  });

  afterEach(async () => {
    await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function loadPlugin(options: { config?: PluginConfig; get?: (name: string) => unknown } = {}): Promise<LoadedDshPlugin> {
    const source = buildDshPluginSource({ teamHooksFile });
    const plugin = await loadDshPlugin({ dir: path.join(tmp, 'plugins'), source, get: options.get });
    plugin.mod.apply(plugin.ctx, { entry: fixture.entry, ...options.config } as Record<string, unknown>);
    return plugin;
  }

  function handlerOf(plugin: LoadedDshPlugin, event: string): DshHandler {
    const handler = plugin.handlers.get(event);
    expect(handler, `handler for ${event}`).toBeTypeOf('function');
    return handler as DshHandler;
  }

  function teamEntry(timeout = 5): unknown[] {
    return [{ matcher: '*', hooks: [{ command: 'teamfixture', timeout }] }];
  }

  function userMessage(id: string, text: string): { id: string; role: 'user'; content: Array<{ type: 'text'; text: string }> } {
    return { id, role: 'user', content: [{ type: 'text', text }] };
  }

  function makeAgent(session: Record<string, unknown> = { id: 's1', header: { cwd: fixture.dir } }) {
    return { session, inject: vi.fn(), steer: vi.fn(), followup: vi.fn() };
  }

  it('runs built-in session-start and team SessionStart, then injects frozen context with agent.inject', async () => {
    writeTeamHooks(teamHooksFile, { SessionStart: teamEntry() });
    fixture.setControl({
      events: {
        'session-start': { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'Built-in rules' } }) },
        'SessionStart:team': { stdout: JSON.stringify({ context: 'Team rules' }) },
      },
    });
    const projectDir = path.join(tmp, 'project');
    await fsp.mkdir(projectDir, { recursive: true });
    const session = { id: 's1', header: { cwd: path.join(tmp, 'other') } };
    const plugin = await loadPlugin({
      get: (name) => name === 'workingDirectory' ? { get: (value: unknown) => value === session ? projectDir : undefined } : undefined,
    });
    const inject = vi.fn();
    const followup = vi.fn();
    const agent = { session, inject, followup };

    await handlerOf(plugin, 'agent/created')({ agent, source: 'startup' });

    const calls = fixture.calls();
    expect(calls).toHaveLength(2);
    const builtin = calls.find((call) => call.argv[1] === 'session-start');
    const team = calls.find((call) => call.argv[1] === 'SessionStart');
    expect(builtin?.argv).toEqual(['hook-dispatch', 'session-start', '--tool', 'dsh']);
    expect(team?.argv).toEqual(['hook-dispatch', 'SessionStart', '--tool', 'dsh', '--team-hooks']);
    expect(builtin?.stdin).toMatchObject({ cwd: projectDir, session_id: 's1', transcript_path: '', source: 'startup' });
    expect(builtin?.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(team?.stdin).toMatchObject({ cwd: projectDir, session_id: 's1', transcript_path: '' });
    expect(team?.env.ELECTRON_RUN_AS_NODE).toBe('1');

    expect(inject).toHaveBeenCalledTimes(1);
    expect(followup).not.toHaveBeenCalled();
    const message = inject.mock.calls[0]?.[0] as { id: string; role: string; content: Array<{ type: string; text: string }>; source: { kind: string } };
    expect(typeof message.id).toBe('string');
    expect(message.id.length).toBeGreaterThan(0);
    expect(message.role).toBe('user');
    expect(message.content).toEqual([{ type: 'text', text: 'Built-in rules\n\nTeam rules' }]);
    expect(message.source).toEqual({ kind: 'teamai-hooks' });
    expect(Object.isFrozen(message)).toBe(true);
    expect(Object.isFrozen(message.content)).toBe(true);
    expect(Object.isFrozen(message.content[0])).toBe(true);
    expect(Object.isFrozen(message.source)).toBe(true);
  });

  it('reads every JSON document in concatenated stdout, keeping context and blocking decisions from later documents', async () => {
    const notice = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: '[teamai] This workspace is not enrolled' } });
    const rules = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'Team rules: PROBE_RULE_CODEX_7F3A' } });
    fixture.setControl({ events: { 'session-start': { stdout: `${notice}\n${rules}\n` } } });
    const plugin = await loadPlugin();
    const agent = makeAgent();
    await handlerOf(plugin, 'agent/created')({ agent, source: 'startup' });
    expect(agent.inject).toHaveBeenCalledTimes(1);
    expect(agent.inject.mock.calls[0]?.[0]?.content).toEqual([{ type: 'text', text: '[teamai] This workspace is not enrolled\nTeam rules: PROBE_RULE_CODEX_7F3A' }]);

    fixture.setControl({ events: { 'prompt-submit': { stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Hint' } })}\n${JSON.stringify({ decision: 'block', reason: 'Denied by the later document' })}\n` } } });
    const messages = [userMessage('m1', 'hello')];
    const next = vi.fn(async () => ({ kind: 'enter', messages }));
    await expect(handlerOf(plugin, 'agent/pre-step')({ agent: makeAgent(), messages, turn: 1, step: 1 }, next))
      .resolves.toEqual({ kind: 'reject' });
    expect(next).not.toHaveBeenCalled();
  });

  it('short-circuits empty pre-step messages and disabled prompt-submit with zero spawns', async () => {
    const agent = makeAgent();
    const defaultPlugin = await loadPlugin();
    const emptyNext = vi.fn(async () => ({ kind: 'enter', messages: [] }));
    await expect(handlerOf(defaultPlugin, 'agent/pre-step')({ agent, messages: [], turn: 1, step: 1 }, emptyNext))
      .resolves.toEqual({ kind: 'enter', messages: [] });
    expect(emptyNext).toHaveBeenCalledTimes(1);

    const disabledPlugin = await loadPlugin({ config: { builtins: [] } });
    const messages = [userMessage('m1', 'hello')];
    const next = vi.fn(async () => ({ kind: 'enter', messages }));
    await expect(handlerOf(disabledPlugin, 'agent/pre-step')({ agent, messages, turn: 1, step: 1 }, next))
      .resolves.toEqual({ kind: 'enter', messages });
    expect(next).toHaveBeenCalledTimes(1);
    writeTeamHooks(teamHooksFile, {});
    const nextAgain = vi.fn(async () => ({ kind: 'enter', messages }));
    await handlerOf(disabledPlugin, 'agent/pre-step')({ agent, messages, turn: 1, step: 2 }, nextAgain);
    expect(nextAgain).toHaveBeenCalledTimes(1);
    expect(fixture.calls()).toHaveLength(0);
  });

  it('dispatches prompt-submit and team UserPromptSubmit and appends frozen context to enter decisions only', async () => {
    writeTeamHooks(teamHooksFile, { UserPromptSubmit: teamEntry() });
    fixture.setControl({
      events: {
        'prompt-submit': { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Hint' } }) },
        'UserPromptSubmit:team': { stdout: JSON.stringify({ context: 'Team hint' }) },
      },
    });
    const agent = makeAgent();
    const plugin = await loadPlugin();
    const first = userMessage('m1', 'hello');
    const second = userMessage('m2', 'world');
    const assistant = { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ignored' }] };
    const next = vi.fn(async () => ({ kind: 'enter', messages: [first], modelSelection: { id: 'model' }, extra: 7 }));
    const result = await handlerOf(plugin, 'agent/pre-step')({ agent, messages: [first, assistant, second], turn: 1, step: 2 }, next) as {
      kind: string; messages: TestMessage[]; modelSelection: { id: string }; extra: number;
    };

    const calls = fixture.calls();
    expect(calls.map((call) => call.argv[1]).sort()).toEqual(['UserPromptSubmit', 'prompt-submit']);
    const builtin = calls.find((call) => call.argv[1] === 'prompt-submit');
    const team = calls.find((call) => call.argv[1] === 'UserPromptSubmit');
    expect(builtin?.stdin).toMatchObject({ cwd: fixture.dir, session_id: 's1', transcript_path: '', prompt: 'hello\nworld' });
    expect(team?.argv).toEqual(['hook-dispatch', 'UserPromptSubmit', '--tool', 'dsh', '--team-hooks']);
    expect(team?.stdin).toMatchObject({ prompt: 'hello\nworld' });

    expect(next).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('enter');
    expect(result.modelSelection).toEqual({ id: 'model' });
    expect(result.extra).toBe(7);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toBe(first);
    const appended = result.messages[1];
    expect(appended.content).toEqual([{ type: 'text', text: 'Hint\n\nTeam hint' }]);
    expect(appended.role).toBe('user');
    expect(appended.source).toEqual({ kind: 'teamai-hooks' });
    expect(typeof appended.id).toBe('string');
    expect(Object.isFrozen(appended)).toBe(true);

    const rejectNext = vi.fn(async () => ({ kind: 'reject' }));
    await expect(handlerOf(plugin, 'agent/pre-step')({ agent, messages: [first], turn: 1, step: 3 }, rejectNext))
      .resolves.toEqual({ kind: 'reject' });
    expect(rejectNext).toHaveBeenCalledTimes(1);
  });

  it('rejects a prompt when either the built-in or a team UserPromptSubmit hook blocks', async () => {
    writeTeamHooks(teamHooksFile, { UserPromptSubmit: teamEntry() });
    fixture.setControl({ events: { 'UserPromptSubmit:team': { stdout: JSON.stringify({ block: 'Denied by team' }) } } });
    const plugin = await loadPlugin();
    const agent = makeAgent();
    const messages = [userMessage('m1', 'hello')];
    const next = vi.fn(async () => ({ kind: 'enter', messages }));
    await expect(handlerOf(plugin, 'agent/pre-step')({ agent, messages, turn: 1, step: 1 }, next))
      .resolves.toEqual({ kind: 'reject' });
    expect(next).not.toHaveBeenCalled();

    fixture.setControl({
      events: {
        'prompt-submit': { stdout: JSON.stringify({ decision: 'block', reason: 'Denied by builtin' }) },
        'UserPromptSubmit:team': { stdout: '{}' },
      },
    });
    const nextAgain = vi.fn(async () => ({ kind: 'enter', messages }));
    await expect(handlerOf(plugin, 'agent/pre-step')({ agent, messages, turn: 1, step: 2 }, nextAgain))
      .resolves.toEqual({ kind: 'reject' });
    expect(nextAgain).not.toHaveBeenCalled();
  });

  it('fires built-in post-tool-use asynchronously for outer tools and skips inner PTC calls', async () => {
    fixture.setControl({ default: { delayMs: 400, stdout: '{}', completeFile: 'post-finished' } });
    const plugin = await loadPlugin();
    const outcome = handlerOf(plugin, 'tools/result');
    const agent = makeAgent();
    const exec = { name: 'pwsh', arguments: { command: 'echo hi' }, agent, host: { cwd: fixture.dir }, callId: 'c1' };
    const result = { isError: true, content: [{ type: 'text', text: 'line one' }, { type: 'text', text: 'line two' }] };
    const started = Date.now();
    const returned = outcome(exec, result);
    const elapsed = Date.now() - started;

    expect(returned).toBeUndefined();
    expect(elapsed).toBeLessThan(200);
    const calls = await fixture.waitForCalls(1);
    expect(calls[0]?.argv).toEqual(['hook-dispatch', 'post-tool-use', '--tool', 'dsh']);
    expect(calls[0]?.stdin).toMatchObject({
      cwd: fixture.dir,
      session_id: 's1',
      transcript_path: '',
      tool_name: 'pwsh',
      tool_input: { command: 'echo hi' },
      tool_response: 'line one\nline two',
      tool_status: 'failure',
    });
    expect(fixture.completed('post-finished')).toBe(false);
    await fixture.waitForComplete('post-finished');

    outcome(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] });
    const successCalls = await fixture.waitForCalls(2);
    expect(successCalls[1]?.stdin).toMatchObject({ tool_response: 'ok', tool_status: 'success' });

    outcome({ ...exec, parent: { callId: 'outer' } }, result);
    const disabled = await loadPlugin({ config: { builtins: [] } });
    handlerOf(disabled, 'tools/result')(exec, result);
    const throwing = {};
    Object.defineProperty(throwing, 'name', { get() { throw new Error('boom'); } });
    expect(() => outcome(throwing, result)).not.toThrow();
    expect(() => outcome(undefined, undefined)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(fixture.calls()).toHaveLength(2);
  });

  it('passes through pre-execute with zero spawns for inner PTC calls and empty or missing team configs', async () => {
    const plugin = await loadPlugin();
    const next = vi.fn(async () => ({ kind: 'allow' }));
    const exec = { name: 'pwsh', arguments: { command: 'echo' }, agent: makeAgent(), host: { cwd: fixture.dir } };

    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, next)).resolves.toEqual({ kind: 'allow' });
    writeTeamHooks(teamHooksFile, { PreToolUse: [] });
    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, next)).resolves.toEqual({ kind: 'allow' });
    writeTeamHooks(teamHooksFile, { PreToolUse: [{ matcher: '*', hooks: [] }] });
    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, next)).resolves.toEqual({ kind: 'allow' });
    await fsp.writeFile(teamHooksFile, '{not json', 'utf8');
    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, next)).resolves.toEqual({ kind: 'allow' });

    writeTeamHooks(teamHooksFile, { PreToolUse: teamEntry() });
    await expect(handlerOf(plugin, 'tools/pre-execute')({ ...exec, parent: { callId: 'outer' } }, next))
      .resolves.toEqual({ kind: 'allow' });
    expect(next).toHaveBeenCalledTimes(5);
    expect(fixture.calls()).toHaveLength(0);
  });

  it('maps a matching team PreToolUse block to deny with its reason and sends the Claude payload', async () => {
    writeTeamHooks(teamHooksFile, { PreToolUse: teamEntry() });
    fixture.setControl({ events: { 'PreToolUse:team': { stdout: JSON.stringify({ block: 'no writes' }) } } });
    const plugin = await loadPlugin();
    const exec = { name: 'pwsh', arguments: { command: 'rm' }, agent: makeAgent(), host: { cwd: fixture.dir }, callId: 'c1' };
    const next = vi.fn(async () => ({ kind: 'allow' }));

    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, next)).resolves.toEqual({ kind: 'deny', reason: 'no writes' });

    expect(next).not.toHaveBeenCalled();
    const call = fixture.calls()[0];
    expect(call?.argv).toEqual(['hook-dispatch', 'PreToolUse', '--tool', 'dsh', '--team-hooks']);
    expect(call?.stdin).toMatchObject({
      cwd: fixture.dir,
      session_id: 's1',
      transcript_path: '',
      tool_name: 'pwsh',
      tool_input: { command: 'rm' },
    });

    fixture.setControl({ events: { 'PreToolUse:team': { stdout: JSON.stringify({ context: 'not a block' }) } } });
    const allowNext = vi.fn(async () => ({ kind: 'allow', extra: 1 }));
    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, allowNext)).resolves.toEqual({ kind: 'allow', extra: 1 });
    expect(allowNext).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['obj.block string', { block: 'block string' }, 'block string'],
    ['obj.block true', { block: true }, 'Blocked by teamai hook'],
    ['decision block', { decision: 'block', reason: 'decision block' }, 'decision block'],
    ['decision deny', { decision: 'deny', reason: 'decision deny' }, 'decision deny'],
    ['permissionDecision deny', { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'permission deny' } }, 'permission deny'],
    ['permissionDecision deny without reason', { hookSpecificOutput: { permissionDecision: 'deny' } }, 'Blocked by teamai hook'],
  ])('accepts the shared block shape: %s', async (_label, shape, expected) => {
    writeTeamHooks(teamHooksFile, { PreToolUse: teamEntry() });
    fixture.setControl({ events: { 'PreToolUse:team': { stdout: JSON.stringify(shape) } } });
    const plugin = await loadPlugin();
    const exec = { name: 'pwsh', arguments: {}, agent: makeAgent(), host: { cwd: fixture.dir } };

    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, async () => ({ kind: 'allow' })))
      .resolves.toEqual({ kind: 'deny', reason: expected });
  });

  it.each([
    ['hookSpecificOutput.additionalContext', { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'specific context' } }, 'specific context'],
    ['top-level additionalContext', { additionalContext: 'outer context' }, 'outer context'],
  ])('accepts the shared built-in context shape: %s', async (_label, shape, expected) => {
    fixture.setControl({ events: { 'session-start': { stdout: JSON.stringify(shape) } } });
    const plugin = await loadPlugin();
    const agent = makeAgent();

    await handlerOf(plugin, 'agent/created')({ agent, source: 'startup' });

    expect(agent.inject).toHaveBeenCalledTimes(1);
    expect(agent.inject.mock.calls[0]?.[0]?.content).toEqual([{ type: 'text', text: expected }]);
  });

  it('delegates pre-execute to next on team timeout, unparseable non-zero exit, malformed JSON and spawn errors', async () => {
    writeTeamHooks(teamHooksFile, { PreToolUse: teamEntry(0.05) });
    const plugin = await loadPlugin();
    const exec = { name: 'pwsh', arguments: {}, agent: makeAgent(), host: { cwd: fixture.dir } };
    const downstream = { kind: 'allow', pass: true };

    fixture.setControl({
      events: {
        'PreToolUse:team': { delayMs: 1500, completeFile: 'pre-complete', stdout: JSON.stringify({ block: 'too late' }) },
      },
    });
    const timeoutNext = vi.fn(async () => downstream);
    const started = Date.now();
    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, timeoutNext)).resolves.toEqual(downstream);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(2500);
    expect(timeoutNext).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(fixture.completed('pre-complete')).toBe(false);

    fixture.setControl({ events: { 'PreToolUse:team': { exitCode: 1, stdout: JSON.stringify({ block: 'still blocks after a non-zero exit' }) } } });
    const exitNext = vi.fn(async () => downstream);
    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, exitNext)).resolves.toEqual({ kind: 'deny', reason: 'still blocks after a non-zero exit' });
    expect(exitNext).not.toHaveBeenCalled();

    fixture.setControl({ events: { 'PreToolUse:team': { exitCode: 1, stdout: 'garbage from a failed child' } } });
    const failedNext = vi.fn(async () => downstream);
    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, failedNext)).resolves.toEqual(downstream);
    expect(failedNext).toHaveBeenCalledTimes(1);

    fixture.setControl({ events: { 'PreToolUse:team': { stdout: '{not json' } } });
    const badJsonNext = vi.fn(async () => downstream);
    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, badJsonNext)).resolves.toEqual(downstream);
    expect(badJsonNext).toHaveBeenCalledTimes(1);

    fixture.setControl({ events: { 'PreToolUse:team': { stdout: JSON.stringify({ block: 'ignored' }) } } });
    const missingCwd = path.join(tmp, 'missing-cwd');
    const spawnNext = vi.fn(async () => downstream);
    await expect(handlerOf(plugin, 'tools/pre-execute')({ ...exec, host: { cwd: missingCwd } }, spawnNext))
      .resolves.toEqual(downstream);
    expect(spawnNext).toHaveBeenCalledTimes(1);

    const throwing: Record<string, unknown> = { arguments: {}, agent: makeAgent(), host: { cwd: fixture.dir }, callId: 'c' };
    Object.defineProperty(throwing, 'name', { get() { throw new Error('boom'); } });
    const errorNext = vi.fn(async () => downstream);
    await expect(handlerOf(plugin, 'tools/pre-execute')(throwing, errorNext)).resolves.toEqual(downstream);
    expect(errorNext).toHaveBeenCalledTimes(1);
  });

  it('passes through post-execute with zero spawns for inner PTC calls and empty team configs', async () => {
    const plugin = await loadPlugin();
    const exec = { name: 'pwsh', arguments: {}, agent: makeAgent(), host: { cwd: fixture.dir } };
    const result = { isError: false, content: [] };
    const next = vi.fn(async () => ({ kind: 'accept', value: 1 }));

    await expect(handlerOf(plugin, 'tools/post-execute')(exec, result, next)).resolves.toEqual({ kind: 'accept', value: 1 });
    writeTeamHooks(teamHooksFile, { PostToolUse: [] });
    await expect(handlerOf(plugin, 'tools/post-execute')(exec, result, next)).resolves.toEqual({ kind: 'accept', value: 1 });
    writeTeamHooks(teamHooksFile, { PostToolUse: teamEntry() });
    await expect(handlerOf(plugin, 'tools/post-execute')({ ...exec, parent: { callId: 'outer' } }, result, next))
      .resolves.toEqual({ kind: 'accept', value: 1 });
    expect(next).toHaveBeenCalledTimes(3);
    expect(fixture.calls()).toHaveLength(0);
  });

  it('folds team PostToolUse block and context into the downstream decision, preserving its fields', async () => {
    writeTeamHooks(teamHooksFile, { PostToolUse: teamEntry() });
    fixture.setControl({ events: { 'PostToolUse:team': { stdout: JSON.stringify({ block: 'Post policy' }) } } });
    const plugin = await loadPlugin();
    const exec = { name: 'pwsh', arguments: { cmd: 'x' }, agent: makeAgent(), host: { cwd: fixture.dir }, callId: 'c1' };
    const result = { isError: false, content: [{ type: 'text', text: 'output' }] };
    const existingContext = userMessage('existing', 'existing context');
    const downstream = {
      kind: 'accept',
      value: 42,
      additionalContexts: [existingContext],
      feedback: [{ type: 'text', text: 'downstream feedback' }],
    };
    const next = vi.fn(async () => {
      expect(fixture.calls()).toHaveLength(1);
      return downstream;
    });

    const decision = await handlerOf(plugin, 'tools/post-execute')(exec, result, next) as {
      kind: string; value: number; feedback: Array<{ type: string; text: string }>; additionalContexts: unknown[];
    };

    expect(next).toHaveBeenCalledTimes(1);
    expect(decision.kind).toBe('block');
    expect(decision.value).toBe(42);
    expect(decision.feedback).toEqual([
      { type: 'text', text: 'Post policy' },
      { type: 'text', text: 'downstream feedback' },
    ]);
    expect(decision.additionalContexts).toBe(downstream.additionalContexts);
    const call = fixture.calls()[0];
    expect(call?.argv).toEqual(['hook-dispatch', 'PostToolUse', '--tool', 'dsh', '--team-hooks']);
    expect(call?.stdin).toMatchObject({
      cwd: fixture.dir,
      session_id: 's1',
      transcript_path: '',
      tool_name: 'pwsh',
      tool_input: { cmd: 'x' },
      tool_response: 'output',
      tool_status: 'success',
    });

    fixture.setControl({ events: { 'PostToolUse:team': { stdout: JSON.stringify({ context: 'Extra context' }) } } });
    const acceptNext = vi.fn(async () => ({ kind: 'accept', value: 'v', additionalContexts: [existingContext] }));
    const accepted = await handlerOf(plugin, 'tools/post-execute')(exec, result, acceptNext) as {
      kind: string; value: string; additionalContexts: TestMessage[];
    };
    expect(accepted.kind).toBe('accept');
    expect(accepted.value).toBe('v');
    expect(accepted.additionalContexts).toHaveLength(2);
    expect(accepted.additionalContexts[0]).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: 'Extra context' }],
      source: { kind: 'teamai-hooks' },
    });
    expect(Object.isFrozen(accepted.additionalContexts[0])).toBe(true);
    expect(accepted.additionalContexts[1]).toBe(existingContext);

    fixture.setControl({ events: { 'PostToolUse:team': { stdout: JSON.stringify({ block: 'both', context: 'both context' }) } } });
    const both = await handlerOf(plugin, 'tools/post-execute')(exec, result, async () => ({ kind: 'accept' })) as {
      kind: string; feedback: Array<{ type: string; text: string }>; additionalContexts: TestMessage[];
    };
    expect(both.kind).toBe('block');
    expect(both.feedback).toEqual([{ type: 'text', text: 'both' }]);
    expect(both.additionalContexts[0]?.content).toEqual([{ type: 'text', text: 'both context' }]);

    fixture.setControl({ events: { 'PostToolUse:team': { exitCode: 1, stdout: JSON.stringify({ context: 'context after a non-zero exit' }) } } });
    const nonzero = await handlerOf(plugin, 'tools/post-execute')(exec, result, async () => ({ kind: 'accept' })) as {
      additionalContexts?: Array<{ content: Array<{ text: string }> }>;
    };
    expect(nonzero.additionalContexts?.[0]?.content).toEqual([{ type: 'text', text: 'context after a non-zero exit' }]);

    fixture.setControl({ events: { 'PostToolUse:team': { exitCode: 1, stdout: 'garbage from a failed child' } } });
    const failed = await handlerOf(plugin, 'tools/post-execute')(exec, result, async () => ({ kind: 'accept', value: 1 }));
    expect(failed).toEqual({ kind: 'accept', value: 1 });
  });

  it('delegates post-execute to next on team hook timeout, malformed JSON and unexpected errors', async () => {
    writeTeamHooks(teamHooksFile, { PostToolUse: teamEntry(0.05) });
    const plugin = await loadPlugin();
    const exec = { name: 'pwsh', arguments: {}, agent: makeAgent(), host: { cwd: fixture.dir } };
    const result = { isError: true, content: [{ type: 'text', text: 'bad' }] };
    const downstream = { kind: 'accept', value: 9 };

    fixture.setControl({ events: { 'PostToolUse:team': { delayMs: 1500, completeFile: 'post-complete' } } });
    const timeoutNext = vi.fn(async () => downstream);
    const started = Date.now();
    await expect(handlerOf(plugin, 'tools/post-execute')(exec, result, timeoutNext)).resolves.toBe(downstream);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(timeoutNext).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(fixture.completed('post-complete')).toBe(false);

    fixture.setControl({ events: { 'PostToolUse:team': { stdout: '{broken' } } });
    const badJsonNext = vi.fn(async () => downstream);
    await expect(handlerOf(plugin, 'tools/post-execute')(exec, result, badJsonNext)).resolves.toBe(downstream);
    expect(badJsonNext).toHaveBeenCalledTimes(1);

    fixture.setControl({ events: { 'PostToolUse:team': { stdout: JSON.stringify({ block: 'ignored' }) } } });
    const throwing: Record<string, unknown> = { arguments: {}, agent: makeAgent(), host: { cwd: fixture.dir } };
    Object.defineProperty(throwing, 'name', { get() { throw new Error('boom'); } });
    const errorNext = vi.fn(async () => downstream);
    await expect(handlerOf(plugin, 'tools/post-execute')(throwing, result, errorNext)).resolves.toBe(downstream);
    expect(errorNext).toHaveBeenCalledTimes(1);
  });

  it('steers once on a built-in stop reply that continues the turn and stays silent otherwise', async () => {
    fixture.setControl({
      events: {
        stop: { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'Keep going' } }) },
      },
    });
    const plugin = await loadPlugin();
    const agent = makeAgent();
    await expect(handlerOf(plugin, 'agent/turn-stopping')({ agent, turn: 1 })).resolves.toBeUndefined();

    const calls = fixture.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual(['hook-dispatch', 'stop', '--tool', 'dsh']);
    expect(calls[0]?.stdin).toMatchObject({ cwd: fixture.dir, session_id: 's1', transcript_path: '' });
    expect(agent.steer).toHaveBeenCalledTimes(1);
    const message = agent.steer.mock.calls[0]?.[0] as { role: string; content: Array<{ type: string; text: string }>; source: { kind: string } };
    expect(message.role).toBe('user');
    expect(message.content).toEqual([{ type: 'text', text: 'Keep going' }]);
    expect(message.source).toEqual({ kind: 'teamai-hooks' });
    expect(Object.isFrozen(message)).toBe(true);
    expect(agent.inject).not.toHaveBeenCalled();
    expect(agent.followup).not.toHaveBeenCalled();

    fixture.setControl({ events: { stop: { stdout: JSON.stringify({ decision: 'block', reason: 'Finish the check' }) } } });
    const secondAgent = makeAgent();
    await handlerOf(plugin, 'agent/turn-stopping')({ agent: secondAgent, turn: 1 });
    expect(secondAgent.steer).toHaveBeenCalledTimes(1);
    expect(secondAgent.steer.mock.calls[0]?.[0]?.content).toEqual([{ type: 'text', text: 'Finish the check' }]);

    fixture.setControl({ events: { stop: { stdout: JSON.stringify({}) } } });
    const silentAgent = makeAgent();
    await handlerOf(plugin, 'agent/turn-stopping')({ agent: silentAgent, turn: 1 });
    expect(silentAgent.steer).not.toHaveBeenCalled();
  });

  it('steers from a team Stop block, even when the built-in stop is disabled', async () => {
    writeTeamHooks(teamHooksFile, { Stop: teamEntry() });
    fixture.setControl({ events: { 'Stop:team': { stdout: JSON.stringify({ block: 'Team wants another step' }) } } });
    const plugin = await loadPlugin({ config: { builtins: [] } });
    const agent = makeAgent();

    await handlerOf(plugin, 'agent/turn-stopping')({ agent, turn: 2 });

    const calls = fixture.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual(['hook-dispatch', 'Stop', '--tool', 'dsh', '--team-hooks']);
    expect(calls[0]?.stdin).toMatchObject({ cwd: fixture.dir, session_id: 's1', transcript_path: '' });
    expect(agent.steer).toHaveBeenCalledTimes(1);
    expect(agent.steer.mock.calls[0]?.[0]?.content).toEqual([{ type: 'text', text: 'Team wants another step' }]);

    fixture.setControl({ events: { 'Stop:team': { stdout: JSON.stringify({ context: 'not a stop block' }) } } });
    const quietAgent = makeAgent();
    await handlerOf(plugin, 'agent/turn-stopping')({ agent: quietAgent, turn: 2 });
    expect(quietAgent.steer).not.toHaveBeenCalled();
  });

  it('steers once with both reasons when built-in and team Stop both block, and fails open on failures', async () => {
    writeTeamHooks(teamHooksFile, { Stop: teamEntry() });
    fixture.setControl({
      events: {
        stop: { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'Builtin reason' } }) },
        'Stop:team': { stdout: JSON.stringify({ block: 'Team reason' }) },
      },
    });
    const plugin = await loadPlugin();
    const agent = makeAgent();
    await handlerOf(plugin, 'agent/turn-stopping')({ agent, turn: 1 });
    expect(agent.steer).toHaveBeenCalledTimes(1);
    expect(agent.steer.mock.calls[0]?.[0]?.content).toEqual([{ type: 'text', text: 'Builtin reason\n\nTeam reason' }]);

    fixture.setControl({
      events: {
        stop: { delayMs: 400, completeFile: 'stop-complete' },
        'Stop:team': { exitCode: 2, stdout: 'not a contract reply' },
      },
    });
    const timeoutPlugin = await loadPlugin({ config: { timeouts: { stop: 0.05 } } });
    const timeoutAgent = makeAgent();
    const started = Date.now();
    await expect(handlerOf(timeoutPlugin, 'agent/turn-stopping')({ agent: timeoutAgent, turn: 1 })).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(timeoutAgent.steer).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(fixture.completed('stop-complete')).toBe(false);

    fixture.setControl({
      events: {
        stop: { stdout: '{broken' },
        'Stop:team': { stdout: 'not json' },
      },
    });
    const badAgent = makeAgent();
    await expect(handlerOf(plugin, 'agent/turn-stopping')({ agent: badAgent, turn: 1 })).resolves.toBeUndefined();
    expect(badAgent.steer).not.toHaveBeenCalled();

    const badPayload = {};
    Object.defineProperty(badPayload, 'agent', { get() { throw new Error('boom'); } });
    await expect(handlerOf(plugin, 'agent/turn-stopping')(badPayload)).resolves.toBeUndefined();
  });

  it('re-reads the team-hooks file when its size changes and caches unchanged files', async () => {
    const plugin = await loadPlugin();
    const exec = { name: 'pwsh', arguments: {}, agent: makeAgent(), host: { cwd: fixture.dir } };
    writeTeamHooks(teamHooksFile, {});
    const next = vi.fn(async () => ({ kind: 'allow' }));
    await handlerOf(plugin, 'tools/pre-execute')(exec, next);
    await handlerOf(plugin, 'tools/pre-execute')(exec, next);
    expect(fixture.calls()).toHaveLength(0);

    writeTeamHooks(teamHooksFile, { PreToolUse: teamEntry() });
    fixture.setControl({ events: { 'PreToolUse:team': { stdout: JSON.stringify({ block: 'now denied' }) } } });
    const denied = await handlerOf(plugin, 'tools/pre-execute')(exec, next);
    expect(denied).toEqual({ kind: 'deny', reason: 'now denied' });
    expect(fixture.calls()).toHaveLength(1);

    writeTeamHooks(teamHooksFile, {});
    const allowed = await handlerOf(plugin, 'tools/pre-execute')(exec, next);
    expect(allowed).toEqual({ kind: 'allow' });
    expect(fixture.calls()).toHaveLength(1);
  });

  it('resolves cwd from workingDirectory, exec host, session header, then process cwd, accepting only absolute strings', async () => {
    writeTeamHooks(teamHooksFile, { PreToolUse: teamEntry() });
    fixture.setControl({ events: { 'PreToolUse:team': { stdout: '{}' } } });
    const serviceDir = path.join(tmp, 'service-dir');
    const hostDir = path.join(tmp, 'host-dir');
    const headerDir = path.join(tmp, 'header-dir');
    await Promise.all([serviceDir, hostDir, headerDir].map((dir) => fsp.mkdir(dir, { recursive: true })));

    const makeExec = (overrides: Record<string, unknown> = {}) => ({
      name: 'pwsh',
      arguments: {},
      agent: makeAgent({ id: 's1', header: { cwd: headerDir } }),
      host: { cwd: hostDir },
      ...overrides,
    });
    const resolveCwd = async (plugin: LoadedDshPlugin, exec: Record<string, unknown>) => {
      await handlerOf(plugin, 'tools/pre-execute')(exec, async () => ({ kind: 'allow' }));
      const calls = fixture.calls();
      return calls[calls.length - 1]?.stdin?.cwd;
    };

    const servicePlugin = await loadPlugin({ get: () => ({ get: () => serviceDir }) });
    expect(await resolveCwd(servicePlugin, makeExec())).toBe(serviceDir);
    expect(await resolveCwd(servicePlugin, { ...makeExec(), host: { cwd: 'relative-host' } })).toBe(serviceDir);

    const relativeServicePlugin = await loadPlugin({ get: () => ({ get: () => 'relative-service' }) });
    expect(await resolveCwd(relativeServicePlugin, makeExec())).toBe(hostDir);
    expect(await resolveCwd(relativeServicePlugin, makeExec({ host: { cwd: 'relative-host' } }))).toBe(headerDir);

    const throwingServicePlugin = await loadPlugin({ get: () => ({ get: () => { throw new Error('service failed'); } }) });
    expect(await resolveCwd(throwingServicePlugin, makeExec())).toBe(hostDir);

    const throwingGetPlugin = await loadPlugin({ get: () => { throw new Error('get failed'); } });
    expect(await resolveCwd(throwingGetPlugin, makeExec())).toBe(hostDir);
    expect(await resolveCwd(throwingGetPlugin, makeExec({ agent: makeAgent({ id: 's1', header: { cwd: 'relative-header' } }), host: undefined })))
      .toBe(process.cwd());
  });

  it('fails open when stdout exceeds the output cap and tolerates oversized stderr', async () => {
    writeTeamHooks(teamHooksFile, { PreToolUse: teamEntry() });
    const plugin = await loadPlugin();
    const exec = { name: 'pwsh', arguments: {}, agent: makeAgent(), host: { cwd: fixture.dir } };
    const downstream = { kind: 'allow' };
    const hugeBlock = JSON.stringify({ block: 'x'.repeat(1024 * 1024 + 100) });
    fixture.setControl({ events: { 'PreToolUse:team': { stdout: hugeBlock } } });
    const next = vi.fn(async () => downstream);
    await expect(handlerOf(plugin, 'tools/pre-execute')(exec, next)).resolves.toEqual(downstream);
    expect(next).toHaveBeenCalledTimes(1);

    fixture.setControl({
      events: { 'PreToolUse:team': { stderr: 'e'.repeat(200_000), stdout: JSON.stringify({ block: 'still blocks' }) } },
    });
    const blocked = await handlerOf(plugin, 'tools/pre-execute')(exec, async () => ({ kind: 'allow' }));
    expect(blocked).toEqual({ kind: 'deny', reason: 'still blocks' });
  });

  it('accepts plain-text session-start output, fails open on malformed output, and runs team SessionStart when built-in is disabled', async () => {
    fixture.setControl({ events: { 'session-start': { stdout: 'Plain rules' } } });
    const plugin = await loadPlugin();
    let agent = makeAgent();
    await handlerOf(plugin, 'agent/created')({ agent, source: 'startup' });
    expect(agent.inject).toHaveBeenCalledTimes(1);
    expect(agent.inject.mock.calls[0]?.[0]?.content).toEqual([{ type: 'text', text: 'Plain rules' }]);

    writeTeamHooks(teamHooksFile, { SessionStart: teamEntry() });
    fixture.setControl({
      events: {
        'session-start': { stdout: '{broken' },
        'SessionStart:team': { stdout: JSON.stringify({ context: 'Team only' }) },
      },
    });
    agent = makeAgent();
    await handlerOf(plugin, 'agent/created')({ agent, source: 'resume' });
    expect(agent.inject).toHaveBeenCalledTimes(1);
    expect(agent.inject.mock.calls[0]?.[0]?.content).toEqual([{ type: 'text', text: 'Team only' }]);

    fixture.setControl({ events: { 'SessionStart:team': { stdout: JSON.stringify({ context: 'Team rules' }) } } });
    const beforeCalls = fixture.calls().length;
    const disabled = await loadPlugin({ config: { builtins: [] } });
    const disabledAgent = makeAgent();
    await handlerOf(disabled, 'agent/created')({ agent: disabledAgent, source: 'startup' });
    const calls = fixture.calls().slice(beforeCalls);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual(['hook-dispatch', 'SessionStart', '--tool', 'dsh', '--team-hooks']);
    expect(disabledAgent.inject).toHaveBeenCalledTimes(1);

    const throwingAgent = { session: makeAgent().session, inject() { throw new Error('inject failed'); } };
    await expect(handlerOf(plugin, 'agent/created')({ agent: throwingAgent, source: 'startup' })).resolves.toBeUndefined();
  });

  it('delegates pre-step to next on any unexpected handler error', async () => {
    const plugin = await loadPlugin();
    const downstream = { kind: 'enter', messages: [] };
    const next = vi.fn(async () => downstream);
    const payload = {};
    Object.defineProperty(payload, 'messages', { get() { throw new Error('boom'); } });
    await expect(handlerOf(plugin, 'agent/pre-step')(payload, next)).resolves.toBe(downstream);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('spawns process.execPath directly with shell false, windowsHide true and ELECTRON_RUN_AS_NODE=1', async () => {
    writeTeamHooks(teamHooksFile, { PreToolUse: teamEntry() });
    fixture.setControl({ events: { 'PreToolUse:team': { stdout: JSON.stringify({ block: 'captured' }) } } });
    const spawn = childProcess.spawn;
    const captured: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    (childProcess as { spawn: typeof spawn }).spawn = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
      captured.push({ command, args: [...args], options: { ...options } });
      return spawn(command, args as never, options as never);
    }) as typeof spawn;
    syncBuiltinESMExports();

    try {
      const plugin = await loadPlugin();
      const exec = { name: 'pwsh', arguments: { a: 1 }, agent: makeAgent(), host: { cwd: fixture.dir } };
      await expect(handlerOf(plugin, 'tools/pre-execute')(exec, async () => ({ kind: 'allow' })))
        .resolves.toEqual({ kind: 'deny', reason: 'captured' });
      expect(captured.length).toBeGreaterThan(0);
      const call = captured[captured.length - 1]!;
      expect(call.command).toBe(process.execPath);
      expect(call.args).toEqual([fixture.entry, 'hook-dispatch', 'PreToolUse', '--tool', 'dsh', '--team-hooks']);
      expect(call.options).toMatchObject({ shell: false, windowsHide: true, cwd: fixture.dir, stdio: ['pipe', 'pipe', 'pipe'] });
      expect((call.options.env as Record<string, string>).ELECTRON_RUN_AS_NODE).toBe('1');
    } finally {
      (childProcess as { spawn: typeof spawn }).spawn = spawn;
      syncBuiltinESMExports();
    }
  });

  it('fails open with no spawns when config has no usable entry or is absent', async () => {
    const plugin = await loadPlugin({ config: { entry: 123 as unknown as string } });
    const agent = makeAgent();
    await expect(handlerOf(plugin, 'agent/created')({ agent, source: 'startup' })).resolves.toBeUndefined();
    const messages = [userMessage('m1', 'hello')];
    const next = vi.fn(async () => ({ kind: 'enter', messages }));
    await expect(handlerOf(plugin, 'agent/pre-step')({ agent, messages, turn: 1, step: 1 }, next))
      .resolves.toEqual({ kind: 'enter', messages });
    const allowNext = vi.fn(async () => ({ kind: 'allow' }));
    await expect(handlerOf(plugin, 'tools/pre-execute')({ name: 'x', arguments: {}, agent }, allowNext))
      .resolves.toEqual({ kind: 'allow' });
    expect(next).toHaveBeenCalledTimes(1);
    expect(allowNext).toHaveBeenCalledTimes(1);
    expect(agent.inject).not.toHaveBeenCalled();
    expect(fixture.calls()).toHaveLength(0);

    const bare = await loadPlugin();
    expect(() => bare.mod.apply(bare.ctx, undefined as unknown as Record<string, unknown>)).not.toThrow();
  });
});
