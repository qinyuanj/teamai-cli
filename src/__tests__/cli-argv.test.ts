import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { parseCliArgs } from '../cli-argv.js';

/** Electron-as-Node has process.versions.electron and no process.defaultApp. */
describe('CLI argv under Electron-as-Node', () => {
  afterEach(() => {
    delete (process.versions as { electron?: string }).electron;
  });

  it('reads the command after the entry script, as node does', async () => {
    Object.defineProperty(process.versions, 'electron', { value: '44.11.5', configurable: true });
    const action = vi.fn();
    const program = new Command().name('teamai');
    program.command('hook-dispatch <event>').option('--tool <name>').action((event, options) => action(event, options));

    await parseCliArgs(program, ['C:\\DeepSeek Harness.exe', 'C:\\teamai\\dist\\index.js', 'hook-dispatch', 'session-start', '--tool', 'dsh']);

    expect(action).toHaveBeenCalledWith('session-start', expect.objectContaining({ tool: 'dsh' }));
  });
});
