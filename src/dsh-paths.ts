/** Shared paths and identities for the native DeepSeek Harness hooks integration. */

import path from 'node:path';
import { hookAdapterDir } from './locate.js';
import { toolHome } from './tool-home.js';
import { pathExists } from './utils/fs.js';
import { buildDshPluginSource, dshPluginFileName } from './dsh-plugin.js';

export {
  DSH_LEGACY_BRIDGE_ID,
  DSH_LEGACY_BRIDGE_PACKAGE,
  DSH_PLUGIN_ID,
  DSH_PLUGIN_MARKER_LINE,
} from './dsh-plugin.js';

export const DSH_PATCH_FILE = 'cordis.patch.yml';
export const LEGACY_DSH_OVERLAY_MARKER = '# teamai mounts its hooks from $DSH_HOME/cordis.patch.yml.';

export async function isDshInstalled(): Promise<boolean> {
  return pathExists(toolHome('dsh'));
}

export function resolveDshPluginDir(): string {
  return hookAdapterDir('dsh-hooks');
}

export function resolveDshPatchPath(): string {
  return path.join(resolveDshPluginDir(), DSH_PATCH_FILE);
}

export function resolveDshHomePatchPath(): string {
  return path.join(toolHome('dsh'), DSH_PATCH_FILE);
}

export function legacyDshHooksPath(): string {
  return path.join(resolveDshPluginDir(), 'hooks.json');
}

/** The expected current plugin file path without writing anything. */
export function currentDshPluginPath(): string {
  return path.join(resolveDshPluginDir(), dshPluginFileName(buildDshPluginSource()));
}
