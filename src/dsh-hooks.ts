/**
 * DeepSeek Harness hook bridge.
 *
 * DSH ships the Claude Code hook bridge as a loadable plugin, but it does not
 * read Claude's settings files itself. Keep the generated Claude-compatible
 * hook config under TeamAI's data directory, and mount the plugin from the
 * member's `$DSH_HOME/cordis.patch.yml`, which dsh applies on every boot (#1219).
 */

import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { getAgentVersion } from './agent-version.js';
import { reconcileHooks } from './hooks.js';
import type { BuiltinHookOverride } from './builtin-hooks.js';
import { isAgentExcluded, type HookDef, type LocalConfig } from './types.js';
import { hookAdapterDir } from './locate.js';
import { toolHome } from './tool-home.js';
import { execCommand, formatCommand } from './utils/exec.js';
import { pathExists, readFileSafe, readJsonObject, remove, writeIfChanged } from './utils/fs.js';
import { log } from './utils/logger.js';

export const DSH_HOOK_CONFIG_FILE = 'hooks.json';
export const DSH_PATCH_FILE = 'cordis.patch.yml';
export const DSH_HOOK_PLUGIN_ID = 'teamai-hooks-claude-code';
export const DSH_HOOK_PLUGIN_PACKAGE = '@deepseek-ai/dsh-hooks-claude-code';
export const DSH_HOOK_PROTOCOL_PACKAGE = '@deepseek-ai/dsh-hook-protocol';
export const DSH_HOOK_PLUGIN_PACKAGES = [DSH_HOOK_PLUGIN_PACKAGE, DSH_HOOK_PROTOCOL_PACKAGE] as const;

const DSH_PROFILES_DIR = 'profiles';

// DeepSeek Harness rejects `dsh plugin --profile desktop` because Electron manages that profile.
const DSH_RESERVED_DESKTOP_PROFILE = 'desktop';
const DSH_PLUGIN_INSTALL_TIMEOUT_MS = 60_000;

const PackageManifestSchema = z.object({
  version: z.string().min(1),
});

export type DshPluginIssue =
  | { readonly pkg: string; readonly kind: 'missing' }
  | { readonly pkg: string; readonly kind: 'mismatch'; readonly installedVersion: string; readonly expectedVersion: string };

export interface DshProfilePluginStatus {
  readonly profile: string;
  readonly issues: readonly DshPluginIssue[];
  readonly ok: boolean;
}

export interface DshHookPluginsInspection {
  readonly dshVersion: string;
  readonly profiles: readonly DshProfilePluginStatus[];
  readonly ok: boolean;
}

export function resolveDshProfilesDir(): string {
  return path.join(toolHome('dsh'), DSH_PROFILES_DIR);
}

/** CLI-manageable profiles under `$DSH_HOME/profiles`, sorted with `default` first. */
export async function listDshProfiles(): Promise<string[]> {
  const dir = resolveDshProfilesDir();
  let entries: fs.Dirent[];

  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const profiles: string[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.toLowerCase() === DSH_RESERVED_DESKTOP_PROFILE) continue;

    if (entry.isDirectory()) {
      profiles.push(entry.name);
      continue;
    }

    if (entry.isSymbolicLink()) {
      try {
        if ((await fs.promises.stat(path.join(dir, entry.name))).isDirectory()) profiles.push(entry.name);
      } catch {
        // Ignore dangling symlinks.
      }
    }
  }

  return profiles.sort((a, b) => {
    if (a === 'default') return -1;

    if (b === 'default') return 1;

    return a.localeCompare(b);
  });
}

async function readInstalledPackageVersion(profileDir: string, pkg: string): Promise<string | null> {
  const manifestPath = path.join(profileDir, 'node_modules', ...pkg.split('/'), 'package.json');
  const read = await readJsonObject(manifestPath);

  if (read.kind !== 'ok') return null;
  const parsed = PackageManifestSchema.safeParse(read.value);

  return parsed.success ? parsed.data.version : null;
}

/**
 * Inspect whether `@deepseek-ai/dsh-hooks-claude-code` and its peer
 * `@deepseek-ai/dsh-hook-protocol` are installed at the version matching
 * `dsh --version` across every CLI profile under `$DSH_HOME/profiles`.
 */
