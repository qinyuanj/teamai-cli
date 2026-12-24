import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { syncDshPluginArtifact } from '../../dsh-plugin.js';

export type DshHandler = (...args: unknown[]) => unknown;

export interface DshPluginModule {
  apply(ctx: DshPluginContext, config: Record<string, unknown>): void;
}

export interface DshPluginContext {
  on(event: string, handler: DshHandler): void;
  get(name: string): unknown;
  effect(callback: unknown): void;
  logger: Record<string, (...args: unknown[]) => void>;
}

export interface LoadedDshPlugin {
  file: string;
  source: string;
  mod: DshPluginModule;
  handlers: Map<string, DshHandler>;
  ctx: DshPluginContext;
}

/** Load the generated plugin straight from a temp file outside any node_modules. */
export async function loadDshPlugin(options: {
  dir: string;
  source: string;
  get?: (name: string) => unknown;
}): Promise<LoadedDshPlugin> {
  const result = await syncDshPluginArtifact(options.dir, { source: options.source });

  if (result.foreign) throw new Error(`foreign file at ${result.artifact.path}`);

  const file = result.artifact.path;
  const query = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const mod = await import(`${pathToFileURL(file).href}?case=${query}`) as DshPluginModule;
  const handlers = new Map<string, DshHandler>();
  const ctx: DshPluginContext = {
    on(event, handler) { handlers.set(event, handler); },
    get(name) { return options.get?.(name); },
    effect() {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  };

  return { file, source: options.source, mod, handlers, ctx };
}

export interface DshFixtureBehavior {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  delayMs?: number;
  /** Written inside the fixture dir after the delay; absence proves a timeout killed the child. */
  completeFile?: string;
}

export interface DshFixtureControl {
  default?: DshFixtureBehavior;
  events?: Record<string, DshFixtureBehavior>;
}

export interface DshFixtureCall {
  argv: string[];
  cwd: string;
  pid: number;
  env: { ELECTRON_RUN_AS_NODE?: string; TEAMAI_TEST_MARKER?: string };
  stdinText: string;
  stdin: Record<string, unknown> | null;
}

export interface DshFixture {
  dir: string;
  entry: string;
  callsFile: string;
  controlFile: string;
  setControl(control: DshFixtureControl): void;
  calls(): DshFixtureCall[];
  completed(name: string): boolean;
  waitForCalls(count: number, timeoutMs?: number): Promise<DshFixtureCall[]>;
  waitForComplete(name: string, timeoutMs?: number): Promise<void>;
}

const FIXTURE_SOURCE = String.raw`import fs from "node:fs";
import path from "node:path";

const DIR = __DIR__;
const CALLS = path.join(DIR, "calls.jsonl");
const CONTROL = path.join(DIR, "control.json");
const raw = fs.readFileSync(0, "utf8");
let stdin = null;
try { stdin = JSON.parse(raw); } catch {}
const args = process.argv.slice(2);
const event = args[1] === undefined ? "" : args[1];
const team = args.includes("--team-hooks");
const key = team ? event + ":team" : event;
let control = {};
try { control = JSON.parse(fs.readFileSync(CONTROL, "utf8")); } catch {}
const behavior = (control.events && control.events[key]) || control.default || {};
const record = {
  argv: args,
  cwd: process.cwd(),
  pid: process.pid,
  env: { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE, TEAMAI_TEST_MARKER: process.env.TEAMAI_TEST_MARKER },
  stdinText: raw,
  stdin,
};
fs.appendFileSync(CALLS, JSON.stringify(record) + "\n");
if (typeof behavior.delayMs === "number" && behavior.delayMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, behavior.delayMs));
}
if (typeof behavior.completeFile === "string" && behavior.completeFile) {
  fs.writeFileSync(path.join(DIR, behavior.completeFile), String(process.pid));
}
if (typeof behavior.stderr === "string" && behavior.stderr) process.stderr.write(behavior.stderr);
if (typeof behavior.stdout === "string" && behavior.stdout) process.stdout.write(behavior.stdout);
process.exit(typeof behavior.exitCode === "number" ? behavior.exitCode : 0);
`;

export function createDshFixture(dir: string): DshFixture {
  fs.mkdirSync(dir, { recursive: true });
  const entry = path.join(dir, 'entry.mjs');
  const callsFile = path.join(dir, 'calls.jsonl');
  const controlFile = path.join(dir, 'control.json');
  fs.writeFileSync(entry, FIXTURE_SOURCE.replace('__DIR__', () => JSON.stringify(dir)), 'utf8');
  fs.writeFileSync(controlFile, '{}', 'utf8');

  const calls = (): DshFixtureCall[] => {
    if (!fs.existsSync(callsFile)) return [];
    return fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as DshFixtureCall);
  };

  return {
    dir,
    entry,
    callsFile,
    controlFile,
    setControl(control) { fs.writeFileSync(controlFile, JSON.stringify(control), 'utf8'); },
    calls,
    completed(name) { return fs.existsSync(path.join(dir, name)); },
    async waitForCalls(count, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const current = calls();
        if (current.length >= count) return current;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} fixture call(s); saw ${current.length}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    async waitForComplete(name, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      while (!fs.existsSync(path.join(dir, name))) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${name}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  };
}

/** Write a bridged team-hooks file; events map to Claude-shaped hook entries. */
export function writeTeamHooks(file: string, events: Record<string, unknown[]>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ hooks: events }), 'utf8');
}
