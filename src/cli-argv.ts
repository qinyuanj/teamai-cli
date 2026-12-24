import type { Command } from 'commander';

/**
 * Parse an explicit Node-shaped argv. Electron-as-Node exposes
 * `process.versions.electron` without `process.defaultApp`, so Commander would
 * otherwise treat argv[1] — teamai's entry script — as the command. Our DSH
 * plugin always starts `electron <entry> ...`, the same shape as node.
 */
export async function parseCliArgs(command: Command, argv: readonly string[]): Promise<void> {
  await command.parseAsync([...argv], { from: 'node' });
}
