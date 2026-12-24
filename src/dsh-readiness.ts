/** Read-only readiness and leftover discovery for native DeepSeek Harness hooks. */

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import YAML from 'yaml';
import { z } from 'zod';
import {
  DSH_BUILTIN_EVENTS,
  DSH_LEGACY_BRIDGE_ID,
  DSH_LEGACY_BRIDGE_PACKAGE,
  DSH_PLUGIN_DEFAULT_TIMEOUTS,
  DSH_PLUGIN_ID,
  isDshPluginFileName,
  isTeamaiDshPlugin,
} from './dsh-plugin.js';
import {
  LEGACY_DSH_OVERLAY_MARKER,
  legacyDshHooksPath,
  resolveDshHomePatchPath,
  resolveDshPatchPath,
  resolveDshPluginDir,
} from './dsh-paths.js';
import { pathExists, readFileSafe } from './utils/fs.js';

const DshTimeoutsSchema = z.record(z.string(), z.number());

type DshTimeouts = z.infer<typeof DshTimeoutsSchema>;

const DshRowConfigSchema = z.object({
  entry: z.string().optional(),
  builtins: z.array(z.string()).optional(),
  timeouts: DshTimeoutsSchema.optional(),
}).passthrough();

const DshRowEntrySchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  config: DshRowConfigSchema.optional(),
}).passthrough();

type DshRowEntry = z.infer<typeof DshRowEntrySchema>;

const DshPatchSchema = z.array(z.object({
  insert: z.array(z.unknown()).optional(),
}).passthrough());

type DshPatch = z.infer<typeof DshPatchSchema>;


function patchEntries(rows: DshPatch): DshRowEntry[] {
  const entries: DshRowEntry[] = [];

  for (const row of rows) {
    for (const entry of row.insert ?? []) {
      const parsed = DshRowEntrySchema.safeParse(entry);

      if (parsed.success) entries.push(parsed.data);
    }
  }

  return entries;
}

function isLegacyBridgeEntry(entry: DshRowEntry): boolean {
  return entry.id === DSH_LEGACY_BRIDGE_ID || entry.name === DSH_LEGACY_BRIDGE_PACKAGE;
}

export interface DshHookInspection {
  /** The native plugin file, home patch row, CLI entry and legacy-row checks all pass. */
  installed: boolean;
  /** Installed and the mounted config enables the `session-start` built-in. */
  ready: boolean;
  problems: string[];
  fix: string;
  homePatchPath: string;
  patchExists: boolean;
  patchUnparseable: boolean;
  legacyBridgeRow: boolean;
  pluginPath?: string;
  entryPath?: string;
  builtins: string[];
  timeouts: DshTimeouts;
}

const DSH_PLUGIN_PROBE_TIMEOUT_MS = 2_000;

const DSH_PLUGIN_PROBE_OK = 'teamai-dsh-plugin-ok';

const DSH_PLUGIN_PROBE = [
  'import { pathToFileURL } from "node:url";',
  'const file = process.env.TEAMAI_DSH_PLUGIN_FILE;',
  'try {',
  '  const mod = await import(pathToFileURL(file).href + "?teamai-health=" + Date.now());',
  '  if (typeof mod.apply === "function") process.stdout.write("teamai-dsh-plugin-ok");',
  '} catch {}',
].join('\n');

/** Offline ESM syntax and `apply` export check in a bounded child process. */
function pluginModuleExportsApply(file: string): boolean {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', DSH_PLUGIN_PROBE], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TEAMAI_DSH_PLUGIN_FILE: file },
    encoding: 'utf8',
    timeout: DSH_PLUGIN_PROBE_TIMEOUT_MS,
    windowsHide: true,
  });

  return result.status === 0 && String(result.stdout ?? '').includes(DSH_PLUGIN_PROBE_OK);
}

