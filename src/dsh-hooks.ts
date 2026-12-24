/**
 * DeepSeek Harness native hooks.
 *
 * DSH loads TeamAI's generated Cordis plugin through one row in
 * `$DSH_HOME/cordis.patch.yml`. The adapter directory under `~/.teamai/dsh`
 * holds only the content-hashed generated modules and retired bridge files
 * that migration and removal clean up.
 */

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import YAML from 'yaml';
import { z } from 'zod';
import { reconcileHooks } from './hooks.js';
import {
  applyBuiltinOverride,
  installedBuiltinHookDefs,
  resolveCliEntry,
  type BuiltinHookOverride,
} from './builtin-hooks.js';
import type { HookDef } from './types.js';
import { hookAdapterDir } from './locate.js';
import { toolHome } from './tool-home.js';
import { pathExists, readFileSafe, remove, writeIfChanged } from './utils/fs.js';
import {
  DSH_PLUGIN_DEFAULT_TIMEOUTS,
  DSH_PLUGIN_ID,
  buildDshPluginSource,
  dshPluginFileName,
  isTeamaiDshPlugin,
  removeDshPluginFiles,
  removeSupersededDshPluginFiles,
  syncDshPluginArtifact,
  type DshBuiltinEvent,
} from './dsh-plugin.js';
import { log } from '@teamai/shared/log';

export { DSH_PLUGIN_ID, DSH_PLUGIN_MARKER_LINE } from './dsh-plugin.js';

export const DSH_PATCH_FILE = 'cordis.patch.yml';

const LEGACY_HOOKS_FILE = 'hooks.json';
export const DSH_LEGACY_BRIDGE_ID = 'teamai-hooks-claude-code';
export const DSH_LEGACY_BRIDGE_PACKAGE = '@deepseek-ai/dsh-hooks-claude-code';
const LEGACY_BRIDGE_ID = DSH_LEGACY_BRIDGE_ID;
const LEGACY_BRIDGE_PACKAGE = DSH_LEGACY_BRIDGE_PACKAGE;
const LEGACY_OVERLAY_MARKER = '# teamai mounts its hooks from $DSH_HOME/cordis.patch.yml.';
const HASHED_PLUGIN_FILE = /^teamai-hooks\.[0-9a-f]{12}\.mjs$/;
const DEFAULT_BUILTINS = ['session-start', 'stop', 'post-tool-use', 'prompt-submit'];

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

function dispatchEventOf(event: string): DshBuiltinEvent | undefined {
  switch (event) {
    case 'SessionStart': return 'session-start';
    case 'Stop': return 'stop';
    case 'PostToolUse': return 'post-tool-use';
    case 'UserPromptSubmit': return 'prompt-submit';
    default: return undefined;
  }
}

/** Whether DeepSeek Harness is installed: its home (`toolHome('dsh')`) exists. */
export async function isDshInstalled(): Promise<boolean> {
  return pathExists(toolHome('dsh'));
}

/** TeamAI's DSH adapter data directory (generated plugins and retired bridge files). */
export function resolveDshPluginDir(): string {
  return hookAdapterDir('dsh-hooks');
}

/** The retired `dsh --patch` overlay TeamAI generated before the home patch. */
export function resolveDshPatchPath(): string {
  return path.join(resolveDshPluginDir(), DSH_PATCH_FILE);
}

/** The patch list DSH applies on every boot; TeamAI owns at most one insert entry in it. */
export function resolveDshHomePatchPath(): string {
  return path.join(toolHome('dsh'), DSH_PATCH_FILE);
}

function legacyHooksPath(): string {
  return path.join(resolveDshPluginDir(), LEGACY_HOOKS_FILE);
}

export interface DshBuiltinPluginConfig {
  builtins: DshBuiltinEvent[];
  timeouts: DshTimeouts;
}

/** Effective built-in events and timeouts TeamAI mounts for this team configuration. */
export function dshBuiltinPluginConfig(override?: BuiltinHookOverride): DshBuiltinPluginConfig {
  const defs = applyBuiltinOverride(installedBuiltinHookDefs('dsh', false), override);
  const builtins: DshBuiltinEvent[] = [];
  const timeouts: DshTimeouts = {};

  for (const def of defs) {
    const event = dispatchEventOf(def.event);

    if (!event) continue;
    builtins.push(event);
    timeouts[event] = def.timeout ?? DSH_PLUGIN_DEFAULT_TIMEOUTS[event];
  }

  return { builtins, timeouts };
}

