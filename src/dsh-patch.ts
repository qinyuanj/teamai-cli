import path from 'node:path';
import YAML from 'yaml';
import { DSH_LEGACY_BRIDGE_ID, DSH_LEGACY_BRIDGE_PACKAGE, DSH_PLUGIN_ID } from './dsh-plugin.js';
import { pathExists, readFileSafe, remove, writeIfChanged } from './utils/fs.js';

export type MountResult = 'changed' | 'unchanged' | 'invalid';

export interface DshPatchDesired {
  pluginPath: string;
  config: { entry: string; builtins: string[]; timeouts: Record<string, number> };
}

interface TextEdit {
  start: number;
  end: number;
  text?: string;
}

function applyTextEdits(content: string, edits: readonly TextEdit[]): string {
  let result = content;

  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + (edit.text ?? '') + result.slice(edit.end);
  }

  return result;
}

function lineStartOf(content: string, position: number): number {
  const newline = content.lastIndexOf('\n', position - 1);

  return newline === -1 ? 0 : newline + 1;
}

function lineEndAt(content: string, position: number): number {
  if (position >= content.length) return content.length;

  if (position > 0 && content[position - 1] === '\n') return position;
  const newline = content.indexOf('\n', position);

  return newline === -1 ? content.length : newline + 1;
}

function isTeamaiInsert(entry: unknown): entry is YAML.YAMLMap {
  return YAML.isMap(entry) && (
    entry.get('id') === DSH_PLUGIN_ID
    || entry.get('id') === DSH_LEGACY_BRIDGE_ID
    || entry.get('name') === DSH_LEGACY_BRIDGE_PACKAGE
  );
}

interface TeamaiRow {
  row: YAML.YAMLMap;
  pairIndex: number;
  insertPair: YAML.Pair;
  sequence: YAML.YAMLSeq;
  teamItems: YAML.Node[];
}

function findTeamaiRow(doc: YAML.Document): TeamaiRow | undefined {
  if (!YAML.isSeq(doc.contents)) return undefined;

  for (const row of doc.contents.items) {
    if (!YAML.isMap(row)) continue;

    for (const [pairIndex, pair] of row.items.entries()) {
      if (!YAML.isScalar(pair.key) || pair.key.value !== 'insert' || !YAML.isSeq(pair.value)) continue;
      const teamItems = pair.value.items.filter((item) => isTeamaiInsert(item));

      if (teamItems.length > 0) return { row, pairIndex, insertPair: pair, sequence: pair.value, teamItems };
    }
  }

  return undefined;
}

function allPatchEntries(doc: YAML.Document): YAML.YAMLMap[] {
  if (!YAML.isSeq(doc.contents)) return [];
  const entries: YAML.YAMLMap[] = [];

  for (const row of doc.contents.items) {
    if (!YAML.isMap(row)) continue;

    for (const pair of row.items) {
      if (!YAML.isScalar(pair.key) || pair.key.value !== 'insert' || !YAML.isSeq(pair.value)) continue;

      for (const item of pair.value.items) if (YAML.isMap(item)) entries.push(item);
    }
  }

  return entries;
}

function sameDesiredRow(entries: readonly YAML.YAMLMap[], desired: DshPatchDesired): boolean {
  if (entries.length !== 1) return false;
  const entry = entries[0]!;

  if (entry.get('id') !== DSH_PLUGIN_ID || entry.get('name') !== desired.pluginPath) return false;
  const config = entry.get('config');

  if (!YAML.isMap(config)) return false;

  return JSON.stringify(config.toJSON()) === JSON.stringify(desired.config);
}

function commentOrBlankLines(content: string, start: number, end: number): TextEdit[] {
  const edits: TextEdit[] = [];
  let position = start;

  while (position < end) {
    const newline = content.indexOf('\n', position);
    const lineEnd = newline === -1 ? content.length : newline + 1;
    const line = content.slice(position, lineEnd);
    const trimmed = line.trim();

    if (trimmed !== '' && !trimmed.startsWith('#')) edits.push({ start: position, end: Math.min(lineEnd, end) });

    if (newline === -1) break;
    position = lineEnd;
  }

  return edits;
}

function blockItemDelete(content: string, node: YAML.Node): TextEdit | undefined {
  const range = node.range;

  if (!range) return undefined;
  const start = lineStartOf(content, range[0]);

  if (range[1] >= content.length || content[range[1] - 1] === '\n') return { start, end: range[1] };
  const newline = content.indexOf('\n', range[1]);
  const lineEnd = newline === -1 ? content.length : newline;
  const tail = content.slice(range[1], lineEnd);

  if (tail.includes('#')) return { start, end: range[1] };

  return { start, end: newline === -1 ? content.length : newline + 1 };
}

function flowItemDelete(content: string, node: YAML.Node): TextEdit | undefined {
  const range = node.range;

  if (!range) return undefined;
  const start = range[0];
  const end = range[1];
  let after = end;

  while (after < content.length && /[ \t\r\n]/.test(content[after]!)) after++;

  if (content[after] === ',') {
    let afterComma = after + 1;

    while (afterComma < content.length && /[ \t\r\n]/.test(content[afterComma]!)) afterComma++;

    return { start, end: afterComma };
  }

  let before = start - 1;

  while (before >= 0 && /[ \t\r\n]/.test(content[before]!)) before--;

  if (content[before] === ',') return { start: before, end };

  return { start, end };
}

