/**
 * The POSIX `$PWD` gate teamai renders for a project-scoped team hook, and
 * its root. Shared by the renderer's readers and the bridged dispatcher, which
 * skips a gate whose root is gone before spawning its shell (#41).
 */

/**
 * Matches a POSIX gate and captures its *first* quoted root, which is always
 * the native spelling: on Windows the MSYS spelling follows as an optional
 * second test, on a non-Windows root the two are the same and only one is
 * written. Reading the native form back keeps the root comparable with the
 * Windows paths the callers hold.
 */
const POSIX_GATE_ROOT_RE = /^if \[ "\$PWD" = ('(?:[^']|'"'"')*') \](?: \|\| \[ "\$PWD" = '(?:[^']|'"'"')*' \])? \|\| case "\$PWD" in /;

/** The project root a POSIX gate was rendered for, or null for an ungated or cmd.exe-gated command. */
export function gatedProjectRoot(command: string): string | null {
  const quoted = POSIX_GATE_ROOT_RE.exec(command)?.[1];

  return quoted ? quoted.slice(1, -1).split(`'"'"'`).join("'") : null;
}
