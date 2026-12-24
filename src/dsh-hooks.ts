/**
 * DeepSeek Harness native hooks.
 *
 * DSH loads TeamAI's generated Cordis plugin through one row in
 * `$DSH_HOME/cordis.patch.yml`. The adapter directory under `~/.teamai/dsh`
 * holds only the content-hashed generated modules and retired bridge files
 * that migration and removal clean up.
 */

import { reconcileHooks, type ReconcileHooksOptions } from './hooks.js';
import {
  applyBuiltinOverride,
  installedBuiltinHookDefs,
  resolveCliEntry,
  type BuiltinHookOverride,
} from './builtin-hooks.js';
import { removeDshPluginFiles, removeSupersededDshPluginFiles, syncDshPluginArtifact, DSH_PLUGIN_DEFAULT_TIMEOUTS, buildDshPluginSource, type DshBuiltinEvent } from './dsh-plugin.js';
import {
  LEGACY_DSH_OVERLAY_MARKER,
  isDshInstalled,
  legacyDshHooksPath,
  resolveDshHomePatchPath,
  resolveDshPatchPath,
  resolveDshPluginDir,
} from './dsh-paths.js';
import { mountDshHooks, type DshPatchDesired } from './dsh-patch.js';
import { bridgedTeamHookFile } from './bridged-team-hooks.js';
import { log } from '@teamai/shared/log';
import { pathExists, readFileSafe, remove } from './utils/fs.js';

export {
  DSH_LEGACY_BRIDGE_ID,
  DSH_LEGACY_BRIDGE_PACKAGE,
  DSH_PATCH_FILE,
  DSH_PLUGIN_ID,
  DSH_PLUGIN_MARKER_LINE,
  currentDshPluginPath,
  isDshInstalled,
  resolveDshHomePatchPath,
  resolveDshPatchPath,
  resolveDshPluginDir,
} from './dsh-paths.js';

export { inspectDshHookInstallation, findDshHookLeftover } from './dsh-readiness.js';

export type { DshHookInspection } from './dsh-readiness.js';

export function dshDispatchEventOf(event: string): DshBuiltinEvent | undefined {
  switch (event) {
    case 'SessionStart': return 'session-start';
    case 'Stop': return 'stop';
    case 'PostToolUse': return 'post-tool-use';
    case 'UserPromptSubmit': return 'prompt-submit';
    default: return undefined;
  }
}

export interface DshBuiltinPluginConfig {
  builtins: DshBuiltinEvent[];
  timeouts: Record<string, number>;
}

/** Effective built-in events and timeouts TeamAI mounts for this team configuration. */
export function dshBuiltinPluginConfig(override?: BuiltinHookOverride): DshBuiltinPluginConfig {
  const defs = applyBuiltinOverride(installedBuiltinHookDefs('dsh', false), override);
  const builtins: DshBuiltinEvent[] = [];
  const timeouts: Record<string, number> = {};

  for (const def of defs) {
    const event = dshDispatchEventOf(def.event);

    if (!event) continue;
    builtins.push(event);
    timeouts[event] = def.timeout ?? DSH_PLUGIN_DEFAULT_TIMEOUTS[event] ?? 10;
  }

  return { builtins, timeouts };
}

export interface DshPluginRowConfig extends DshBuiltinPluginConfig {
  entry: string;
}

function warnInvalidPatch(action: 'mount' | 'remove'): void {
  const file = resolveDshHomePatchPath();
  const what = action === 'mount' ? "mount teamai's DeepSeek Harness hooks" : "remove teamai's DeepSeek Harness hooks";
  const command = action === 'mount' ? 'teamai hooks inject' : 'teamai hooks remove';

  log.warn(`${file} is not a YAML patch list, so teamai left it as it is and could not ${what}. Fix the file, then run \`${command}\`.`);
}

/** Move the retired bridge settings out, keeping team-hook records for the new bridge file. */
async function cleanLegacyDshState(manifestPath: string | undefined): Promise<void> {
  const legacyConfig = legacyDshHooksPath();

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

  if (overlayContent !== null && overlayContent.startsWith(LEGACY_DSH_OVERLAY_MARKER)) await remove(overlay);
}

export interface DshHookReconcileOptions {
  manifestPath?: string;
  removeAll?: boolean;
  builtinOverride?: BuiltinHookOverride;
}

/** Reconcile the native DSH plugin artifact and its home patch row. */
export async function reconcileDshHooks(opts: DshHookReconcileOptions): Promise<void> {
  await cleanLegacyDshState(opts.manifestPath);

  if (opts.removeAll) {
    await removeDshPluginFiles(resolveDshPluginDir());

    if (await mountDshHooks(resolveDshHomePatchPath(), null) === 'invalid') warnInvalidPatch('remove');

    return;
  }

  if (!await isDshInstalled()) return;
  const dir = resolveDshPluginDir();
  const source = buildDshPluginSource();
  const sync = await syncDshPluginArtifact(dir, { source, keepSuperseded: true });

  if (sync.foreign) {
    log.warn(`${sync.artifact.path} is not a teamai-generated plugin, so teamai left it as it is and did not mount its DeepSeek Harness hooks. Remove that file, then run \`teamai hooks inject\`.`);

    return;
  }

  const config: DshPluginRowConfig = {
    entry: resolveCliEntry() ?? '',
    ...dshBuiltinPluginConfig(opts.builtinOverride),
  };

  const desired: DshPatchDesired = { pluginPath: sync.artifact.path, config };
  const mounted = await mountDshHooks(resolveDshHomePatchPath(), desired);

  if (mounted === 'invalid') {
    warnInvalidPatch('mount');

    return;
  }

  await removeSupersededDshPluginFiles(dir, sync.artifact.path);

  if (mounted === 'changed') log.success(`DeepSeek Harness loads teamai's hooks from ${resolveDshHomePatchPath()}`);
}

/** Reconcile and delete the DSH bridged team-hooks file after a hook removal. */
export async function removeDshBridgedTeamHooks(options: ReconcileHooksOptions = {}): Promise<void> {
  const file = bridgedTeamHookFile('dsh');
  await reconcileHooks(file, 'dsh', [], { ...options, removeAll: true });
  await remove(file);
}