export interface DshPluginRowConfig extends DshBuiltinPluginConfig {
  entry: string;
}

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

const isTeamaiInsert = (entry: unknown): entry is YAML.YAMLMap => YAML.isMap(entry)
  && (entry.get('id') === LEGACY_BRIDGE_ID || entry.get('id') === DSH_PLUGIN_ID || entry.get('name') === LEGACY_BRIDGE_PACKAGE);

function isLegacyBridgeEntry(entry: DshRowEntry): boolean {
  return entry.id === LEGACY_BRIDGE_ID || entry.name === LEGACY_BRIDGE_PACKAGE;
}

type MountResult = 'changed' | 'unchanged' | 'invalid';

async function mountDshHooks(desired: { pluginPath: string; config: DshPluginRowConfig } | null): Promise<MountResult> {
  const file = resolveDshHomePatchPath();
  const content = await readFileSafe(file);

  // Never create a missing DSH home just to mount hooks.
  if (desired !== null && content === null && !await pathExists(path.dirname(file))) return 'unchanged';
  const doc: YAML.Document = YAML.parseDocument(content ?? '', { logLevel: 'silent' });

  if (doc.errors.length > 0) return 'invalid';

  if (doc.contents === null) doc.contents = doc.createNode([]);
  const rows = doc.contents;

  if (!YAML.isSeq(rows)) return 'invalid';
  let removedAny = false;

  rows.items = rows.items.filter((row) => {
    const insert = YAML.isMap(row) ? row.get('insert') : undefined;

    if (!YAML.isSeq(insert) || !insert.items.some(isTeamaiInsert)) return true;
    removedAny = true;
    insert.items = insert.items.filter((entry) => !isTeamaiInsert(entry));

    return insert.items.length > 0;
  });

  if (desired !== null) {
    rows.items.push(doc.createNode({
      insert: [{ id: DSH_PLUGIN_ID, name: desired.pluginPath, config: desired.config }],
    }));
  } else if (!removedAny) {
    return 'unchanged';
  }

  if (rows.items.length === 0) {
    if (content === null) return 'unchanged';

    const hasComments = Boolean(
      doc.commentBefore || doc.comment || doc.contents?.commentBefore || doc.contents?.comment,
    ) || /#/.test(doc.toString());

    if (hasComments) return await writeIfChanged(file, doc.toString()) ? 'changed' : 'unchanged';
    await remove(file);

    return 'changed';
  }

  return await writeIfChanged(file, doc.toString()) ? 'changed' : 'unchanged';
}

function warnInvalidPatch(action: 'mount' | 'remove'): void {
  const file = resolveDshHomePatchPath();
  const what = action === 'mount' ? "mount teamai's DeepSeek Harness hooks" : "remove teamai's DeepSeek Harness hooks";
  const command = action === 'mount' ? 'teamai hooks inject' : 'teamai hooks remove';

  log.warn(`${file} is not a YAML patch list, so teamai left it as it is and could not ${what}. Fix the file, then run \`${command}\`.`);
}

/** Move the retired bridge settings out, keeping team-hook records for the new bridge file. */
async function cleanLegacyDshState(manifestPath: string | undefined): Promise<void> {
  const legacyConfig = legacyHooksPath();

  if (await pathExists(legacyConfig)) {
    try {
      await reconcileHooks(legacyConfig, 'dsh', [], { manifestPath, removeAll: true, keepRecords: true });
    } catch (error) {
      log.warn(`Could not reconcile the retired DeepSeek Harness hook config ${legacyConfig}: ${error instanceof Error ? error.message : String(error)}. It is removed as a legacy leftover; team hook records are kept.`);
    }

    await remove(legacyConfig);
  }

  const overlay = resolveDshPatchPath();
  const overlayContent = await readFileSafe(overlay);

  if (overlayContent !== null && overlayContent.startsWith(LEGACY_OVERLAY_MARKER)) await remove(overlay);
}