export async function inspectDshHookPlugins(): Promise<DshHookPluginsInspection> {
  const [dshVersion, profileNames] = await Promise.all([
    getAgentVersion('dsh'),
    listDshProfiles(),
  ]);

  const profilesDir = resolveDshProfilesDir();

  const profiles = await Promise.all(profileNames.map(async (profile): Promise<DshProfilePluginStatus> => {
    const profileDir = path.join(profilesDir, profile);

    const [hooksVersion, protocolVersion] = await Promise.all([
      readInstalledPackageVersion(profileDir, DSH_HOOK_PLUGIN_PACKAGE),
      readInstalledPackageVersion(profileDir, DSH_HOOK_PROTOCOL_PACKAGE),
    ]);

    const issues: DshPluginIssue[] = [];

    if (hooksVersion === null) {
      issues.push({ pkg: DSH_HOOK_PLUGIN_PACKAGE, kind: 'missing' });
    } else if (dshVersion && hooksVersion !== dshVersion) {
      issues.push({ pkg: DSH_HOOK_PLUGIN_PACKAGE, kind: 'mismatch', installedVersion: hooksVersion, expectedVersion: dshVersion });
    }

    if (protocolVersion === null) {
      issues.push({ pkg: DSH_HOOK_PROTOCOL_PACKAGE, kind: 'missing' });
    } else if (dshVersion && protocolVersion !== dshVersion) {
      issues.push({ pkg: DSH_HOOK_PROTOCOL_PACKAGE, kind: 'mismatch', installedVersion: protocolVersion, expectedVersion: dshVersion });
    } else if (!dshVersion && hooksVersion !== null && protocolVersion !== hooksVersion) {
      issues.push({ pkg: DSH_HOOK_PROTOCOL_PACKAGE, kind: 'mismatch', installedVersion: protocolVersion, expectedVersion: hooksVersion });
    }

    return { profile, issues, ok: issues.length === 0 };
  }));

  return {
    dshVersion,
    profiles,
    ok: profiles.length > 0 && profiles.every((profile) => profile.ok),
  };
}

function dshPluginSpecs(issues: readonly DshPluginIssue[], dshVersion: string): string[] {
  return issues.map((issue) => {
    const targetVersion = issue.kind === 'mismatch' ? issue.expectedVersion : (dshVersion || '<dsh-version>');

    return `${issue.pkg}@${targetVersion}`;
  });
}

function formatDshPluginInstallCommand(profile: string, specs: readonly string[]): string {
  return formatCommand('dsh', ['plugin', '--profile', profile, 'add', ...specs]);
}

function describeIssue(issue: DshPluginIssue): string {
  return issue.kind === 'missing'
    ? `missing ${issue.pkg}`
    : `${issue.pkg}@${issue.installedVersion} (expected ${issue.expectedVersion})`;
}

/** Human-readable diagnosis and exact `dsh plugin` fix command(s) for a failing inspection. */
export function describeDshHookPluginProblems(inspection: DshHookPluginsInspection): string {
  if (inspection.ok) return '';
  const suffix = inspection.dshVersion ? `@${inspection.dshVersion}` : '@<dsh-version>';
  const versionHint = inspection.dshVersion ? '' : ' (replace <dsh-version> with the output of `dsh --version`)';

  if (inspection.profiles.length === 0) {
    const specs = DSH_HOOK_PLUGIN_PACKAGES.map((pkg) => `${pkg}${suffix}`).join(' ');

    return `DeepSeek Harness has no CLI profile under ${resolveDshProfilesDir()} with ${DSH_HOOK_PLUGIN_PACKAGE} and `
      + `${DSH_HOOK_PROTOCOL_PACKAGE} installed, so dsh cannot load teamai's hooks. Run \`dsh plugin --profile <name> `
      + `add ${specs}\` for each profile you use (for example \`headless\` or \`web\`)${versionHint}.`;
  }

  const broken = inspection.profiles.flatMap((profile) => {
    if (profile.ok) return [];
    const specs = dshPluginSpecs(profile.issues, inspection.dshVersion);
    const cmd = formatDshPluginInstallCommand(profile.profile, specs);
    const summary = profile.issues.map(describeIssue).join(' and ');

    return [`DeepSeek Harness profile "${profile.profile}" has ${summary}. Run: \`${cmd}\``];
  });

  return `${broken.join('; ')}${versionHint}.`;
}

