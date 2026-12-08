import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type { PtyHandle } from '../adapters/cli/types.js';
import { terminalCellWidth } from '../cli/terminal-width.js';
import { composerTextKey } from '../utils/composer-text-key.js';
import { stripAnsiScreenText } from '../utils/idle-detector.js';
import { delay, scaleMs } from '../utils/timing.js';
import {
  CODEX_ACTIVE_BUSY_PATTERN,
  codexComposerFooterRows,
  codexNativeComposerState,
  codexNativeFooterRows,
} from './codex-terminal-session.js';
import { findCodexRolloutByPid, findCodexRolloutBySessionId } from './codex-transcript.js';

/**
 * Codex can leave a copy of a steer it already committed in its composer.
 *
 * A Lark message botmux types while a turn runs becomes a Codex pending steer.
 * When that steer is committed but the TUI's pending-steer bookkeeping does not
 * reconcile it, the turn end restores the text into the composer. The model
 * already has it, yet the composer is no longer empty, so every later input is
 * held behind a "draft" nobody typed.
 *
 * Every botmux write into a Codex process is remembered with the rollout size
 * at that moment. Committed `user` records of a text are matched to its writes
 * in order (a record only counts for a write made before it). A write whose
 * record and a later turn end were both seen is settled and forgotten.
 *
 * Send clear keys only when every one of these holds; otherwise keep holding:
 * 1. the newest botmux write of the text was a steer: pasted while a turn was
 *    visibly running, with no web-terminal input since;
 * 2. every remembered write of the text has its own committed `user` record,
 *    the last one is followed by a turn end, and no turn is running now — so
 *    a copy whose Enter never landed is never covered by another copy's commit;
 * 3. the composer shows exactly that text (whitespace-insensitive), or, when
 *    Codex scrolled a tall composer (`↑` marker), exactly its tail — and no
 *    other text botmux wrote into this process ends in that tail;
 * 4. the cursor sits at the end of the composer text, so Ctrl-U removes all of
 *    it (a cursor moved back means someone is editing: hold);
 * 5. a second capture taken right before the keys is identical to the first.
 *
 * Each remembered text can trigger at most one clear.
 */
export interface CodexResidueContext {
  /** Monotonic count of direct web-terminal input forwards for this session. */
  webInputGeneration?: () => number;
}

interface SubmittedCodexInput {
  readonly key: string;
  readonly lineCount: number;
  /** Written into a visibly running turn with web-terminal evidence. */
  readonly steer: boolean;
  readonly webInputGeneration: number | undefined;
  /** Rollout and its size at the write; none before Codex created it. */
  readonly rollout: { readonly path: string; readonly offset: number } | undefined;
}

interface ProcessMemory {
  /** Unsettled writes, oldest first. */
  writes: SubmittedCodexInput[];
  /** Texts whose bookkeeping overflowed: never cleared for this process. */
  poisoned: Set<string>;
  /** The poisoned set itself overflowed: never clear in this process. */
  disabled: boolean;
  /** The rollout last located for this process. */
  rolloutPath?: string;
  /** Every text botmux wrote into this process, to judge a scrolled tail. */
  allKeys: string[];
  allKeysChars: number;
  /** allKeys lost an entry: a scrolled tail can no longer be judged unique. */
  tailsUncertain: boolean;
}

type InputState = { viewport: string; cursor: { x: number; y: number } };
type LocateRollout = (pid: number, sessionId: string | undefined, codexHome: string | undefined) => string | undefined;

const MAX_WRITES_PER_TEXT = 8;
const MAX_WRITES_PER_PROCESS = 32;
const MAX_POISONED_PER_PROCESS = 64;
const MAX_KEY_CHARS_PER_PROCESS = 512 * 1024;
const MAX_REMEMBERED_PROCESSES = 8;
/** Bounded rollout reads on the (rare) refusal path: the window after the
 *  oldest anchor for the user records, and the file tail for the turn end. */