/** Shared readiness probe for the native DSH plugin, its home patch row and the CLI entry. */
export async function inspectDshHookInstallation(): Promise<DshHookInspection> {
  const homePatchPath = resolveDshHomePatchPath();
  const content = await readFileSafe(homePatchPath);

  const base: DshHookInspection = {
    installed: false,
    ready: false,
    problems: [],
    fix: '',
    homePatchPath,
    patchExists: content !== null,
    patchUnparseable: false,
    legacyBridgeRow: false,
    builtins: [],
    timeouts: {},
  };

  const installationProblems: string[] = [];
  const sessionProblems: string[] = [];

  if (content === null) {
    installationProblems.push(`${homePatchPath} has no teamai-hooks row`);
  } else {
    const doc = YAML.parseDocument(content, { logLevel: 'silent' });
    let parsedRows = null;

    if (doc.errors.length === 0) {
      try {
        parsedRows = DshPatchSchema.safeParse(doc.contents === null ? [] : doc.toJS());
      } catch {
        parsedRows = null;
      }
    }

    if (parsedRows === null || !parsedRows.success) {
      base.patchUnparseable = true;
      installationProblems.push(`${homePatchPath} is not a YAML patch list`);
    } else {
      const entries = patchEntries(parsedRows.data);

      base.legacyBridgeRow = entries.some(isLegacyBridgeEntry);

      if (base.legacyBridgeRow) installationProblems.push(`${homePatchPath} still has a legacy teamai-hooks-claude-code bridge row`);
      const current = entries.filter((entry) => entry.id === DSH_PLUGIN_ID);

      if (current.length === 0) {
        installationProblems.push(`${homePatchPath} has no teamai-hooks row`);
      } else if (current.length > 1) {
        installationProblems.push(`${homePatchPath} has more than one teamai-hooks row`);
      } else {
        const row = current[0]!;
        const config = row.config ?? {};
        const builtins = config.builtins ?? [...DSH_BUILTIN_EVENTS];
        const timeouts: DshTimeouts = { ...DSH_PLUGIN_DEFAULT_TIMEOUTS, ...config.timeouts };
        base.builtins = builtins;
        base.timeouts = timeouts;

        if (row.name === undefined || !path.isAbsolute(row.name)) {
          installationProblems.push(`${homePatchPath}'s teamai-hooks row does not name an absolute plugin path`);
        } else {
          const pluginPath = row.name;
          base.pluginPath = pluginPath;
          const pluginSource = await readFileSafe(pluginPath);

          if (pluginSource === null) {
            installationProblems.push(`${pluginPath} does not exist`);
          } else if (!isTeamaiDshPlugin(pluginSource)) {
            installationProblems.push(`${pluginPath} is not a teamai-generated plugin`);
          } else if (!isDshPluginFileName(path.basename(pluginPath))) {
            installationProblems.push(`${pluginPath} is not a generated teamai-hooks.<hash>.mjs plugin`);
          } else if (!pluginModuleExportsApply(pluginPath)) {
            installationProblems.push(`${pluginPath} is not a valid generated plugin module exporting apply`);
          }
        }

        if (config.entry === undefined || config.entry.length === 0) {
          installationProblems.push(`${homePatchPath}'s teamai-hooks row has no CLI entry path`);
        } else {
          base.entryPath = config.entry;

          if (!await pathExists(config.entry)) installationProblems.push(`${config.entry} does not exist`);
        }

        if (!builtins.includes('session-start')) {
          sessionProblems.push('session-start is disabled in the teamai-hooks row config, so project rules will not reach DeepSeek Harness sessions');
        }
      }
    }
  }

  const problems = [...installationProblems, ...sessionProblems];
  const installed = installationProblems.length === 0;
  const ready = installed && sessionProblems.length === 0;
  const actions: string[] = [];

  if (base.legacyBridgeRow) {
    actions.push('Run `teamai pull` to remove the retired Claude hook bridge row and load the native plugin, then restart or recompose DeepSeek Harness');
  } else if (installationProblems.length > 0) {
    actions.push('Run `teamai hooks inject` to reconcile DeepSeek Harness hooks');
  }

  if (sessionProblems.length > 0) {
    actions.push('Re-enable `Hook dispatch session-start` (remove it from `builtin.disabled` in hooks/hooks.yaml if the team disabled it), then run `teamai hooks inject`');
  }

  const fix = problems.length === 0 ? '' : `${problems.join('. ')}. ${actions.join('. ')}.`;

  return {
    ...base,
    installed,
    ready,
    problems,
    fix,
  };
}

/** Any teamai-owned legacy or current DSH hook leftover, for uninstall discovery. */
export async function findDshHookLeftover(): Promise<string | null> {
  let foundPath: string | null = null;
  const patchPath = resolveDshHomePatchPath();
  const patch = await readFileSafe(patchPath);

  if (patch !== null) {
    const doc = YAML.parseDocument(patch, { logLevel: 'silent' });
    const parsedRows = doc.errors.length > 0 ? null : DshPatchSchema.safeParse(doc.toJS());

    if (parsedRows?.success) {
      const entries = patchEntries(parsedRows.data);

      if (entries.some((entry) => entry.id === DSH_PLUGIN_ID || isLegacyBridgeEntry(entry))) {
        foundPath = patchPath;
      }
    }
  }

  const legacy = legacyDshHooksPath();

  if (await pathExists(legacy)) {
    foundPath ??= legacy;
  }

  const overlay = resolveDshPatchPath();
  const overlayContent = await readFileSafe(overlay);

  if (overlayContent !== null && overlayContent.startsWith(LEGACY_DSH_OVERLAY_MARKER)) {
    foundPath ??= overlay;
  }

  const dir = resolveDshPluginDir();

  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !isDshPluginFileName(entry.name)) continue;
      const file = path.join(dir, entry.name);
      const pluginContent = await readFileSafe(file);

      if (pluginContent === null || !isTeamaiDshPlugin(pluginContent)) continue;
      foundPath ??= file;
    }
  } catch {
    // No adapter directory: nothing generated is left.
  }

  return foundPath;
}