export interface DshHookReconcileOptions {
  manifestPath?: string;
  removeAll?: boolean;
  builtinOverride?: BuiltinHookOverride;
  heldTeamHookIds?: readonly string[];
  /** Test seam for observing content-hash rotation through reconcile. */
  pluginSource?: string;
}

/** Reconcile the native DSH plugin artifact and its home patch row. */
export async function reconcileDshHooks(
  _teamDefs: HookDef[],
  opts: DshHookReconcileOptions,
): Promise<void> {
  await cleanLegacyDshState(opts.manifestPath);

  if (opts.removeAll) {
    await removeDshPluginFiles(resolveDshPluginDir());

    if (await mountDshHooks(null) === 'invalid') warnInvalidPatch('remove');

    return;
  }

  if (!await isDshInstalled()) return;
  const dir = resolveDshPluginDir();
  const source = opts.pluginSource ?? buildDshPluginSource();
  const sync = await syncDshPluginArtifact(dir, { source, keepSuperseded: true });

  if (sync.foreign) {
    log.warn(`${sync.artifact.path} is not a teamai-generated plugin, so teamai left it as it is and did not mount its DeepSeek Harness hooks. Remove that file, then run \`teamai hooks inject\`.`);

    return;
  }

  const config: DshPluginRowConfig = {
    entry: resolveCliEntry() ?? '',
    ...dshBuiltinPluginConfig(opts.builtinOverride),
  };

  const mounted = await mountDshHooks({ pluginPath: sync.artifact.path, config });

  if (mounted === 'invalid') {
    warnInvalidPatch('mount');

    return;
  }

  await removeSupersededDshPluginFiles(dir, sync.artifact.path);

  if (mounted === 'changed') log.success(`DeepSeek Harness loads teamai's hooks from ${resolveDshHomePatchPath()}`);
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
        const builtins = config.builtins ?? DEFAULT_BUILTINS;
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
          } else if (!HASHED_PLUGIN_FILE.test(path.basename(pluginPath))) {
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

export interface DshHookLeftover {
  path: string;
  kinds: string[];
}

/** Any teamai-owned legacy or current DSH hook leftover, for uninstall discovery. */
export async function findDshHookLeftover(): Promise<DshHookLeftover | null> {
  const kinds: string[] = [];
  let foundPath: string | null = null;
  const patchPath = resolveDshHomePatchPath();
  const patch = await readFileSafe(patchPath);

  if (patch !== null) {
    const doc = YAML.parseDocument(patch, { logLevel: 'silent' });
    const parsedRows = doc.errors.length > 0 ? null : DshPatchSchema.safeParse(doc.toJS());

    if (parsedRows?.success) {
      const entries = patchEntries(parsedRows.data);

      if (entries.some((entry) => entry.id === DSH_PLUGIN_ID || isLegacyBridgeEntry(entry))) {
        kinds.push('home patch row');
        foundPath = patchPath;
      }
    }
  }

  const legacy = legacyHooksPath();

  if (await pathExists(legacy)) {
    kinds.push('legacy bridge config');
    foundPath ??= legacy;
  }

  const overlay = resolveDshPatchPath();
  const overlayContent = await readFileSafe(overlay);

  if (overlayContent !== null && overlayContent.startsWith(LEGACY_OVERLAY_MARKER)) {
    kinds.push('legacy overlay patch');
    foundPath ??= overlay;
  }

  const dir = resolveDshPluginDir();

  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !HASHED_PLUGIN_FILE.test(entry.name)) continue;
      const file = path.join(dir, entry.name);
      const pluginContent = await readFileSafe(file);

      if (pluginContent === null || !isTeamaiDshPlugin(pluginContent)) continue;
      kinds.push('generated plugin');
      foundPath ??= file;
    }
  } catch {
    // No adapter directory: nothing generated is left.
  }

  return foundPath === null ? null : { path: foundPath, kinds };
}

/** The expected current plugin file path without writing anything. */
export function currentDshPluginPath(): string {
  return path.join(resolveDshPluginDir(), dshPluginFileName(buildDshPluginSource()));
}