const ROLLOUT_WINDOW_BYTES = 8 * 1024 * 1024;
/** Ctrl-U (kill to line start) never interrupts, quits or submits; on an
 *  empty composer it is a no-op, so the bounded press count may overshoot. */
const KILL_LINE_START = '\x15';
const MAX_KILL_PRESSES = 512;
/** How long the async helper waits for Codex to apply the clear. */
const CLEAR_SETTLE_MS = 2_000;
const PROOF_REREAD_MS = 1_000;

const remembered = new Map<number, ProcessMemory>();
const proofReadAt = new WeakMap<SubmittedCodexInput, number>();

export function resetCodexComposerResidueMemory(): void {
  remembered.clear();
}

function capture(terminal: PtyHandle): InputState | null {
  try { return terminal.captureInputState?.() ?? null; } catch { return null; }
}

/** Codex's live status row ("Working … esc to interrupt") near the composer. */
export function codexActiveTurnVisible(state: InputState | null): boolean {
  if (!state) return false;
  const rows = stripAnsiScreenText(state.viewport).split(/\r?\n/);
  return CODEX_ACTIVE_BUSY_PATTERN.test(rows.slice(-16).join('\n'));
}

const defaultLocateRollout: LocateRollout = (pid, sessionId, codexHome) => {
  const owned = findCodexRolloutByPid(pid)?.path;
  if (owned) return owned;
  return sessionId ? findCodexRolloutBySessionId(sessionId, codexHome ? { codexHome } : undefined) : undefined;
};

function fileSize(path: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    return fstatSync(fd).size;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
  }
}

function memoryFor(pid: number): ProcessMemory {
  const memory = remembered.get(pid)
    ?? { writes: [], poisoned: new Set<string>(), disabled: false, allKeys: [], allKeysChars: 0, tailsUncertain: false };
  remembered.delete(pid);
  remembered.set(pid, memory);
  while (remembered.size > MAX_REMEMBERED_PROCESSES) {
    remembered.delete(remembered.keys().next().value!);
  }
  return memory;
}

function noteKey(memory: ProcessMemory, key: string): void {
  if (memory.allKeys.includes(key)) return;
  memory.allKeys.push(key);
  memory.allKeysChars += key.length;
  while (memory.allKeysChars > MAX_KEY_CHARS_PER_PROCESS && memory.allKeys.length > 1) {
    memory.allKeysChars -= memory.allKeys.shift()!.length;
    memory.tailsUncertain = true;
  }
}

/** Forget every write of `key` and never clear it again in this process:
 *  dropping only some of its writes would let a commit cover the wrong copy.
 *  Too many such texts disable clearing for the process altogether. */
function poison(memory: ProcessMemory, key: string): void {
  memory.writes = memory.writes.filter(item => item.key !== key);
  if (memory.poisoned.size >= MAX_POISONED_PER_PROCESS) memory.disabled = true;
  else memory.poisoned.add(key);
}

/**
 * Called right before botmux pastes `text` into the Codex process behind
 * `terminal`. Every write is remembered so committed records can be matched to
 * the copy that produced them; only a steer into a visibly running turn, with
 * web-terminal evidence, can later be cleared.
 */