async function ensureDshHookPluginsInstalled(): Promise<void> {
  const inspection = await inspectDshHookPlugins();

  if (inspection.ok) return;

  if (inspection.profiles.length === 0 || !inspection.dshVersion) {
    log.warn(describeDshHookPluginProblems(inspection));

    return;
  }

  for (const profile of inspection.profiles) {
    if (profile.ok) continue;
    const specs = dshPluginSpecs(profile.issues, inspection.dshVersion);
    const args = ['plugin', '--profile', profile.profile, 'add', ...specs];
    const cmd = formatCommand('dsh', args);

    try {
      const result = await execCommand('dsh', args, { timeoutMs: DSH_PLUGIN_INSTALL_TIMEOUT_MS });

      if (result.code === 0) {
        log.success(`Installed DeepSeek Harness hook plugins in profile "${profile.profile}" (${inspection.dshVersion})`);
      } else {
        const detail = (result.stderr || result.stdout).trim().replace(/\s+/g, ' ').slice(-200);
        log.warn(`Could not install DeepSeek Harness hook plugins in profile "${profile.profile}"`
          + `${detail ? ` (${detail})` : ''}. Run manually: \`${cmd}\`.`);
      }
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      log.warn(`Could not install DeepSeek Harness hook plugins in profile "${profile.profile}" (${detail}). `
        + `Run manually: \`${cmd}\`.`);
    }
  }
}

/**
 * Whether DeepSeek Harness is installed: its home (`toolHome('dsh')`) exists.
 * The hook bridge, the user-scope rules file, doctor and init all ask here.
 */
export async function isDshInstalled(): Promise<boolean> {
  return pathExists(toolHome('dsh'));
}

export function resolveDshHookConfigPath(): string {
  return path.join(hookAdapterDir('dsh-hooks'), DSH_HOOK_CONFIG_FILE);
}

/**
 * The `dsh --patch` overlay teamai asked members to pass before #1219. It is
 * kept as an empty patch list: dsh fails to boot on a missing overlay, and the
 * home patch already mounts the hooks, so inserting them again would load them twice.
 */
export function resolveDshPatchPath(): string {
  return path.join(hookAdapterDir('dsh-hooks'), DSH_PATCH_FILE);
}

const DSH_LEGACY_PATCH = '# teamai mounts its hooks from $DSH_HOME/cordis.patch.yml. Passing this file to dsh --patch is no longer needed.\n[]\n';

/** The patch list dsh applies on every boot: the member's file, in which teamai owns one row. */
export function resolveDshHomePatchPath(): string {
  return path.join(toolHome('dsh'), DSH_PATCH_FILE);
}

const isTeamaiRow = (entry: unknown): entry is YAML.YAMLMap => YAML.isMap(entry) && entry.get('id') === DSH_HOOK_PLUGIN_ID;

/**
 * Set teamai's row in `$DSH_HOME/cordis.patch.yml` to mount `configPath`, or
 * drop it when `configPath` is null, keeping the member's rows and comments.
 * A file left with no rows is removed. Returns whether the file changed, or
 * null when it does not parse as a patch list, in which case it is left alone.
 */
async function mountDshHooks(configPath: string | null): Promise<boolean | null> {
  const file = resolveDshHomePatchPath();
  const content = await readFileSafe(file);
  const doc: YAML.Document = YAML.parseDocument(content ?? '');

  if (doc.errors.length > 0) return null;

  if (doc.contents === null) doc.contents = doc.createNode([]);
  const rows = doc.contents;

  if (!YAML.isSeq(rows)) return null;
  let removedAny = false;
  rows.items = rows.items.filter((row) => {
    const insert = YAML.isMap(row) ? row.get('insert') : undefined;

    if (!YAML.isSeq(insert) || !insert.items.some(isTeamaiRow)) return true;
    removedAny = true;
    insert.items = insert.items.filter((entry) => !isTeamaiRow(entry));

    return insert.items.length > 0;
  });

  if (configPath !== null) {
    rows.items.push(doc.createNode({
      insert: [{ id: DSH_HOOK_PLUGIN_ID, name: DSH_HOOK_PLUGIN_PACKAGE, config: { configPath } }],
    }));
  } else if (!removedAny) {
    return false;
  }

  if (rows.items.length === 0) {
    if (content === null) return false;

    const hasComments = Boolean(
      doc.commentBefore || doc.comment || doc.contents?.commentBefore || doc.contents?.comment,
    ) || /#/.test(doc.toString());

    if (hasComments) {
      return writeIfChanged(file, doc.toString());
    }

    await remove(file);

    return true;
  }

  return writeIfChanged(file, doc.toString());
}

