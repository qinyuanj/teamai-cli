import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgedTeamHookFile, isBridgedTeamHookTool, runBridgedTeamHooks } from '../bridged-team-hooks.js';

describe('DSH bridged team hooks', () => {
  const originalHome = process.env.HOME;
  let root: string;
  let project: string;
  let script: string;
  let seen: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-dsh-bridged-')));
    process.env.HOME = path.join(root, 'home');
    project = path.join(root, 'project');
    fs.mkdirSync(project, { recursive: true });
    script = path.join(root, 'hook.cjs');
    seen = path.join(root, 'seen.json');
    fs.writeFileSync(script, [
      "const fs = require('node:fs');",
      "const [mode, out] = process.argv.slice(2);",
      "const input = fs.readFileSync(0, 'utf8');",
      "if (out) fs.writeFileSync(out, input);",
      "if (mode === 'block') process.stdout.write(JSON.stringify({ decision: 'block', reason: 'blocked by test hook' }) + '\\n');",
      "if (mode === 'context') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'context from test hook' } }) + '\\n');",
      "if (mode === 'plain') process.stdout.write('plain context from test hook\\n');",
      '',
    ].join('\n'));
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const quote = (value: string) => `"${value}"`;
  const command = (mode: string, out?: string) => ['node', quote(script), mode, ...(out ? [quote(out)] : [])].join(' ');
  const entry = (hookCommand: string, matcher = '*', id = 'team') => ({
    matcher, hooks: [{ type: 'command', command: hookCommand }], description: `[teamai:hook:${id}]`,
  });
  const install = (hooks: Record<string, unknown[]>) => {
    const file = bridgedTeamHookFile('dsh');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ hooks }));
  };

  it('is a bridged tool', () => {
    expect(isBridgedTeamHookTool('dsh')).toBe(true);
  });

  it.each([
    ['bash', 'Bash'], ['pwsh', 'Bash'], ['read', 'Read'], ['write', 'Write'], ['edit', 'Edit'],
    ['apply_patch', 'Edit'], ['glob', 'Glob'], ['grep', 'Grep'], ['web_search', 'WebSearch'],
    ['web_fetch', 'WebFetch'], ['subagent', 'Task'], ['skill', 'Skill'], ['run_code', 'run_code'],
  ])('maps DSH tool %s to Claude tool %s for matching and the hook payload', async (dshTool, claudeTool) => {
    install({ PreToolUse: [entry(command('block', seen), claudeTool)] });

    const reply = await runBridgedTeamHooks('dsh', 'PreToolUse', JSON.stringify({ cwd: project, tool_name: dshTool, tool_input: { command: 'ls' } }));

    expect(JSON.parse(reply.stdout)).toEqual({ block: 'blocked by test hook' });
    expect(JSON.parse(fs.readFileSync(seen, 'utf8')).tool_name).toBe(claudeTool);
  });

  it('returns a UserPromptSubmit block to the host', async () => {
    install({ UserPromptSubmit: [entry(command('block'))] });

    const reply = await runBridgedTeamHooks('dsh', 'UserPromptSubmit', JSON.stringify({ cwd: project, prompt: 'fix it' }));

    expect(reply).toEqual({ code: 0, stdout: JSON.stringify({ block: 'blocked by test hook' }), stderr: '' });
  });

  it('returns PostToolUse block feedback and context together', async () => {
    install({ PostToolUse: [entry(command('block'), 'Bash', 'tests-next'), entry(command('context'), 'Bash', 'lint-next')] });

    const reply = await runBridgedTeamHooks('dsh', 'PostToolUse', JSON.stringify({ cwd: project, tool_name: 'bash', tool_input: {} }));

    expect(JSON.parse(reply.stdout)).toEqual({ block: 'blocked by test hook', context: 'context from test hook' });
  });

  it('returns plain PostToolUse stdout as context', async () => {
    install({ PostToolUse: [entry(command('plain'))] });

    const reply = await runBridgedTeamHooks('dsh', 'PostToolUse', JSON.stringify({ cwd: project, tool_name: 'edit', tool_input: {} }));

    expect(JSON.parse(reply.stdout)).toEqual({ context: 'plain context from test hook' });
  });

  it('returns a Stop block to the host', async () => {
    install({ Stop: [entry(command('block'))] });

    const reply = await runBridgedTeamHooks('dsh', 'Stop', JSON.stringify({ cwd: project }));

    expect(reply).toEqual({ code: 0, stdout: JSON.stringify({ block: 'blocked by test hook' }), stderr: '' });
  });
});