export function rememberCodexSubmittedInput(
  terminal: PtyHandle,
  text: string,
  context: CodexResidueContext | undefined,
  opts: { sessionId?: string; codexHome?: string } = {},
  locate: LocateRollout = defaultLocateRollout,
): void {
  const pid = terminal.cliPid;
  const key = composerTextKey(text);
  if (typeof pid !== 'number' || !key) return;
  const memory = memoryFor(pid);
  noteKey(memory, key);
  if (memory.poisoned.has(key)) return;
  const generation = context?.webInputGeneration?.();
  const steer = generation !== undefined && codexActiveTurnVisible(capture(terminal));
  // Idle writes only anchor the counting, so they reuse the last located
  // rollout; a steer always locates it afresh. Different rollouts among the
  // writes of one text make it unclearable (see anchored).
  const path = (!steer && memory.rolloutPath) || locate(pid, opts.sessionId, opts.codexHome);
  if (path) memory.rolloutPath = path;
  const offset = path ? fileSize(path) : undefined;
  const rollout = path && offset !== undefined ? { path, offset } : undefined;
  settle(memory, key);
  memory.writes.push({ key, lineCount: text.split('\n').length, steer, webInputGeneration: generation, rollout });
  if (memory.writes.filter(item => item.key === key).length > MAX_WRITES_PER_TEXT) poison(memory, key);
  while (memory.writes.length > MAX_WRITES_PER_PROCESS) {
    const oldest = memory.writes[0]!.key;
    settle(memory, oldest);
    if (memory.writes.length > MAX_WRITES_PER_PROCESS && memory.writes[0]!.key === oldest) poison(memory, oldest);
  }
}

interface ComposerBody {
  key: string;
  /** Codex scrolled the composer: its first lines are above the visible rows. */
  scrolled: boolean;
  /** Screen row and cell column where the composer text ends. */
  endRow: number;
  endColumn: number;
  /** Column where composer text starts on a continuation row. */
  textColumn: number;
  /** The row below the text is blank (a line that exactly fills the width
   *  leaves the cursor at its start). */
  blankRowBelow: boolean;
}

/** Codex marks a composer scrolled past its first lines with `↑` on its first
 *  visible row. Then only the tail is visible and must be exactly ours; a view
 *  scrolled away from the end shows a middle part, which never matches. */
const SCROLL_UP_MARKER = /\s↑\s*$/;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Cells Codex advances for `text`: one or two per grapheme cluster, so an
 *  emoji ZWJ sequence or a VS16 presentation counts as one wide glyph. */
export function codexTextCellWidth(text: string): number {
  let width = 0;
  for (const { segment } of graphemes.segment(text)) width += Math.min(2, terminalCellWidth(segment));
  return width;
}

/** The live composer text between its `›` row and the native footer (dialogs
 *  and pickers have no native footer below their rows, so they never match). */
export function codexComposerBody(viewport: string): ComposerBody | undefined {
  const rows = stripAnsiScreenText(viewport).split(/\r?\n/);
  let composer = rows.length - 1;
  while (composer >= 0 && !/^\s*[›»](?:\s|$)/.test(rows[composer]!)) composer--;
  if (composer < 0) return undefined;
  let end = composer + 1;
  while (end < rows.length && codexNativeFooterRows(codexComposerFooterRows(rows.slice(end))) === undefined) end++;
  const body = rows.slice(composer, end);
  while (!body.at(-1)!.trim()) body.pop();
  const scrolled = SCROLL_UP_MARKER.test(body[0]!);
  const cleaned = body.map((row, i) => (i === 0 ? row.replace(SCROLL_UP_MARKER, '') : row).trimEnd());
  const key = composerTextKey(cleaned.join('\n').replace(/^\s*[›»]/, ''));
  const endRow = composer + cleaned.length - 1;
  return {
    key,
    scrolled,
    endRow,
    endColumn: codexTextCellWidth(cleaned.at(-1)!),
    textColumn: /^\s*/.exec(rows[composer]!)![0].length + 2,
    blankRowBelow: endRow + 1 < rows.length && !rows[endRow + 1]!.trim(),
  };
}

function cursorAtTextEnd(cursor: InputState['cursor'], body: ComposerBody): boolean {
  if (cursor.y === body.endRow) return cursor.x >= body.endColumn;
  return cursor.y === body.endRow + 1 && body.blankRowBelow && cursor.x === body.textColumn;
}

/** The key of the remembered text the composer shows, if exactly one fits. */
function residueKey(memory: ProcessMemory, body: ComposerBody): string | undefined {
  if (!body.scrolled) return body.key;
  // The hidden part is not on screen, so the visible tail must be unique among
  // every text botmux wrote here; once that record overflowed, hold.
  if (memory.tailsUncertain) return undefined;
  const fits = memory.allKeys.filter(key => key.length > body.key.length && key.endsWith(body.key));
  return fits.length === 1 ? fits[0] : undefined;
}

