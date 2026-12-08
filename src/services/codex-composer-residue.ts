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
 * Send clear keys only when every one of these holds; otherwise keep holding:
 * 1. botmux pasted this text into this Codex process (keyed by CLI pid) while a
 *    turn was visibly running;
 * 2. no web-terminal input reached the session since its newest such write;
 * 3. the conversation rollout, read from the byte offset it had at the oldest
 *    remembered write of that text, holds at least as many committed `user`
 *    records of the text as botmux wrote, the last one followed by the end of
 *    a turn; and no turn is running now. A copy whose Enter never landed is
 *    therefore never covered by another copy's commit;
 * 4. the composer shows exactly that text (whitespace-insensitive), or, when
 *    Codex scrolled a tall composer (`↑` marker), exactly its tail — and that
 *    tail belongs to no other recent botmux write;
 * 5. the cursor sits at the end of the composer text, so Ctrl-U removes all of
 *    it (a cursor moved back means someone is editing: hold);
 * 6. a second capture taken right before the keys is identical to the first.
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
  readonly webInputGeneration: number;
  readonly rollout: { readonly path: string; readonly offset: number };
}

interface ProcessMemory {
  /** Steers written into a running turn, oldest first. */
  steers: SubmittedCodexInput[];
  /** Keys of every recent botmux write, steer or not, to judge a scrolled tail. */
  recentKeys: string[];
}

type InputState = { viewport: string; cursor: { x: number; y: number } };
type LocateRollout = (pid: number, sessionId: string | undefined, codexHome: string | undefined) => string | undefined;

const MAX_STEERS_PER_PROCESS = 6;
const MAX_RECENT_KEYS_PER_PROCESS = 8;
const MAX_REMEMBERED_PROCESSES = 8;
/** Bounded rollout reads on the (rare) refusal path: the window after the
 *  anchor for the user records, and the file tail for the turn end. */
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
  const memory = remembered.get(pid) ?? { steers: [], recentKeys: [] };
  remembered.delete(pid);
  remembered.set(pid, memory);
  while (remembered.size > MAX_REMEMBERED_PROCESSES) {
    remembered.delete(remembered.keys().next().value!);
  }
  return memory;
}

/**
 * Called right before botmux pastes `text` into the Codex process behind
 * `terminal`. Every write is noted for scrolled-tail ambiguity; it becomes a
 * clearable steer only when a turn is visibly running and its rollout anchor
 * is known.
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
  memory.recentKeys = [...memory.recentKeys.filter(item => item !== key), key].slice(-MAX_RECENT_KEYS_PER_PROCESS);
  const generation = context?.webInputGeneration?.();
  if (generation === undefined || !codexActiveTurnVisible(capture(terminal))) return;
  const path = locate(pid, opts.sessionId, opts.codexHome);
  const offset = path ? fileSize(path) : undefined;
  if (!path || offset === undefined) return;
  const entry: SubmittedCodexInput = {
    key, lineCount: text.split('\n').length, webInputGeneration: generation, rollout: { path, offset },
  };
  memory.steers = [...memory.steers, entry].slice(-MAX_STEERS_PER_PROCESS);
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
  if (!body.scrolled) return memory.steers.some(item => item.key === body.key) ? body.key : undefined;
  const keys = new Set([...memory.recentKeys, ...memory.steers.map(item => item.key)]);
  const fits = [...keys].filter(key => key.length > body.key.length && key.endsWith(body.key));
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

/**
 * At least `count` committed `user` records with this key after `offset`
 * (searched within `maxBytes`), and a turn end after the last of them. The
 * turn end is also looked for in the file's tail, so a long turn whose output
 * outgrows the window still proves its end.
 */
export function codexRolloutCommittedAfter(
  path: string, offset: number, key: string, count = 1, maxBytes = ROLLOUT_WINDOW_BYTES,
): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const windowEnd = Math.min(size, offset + maxBytes);
    let position = offset;
    let found = 0;
    let lastMatchEnd: number | undefined;
    for (const line of readRange(fd, offset, windowEnd - offset).split('\n')) {
      const lineEnd = position + Buffer.byteLength(line) + 1;
      position = lineEnd;
      const obj = parseRecord(line);
      if (!obj) continue;
      if (lastMatchEnd !== undefined && found >= count) {
        if (isTurnEnd(obj)) return true;
        continue;
      }
      const text = userRecordText(obj);
      if (text && composerTextKey(text) === key) {
        found++;
        lastMatchEnd = lineEnd;
      }
    }
    if (found < count || lastMatchEnd === undefined || windowEnd >= size) return false;
    const tailStart = Math.max(lastMatchEnd, size - maxBytes);
    // A cut-off first line is a fragment of an escaped JSON string: never a record.
    return readRange(fd, tailStart, size - tailStart).split('\n').some(line => isTurnEnd(parseRecord(line)));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
  }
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
  if (!memory) return false;
  const body = codexComposerBody(state.viewport);
  if (!body || !cursorAtTextEnd(state.cursor, body)) return false;
  if (codexActiveTurnVisible(state)) return false;
  const key = residueKey(memory, body);
  const writes = memory.steers.filter(item => item.key === key);
  const newest = writes.at(-1);
  if (!newest || newest.webInputGeneration !== generation) return false;
  const oldest = writes[0]!;
  if (writes.some(item => item.rollout.path !== oldest.rollout.path)) return false;
  // A composer that keeps matching is re-checked every frame; read the
  // rollout at most once per second for the same remembered write.
  const lastRead = proofReadAt.get(newest);
  if (lastRead !== undefined && Date.now() - lastRead < scaleMs(PROOF_REREAD_MS)) return false;
  proofReadAt.set(newest, Date.now());
  if (!codexRolloutCommittedAfter(oldest.rollout.path, oldest.rollout.offset, newest.key, writes.length)) return false;
  // The rollout read took time: the screen must be unchanged right before the
  // keys (sent in the same tick), so nothing typed meanwhile goes with them.
  if (!sameCapture(state, capture(terminal))) return false;
  memory.steers = memory.steers.filter(item => item.key !== key);
  const lines = Math.max(...writes.map(item => item.lineCount));
  try {
    terminal.write(KILL_LINE_START.repeat(Math.min(MAX_KILL_PRESSES, lines * 2 + 2)));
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