function canonicalRow(desired: DshPatchDesired): string {
  const lines = [
    '- insert:',
    `    - id: ${DSH_PLUGIN_ID}`,
    `      name: ${JSON.stringify(desired.pluginPath)}`,
    '      config:',
    `        entry: ${JSON.stringify(desired.config.entry)}`,
    '        builtins:',
  ];

  for (const builtin of desired.config.builtins) lines.push(`          - ${builtin}`);
  lines.push('        timeouts:');

  for (const [event, seconds] of Object.entries(desired.config.timeouts)) lines.push(`          ${event}: ${seconds}`);
  lines.push('');

  return lines.join('\n');
}

function removeTeamaiRows(content: string): string {
  let current = content;

  for (;;) {
    const doc = YAML.parseDocument(current, { logLevel: 'silent' });

    if (doc.errors.length > 0) return current;
    const found = findTeamaiRow(doc);

    if (!found) return current;
    const { row, pairIndex, insertPair, sequence, teamItems } = found;
    const rootFlow = YAML.isSeq(doc.contents) && doc.contents.flow === true;
    const allInsertItemsAreTeamai = sequence.items.every((item) => isTeamaiInsert(item));
    let edits: TextEdit[] = [];

    if (allInsertItemsAreTeamai) {
      if (rootFlow) {
        const edit = flowItemDelete(current, row);

        if (!edit) return current;
        edits = [edit];
      } else if (row.items.length === 1) {
        const range = row.range;

        if (!range) return current;
        edits = commentOrBlankLines(current, lineStartOf(current, range[0]), lineEndAt(current, range[1]));
      } else if (pairIndex === 0) {
        const range = sequence.range;

        if (!range) return current;
        edits = [{ start: range[0], end: range[1], text: '[]' }];
      } else {
        const keyRange = YAML.isScalar(insertPair.key) ? insertPair.key.range : undefined;
        const valueRange = sequence.range;

        if (!keyRange || !valueRange) return current;
        edits = commentOrBlankLines(current, lineStartOf(current, keyRange[0]), lineEndAt(current, valueRange[1]));
      }
    } else {
      const item = teamItems[0]!;
      const edit = sequence.flow ? flowItemDelete(current, item) : blockItemDelete(current, item);

      if (!edit) return current;
      edits = [edit];
    }

    const next = applyTextEdits(current, edits);

    if (next === current) return current;
    current = next;
  }
}

function appendDesiredRow(content: string, desired: DshPatchDesired): string {
  const row = canonicalRow(desired);
  const doc = YAML.parseDocument(content, { logLevel: 'silent' });

  if (doc.contents === null) {
    const separator = content.length > 0 && !content.endsWith('\n') ? '\n' : '';

    return `${content}${separator}${row}`;
  }

  if (!YAML.isSeq(doc.contents)) return content;

  if (doc.contents.flow === true) {
    const range = doc.contents.range;

    if (!range) return content;
    const slice = content.slice(range[0], range[1]);
    const close = range[0] + slice.lastIndexOf(']');

    if (close < range[0]) return content;
    const inner = content.slice(range[0] + 1, close).trim();

    if (inner === '') {
      const after = content.slice(range[1], range[2]);
      const end = after.includes('\n') ? range[2] : range[1];

      return content.slice(0, range[0]) + row + content.slice(end);
    }

    const entry = JSON.stringify({ insert: [{ id: DSH_PLUGIN_ID, name: desired.pluginPath, config: desired.config }] });
    const before = content.slice(0, close).replace(/[ \t\r\n]+$/, '');
    const trailing = content.slice(before.length, close);

    return `${before}, ${entry}${trailing}${content.slice(close)}`;
  }

  const separator = content.length > 0 && !content.endsWith('\n') ? '\n' : '';

  return `${content}${separator}${row}`;
}

export async function mountDshHooks(file: string, desired: DshPatchDesired | null): Promise<MountResult> {
  const content = await readFileSafe(file);

  // Never create a missing DSH home just to mount hooks.
  if (desired !== null && content === null && !await pathExists(path.dirname(file))) return 'unchanged';
  const doc: YAML.Document = YAML.parseDocument(content ?? '', { logLevel: 'silent' });

  if (doc.errors.length > 0) return 'invalid';

  if (doc.contents !== null && !YAML.isSeq(doc.contents)) return 'invalid';

  const entries = allPatchEntries(doc);
  const teamaiEntries = entries.filter((entry) => isTeamaiInsert(entry));

  if (desired === null && teamaiEntries.length === 0) return 'unchanged';

  if (desired !== null && teamaiEntries.length === 1 && sameDesiredRow(teamaiEntries, desired)) return 'unchanged';

  let next = content ?? '';

  if (teamaiEntries.length > 0) next = removeTeamaiRows(next);

  if (desired !== null) {
    const afterRemoval = YAML.parseDocument(next, { logLevel: 'silent' });

    if (afterRemoval.errors.length > 0) return 'invalid';

    if (afterRemoval.contents !== null && !YAML.isSeq(afterRemoval.contents)) return 'invalid';
    next = appendDesiredRow(next, desired);
  } else {
    const afterRemoval = YAML.parseDocument(next, { logLevel: 'silent' });
    const noRows = afterRemoval.contents === null || (YAML.isSeq(afterRemoval.contents) && afterRemoval.contents.items.length === 0);

    if (noRows) {
      const hasComments = /#/.test(next);

      if (!hasComments) {
        if (content === null) return 'unchanged';
        await remove(file);

        return 'changed';
      }

      if (afterRemoval.contents === null) {
        const separator = next.length > 0 && !next.endsWith('\n') ? '\n' : '';
        next = `${next}${separator}[]\n`;
      }
    }
  }

  if (next === (content ?? '') && content !== null) return 'unchanged';

  return await writeIfChanged(file, next) ? 'changed' : 'unchanged';
}