function readRange(fd: number, start: number, length: number): string {
  const buffer = Buffer.alloc(Math.max(0, length));
  let read = 0;
  while (read < buffer.length) {
    const n = readSync(fd, buffer, read, buffer.length - read, start + read);
    if (n <= 0) break;
    read += n;
  }
  return buffer.subarray(0, read).toString('utf8');
}

function parseRecord(line: string): any {
  if (!line.includes('"input_text"') && !line.includes('"task_complete"') && !line.includes('"turn_aborted"')) return undefined;
  try { return JSON.parse(line); } catch { return undefined; }
}

function isTurnEnd(obj: any): boolean {
  return obj?.type === 'event_msg' && (obj.payload?.type === 'task_complete' || obj.payload?.type === 'turn_aborted');
}

function userRecordText(obj: any): string | undefined {
  const payload = obj?.payload;
  if (obj?.type !== 'response_item' || payload?.type !== 'message' || payload.role !== 'user') return undefined;
  const blocks: unknown[] = Array.isArray(payload.content) ? payload.content : [];
  return blocks
    .filter((block: any) => block?.type === 'input_text' && typeof block.text === 'string')
    .map((block: any) => block.text as string)
    .join('');
}

export interface CommitMatch {
  /** Per write (same order): end offset of its committed record, if any. */
  commits: Array<number | undefined>;
  /** Whether a turn end follows the record that ended at this offset. */
  turnEndedAfter(position: number): boolean;
}

/**
 * Match committed `user` records of `key` to writes made at the given rollout
 * offsets, in order: a record counts for the earliest unmatched write made
 * before it. Records are searched within `maxBytes` after the oldest offset;
 * a turn end is also looked for in the file's tail, so a long turn whose
 * output outgrows the window still proves its end.
 */
export function matchCodexRolloutCommits(
  path: string, offsets: readonly number[], key: string, maxBytes = ROLLOUT_WINDOW_BYTES,
): CommitMatch | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const start = Math.min(...offsets);
    const windowEnd = Math.min(size, start + maxBytes);
    const commits: Array<number | undefined> = offsets.map(() => undefined);
    const turnEnds: number[] = [];
    let position = start;
    for (const line of readRange(fd, start, windowEnd - start).split('\n')) {
      const lineStart = position;
      position += Buffer.byteLength(line) + 1;
      const obj = parseRecord(line);
      if (!obj) continue;
      if (isTurnEnd(obj)) { turnEnds.push(lineStart); continue; }
      const text = userRecordText(obj);
      if (!text || composerTextKey(text) !== key) continue;
      const write = offsets.findIndex((offset, i) => commits[i] === undefined && offset <= lineStart);
      if (write >= 0) commits[write] = position;
    }
    if (windowEnd < size) {
      // The window stopped short: also look for turn ends in the file's tail.
      // A cut-off first line is a fragment of an escaped JSON string: never a record.
      const tailStart = Math.max(windowEnd, size - maxBytes);
      let at = tailStart;
      for (const line of readRange(fd, tailStart, size - tailStart).split('\n')) {
        if (isTurnEnd(parseRecord(line))) turnEnds.push(at);
        at += Buffer.byteLength(line) + 1;
      }
    }
    return { commits, turnEndedAfter: from => turnEnds.some(end => end >= from) };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
  }
}

/** Writes of one text sharing one rollout, with their anchors (a write made
 *  before Codex created the rollout anchors at its start). */
function anchored(writes: SubmittedCodexInput[]): { path: string; offsets: number[] } | undefined {
  const path = writes.find(item => item.rollout)?.rollout?.path;
  if (!path || writes.some(item => item.rollout && item.rollout.path !== path)) return undefined;
  return { path, offsets: writes.map(item => item.rollout?.offset ?? 0) };
}