/** Whether `$DSH_HOME/cordis.patch.yml` mounts teamai's hooks from `configPath`. */
export async function isDshHooksMounted(configPath: string): Promise<boolean> {
  const content = await readFileSafe(resolveDshHomePatchPath());
  const doc = YAML.parseDocument(content ?? '');
  const rows: unknown = doc.errors.length > 0 ? null : doc.toJS();

  return Array.isArray(rows) && rows.some((row: { insert?: unknown }) => Array.isArray(row?.insert)
    && row.insert.some((entry: { id?: unknown; name?: unknown; config?: { configPath?: unknown } }) =>
      entry?.id === DSH_HOOK_PLUGIN_ID && entry.name === DSH_HOOK_PLUGIN_PACKAGE && entry.config?.configPath === configPath));
}

/**
 * dsh runs hook commands in its sandbox, `DSH_PERMISSION_MODE` (default
 * `workspace-write`) rooted where dsh starts, so the hooks that write
 * teamai's state cannot unless that is $HOME (#1219). Null when dsh is not
 * installed or excluded, or the sandbox is off.
 */
export async function dshSandboxNote(localConfig: Pick<LocalConfig, 'disabledAgents' | 'enabledAgents'>): Promise<string | null> {
  if (isAgentExcluded(localConfig, 'dsh') || !(await isDshInstalled())) return null;

  if (process.env.DSH_PERMISSION_MODE === 'danger-full-access') return null;

  return 'DeepSeek Harness runs teamai\'s hooks in its sandbox, which lets them write only under the directory dsh '
    + 'starts in. Unless that is your home directory, or DSH_PERMISSION_MODE=danger-full-access is set, the '
    + 'session-start sync and usage tracking cannot write teamai\'s state: run `teamai pull` yourself.';
}

export interface DshHookReconcileOptions {
  /** Omitted to reconcile the built-in hooks alone (see ReconcileHooksOptions.manifestPath). */
  manifestPath?: string;
  removeAll?: boolean;
  builtinOverride?: BuiltinHookOverride;
  /** The team hook ids a workspace holds back (#913), kept as installed. */
  heldTeamHookIds?: readonly string[];
  /** Install missing/mismatched hook plugins into existing DSH profiles (interactive runs only, never hook-triggered silent pulls). */
  installPlugins?: boolean;
}

/**
 * Reconcile TeamAI's normal Claude-shaped hook set into DSH's bridge config,
 * and mount it from `$DSH_HOME/cordis.patch.yml`. The adapter is intentionally
 * user-scoped: DSH's skill provider and its home patch both resolve from the
 * user's DSH installation, even when TeamAI is reconciling a project-scoped
 * team config.
 */
export async function reconcileDshHooks(
  teamDefs: HookDef[],
  opts: DshHookReconcileOptions,
): Promise<void> {
  const configPath = resolveDshHookConfigPath();
  const patchPath = resolveDshPatchPath();

  await reconcileHooks(configPath, 'dsh', teamDefs, {
    manifestPath: opts.manifestPath,
    removeAll: opts.removeAll,
    builtinOverride: opts.builtinOverride,
    heldTeamHookIds: opts.heldTeamHookIds,
  });

  const homePatchPath = resolveDshHomePatchPath();

  if (opts.removeAll) {
    const mounted = await mountDshHooks(null);

    if (mounted === null) {
      log.warn(`${homePatchPath} is not a YAML patch list, so teamai left it as it is and could not remove `
        + "teamai's DeepSeek Harness hooks. Fix the file, then run `teamai hooks remove`.");
    } else if (mounted) {
      log.success(`Removed teamai's DeepSeek Harness hooks from ${homePatchPath}`);
    }

    if (await pathExists(patchPath)) await remove(patchPath);

    return;
  }

  await writeIfChanged(patchPath, DSH_LEGACY_PATCH);
  const mounted = await mountDshHooks(configPath);

  if (mounted === null) {
    log.warn(`${homePatchPath} is not a YAML patch list, so teamai left it as it is and DeepSeek Harness `
      + 'does not load teamai\'s hooks. Fix the file, then run `teamai hooks inject`.');
  } else if (mounted) {
    log.success(`DeepSeek Harness loads teamai's hooks from ${homePatchPath}`);
  }

  if (opts.installPlugins) {
    await ensureDshHookPluginsInstalled();
  }
}