/** Forget writes of `key` whose record and a later turn end were both seen. */
function settle(memory: ProcessMemory, key: string): void {
  const writes = memory.writes.filter(item => item.key === key);
  const anchor = writes.length > 0 ? anchored(writes) : undefined;
  const match = anchor ? matchCodexRolloutCommits(anchor.path, anchor.offsets, key) : undefined;
  if (!match) return;
  const settled = new Set(writes.filter((_, i) => {
    const commit = match.commits[i];
    return commit !== undefined && match.turnEndedAfter(commit);
  }));
  memory.writes = memory.writes.filter(item => !settled.has(item));
}

function sameCapture(a: InputState, b: InputState | null): boolean {
  return !!b && a.viewport === b.viewport && a.cursor.x === b.cursor.x && a.cursor.y === b.cursor.y;
}

/**
 * Clear the composer when it holds only an already-committed botmux steer.
 * Returns true after sending the clear keys; the caller must still observe an
 * empty composer before writing. Anything else returns false and sends nothing.
 */
export function clearCommittedCodexComposerResidue(
  terminal: PtyHandle,
  state: InputState,
  context: CodexResidueContext | undefined,
): boolean {
  const pid = terminal.cliPid;
  const generation = context?.webInputGeneration?.();
  if (typeof pid !== 'number' || generation === undefined) return false;
  const memory = remembered.get(pid);
  if (!memory || memory.disabled) return false;
  const body = codexComposerBody(state.viewport);
  if (!body || !cursorAtTextEnd(state.cursor, body)) return false;
  if (codexActiveTurnVisible(state)) return false;
  const key = residueKey(memory, body);
  if (key === undefined) return false;
  const writes = memory.writes.filter(item => item.key === key);
  const newest = writes.at(-1);
  if (!newest?.steer || newest.webInputGeneration !== generation) return false;
  const anchor = anchored(writes);
  if (!anchor) return false;
  // A composer that keeps matching is re-checked every frame; read the
  // rollout at most once per second for the same remembered write.
  const lastRead = proofReadAt.get(newest);
  if (lastRead !== undefined && Date.now() - lastRead < scaleMs(PROOF_REREAD_MS)) return false;
  proofReadAt.set(newest, Date.now());
  const match = matchCodexRolloutCommits(anchor.path, anchor.offsets, key);
  if (!match || match.commits.some(commit => commit === undefined)) return false;
  const lastCommit = Math.max(...match.commits.filter((commit): commit is number => commit !== undefined));
  if (!match.turnEndedAfter(lastCommit)) return false;
  // The rollout read took time: the screen must be unchanged right before the
  // keys (sent in the same tick), so nothing typed meanwhile goes with them.
  if (!sameCapture(state, capture(terminal))) return false;
  memory.writes = memory.writes.filter(item => item.key !== key);
  try {
    terminal.write(KILL_LINE_START.repeat(Math.min(MAX_KILL_PRESSES, newest.lineCount * 2 + 2)));
  } catch { /* The composer re-check decides; a failed clear keeps the hold. */ }
  return true;
}

/**
 * For worker paths that hold input before any adapter write (raw command,
 * native rename, the 5s recheck): clear a provable own residue and wait,
 * bounded, for the composer to become empty. True only when it is empty.
 */
export async function clearOwnCodexComposerResidue(
  terminal: PtyHandle,
  context: CodexResidueContext | undefined,
): Promise<boolean> {
  const state = capture(terminal);
  if (!state || !clearCommittedCodexComposerResidue(terminal, state, context)) return false;
  const deadline = Date.now() + scaleMs(CLEAR_SETTLE_MS);
  for (;;) {
    await delay(50);
    if (codexNativeComposerState(capture(terminal) ?? undefined, { allowCodex0146Hints: true }) === 'empty') return true;
    if (Date.now() >= deadline) return false;
  }
}
