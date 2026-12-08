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
 *    turn was visibly running, and it is the newest botmux write of that text;
 * 2. no web-terminal input reached the session since that write;
 * 3. the conversation rollout, read only from the byte offset it had at that
 *    write, records the text as a committed `user` message followed by the end
 *    of a turn, and no turn is running now;
 * 4. the composer shows exactly that text (whitespace-insensitive), or, when
 *    Codex scrolled a tall composer (`↑` marker), exactly its tail;
 * 5. the cursor sits at the end of the composer text, so Ctrl-U removes all of
 *    it (a cursor moved back means someone is editing: hold);
 * 6. a second capture taken right before the keys is identical to the first.
 *
 * Each remembered write can trigger at most one clear.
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

type InputState = { viewport: string; cursor: { x: number; y: number } };
type LocateRollout = (pid: number, sessionId: string | undefined, codexHome: string | undefined) => string | undefined;

const MAX_REMEMBERED_PER_PROCESS = 4;
const MAX_REMEMBERED_PROCESSES = 8;
/** Bounded rollout read after the anchor, on the (rare) refusal path. */
const ROLLOUT_WINDOW_BYTES = 8 * 1024 * 1024;
/** Ctrl-U (kill to line start) never interrupts, quits or submits; on an
 *  empty composer it is a no-op, so the bounded press count may overshoot. */
const KILL_LINE_START = '\x15';
const MAX_KILL_PRESSES = 512;
/** How long the async helper waits for Codex to apply the clear. */
const CLEAR_SETTLE_MS = 2_000;

const remembered = new Map<number, SubmittedCodexInput[]>();
const proofReadAt = new WeakMap<SubmittedCodexInput, number>();
const PROOF_REREAD_MS = 1_000;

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

/**
 * Called right before botmux pastes `text` into the Codex process behind
 * `terminal`. Any earlier record of the same text is dropped first, so only the
 * newest write of a text can ever be matched. The write is remembered only when
 * it is a steer into a visibly running turn and its rollout anchor is known.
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
  const others = (remembered.get(pid) ?? []).filter(item => item.key !== key);
  remembered.delete(pid);
  remembered.set(pid, others);
  const generation = context?.webInputGeneration?.();
  if (generation === undefined || !codexActiveTurnVisible(capture(terminal))) return;
  const path = locate(pid, opts.sessionId, opts.codexHome);
  const offset = path ? fileSize(path) : undefined;
  if (!path || offset === undefined) return;
  const entry: SubmittedCodexInput = {
    key, lineCount: text.split('\n').length, webInputGeneration: generation, rollout: { path, offset },
  };
  remembered.set(pid, [...others, entry].slice(-MAX_REMEMBERED_PER_PROCESS));
  while (remembered.size > MAX_REMEMBERED_PROCESSES) {
    remembered.delete(remembered.keys().next().value!);
  }
}

interface ComposerBody {
  key: string;
  /** Codex scrolled the composer: its first lines are above the visible rows. */
  scrolled: boolean;
  /** Screen row and cell column where the composer text ends. */
  endRow: number;
  endColumn: number;
}

/** Codex marks a composer scrolled past its first lines with `↑` on its first
 *  visible row. Then only the tail is visible and must be exactly ours; a view
 *  scrolled away from the end shows a middle part, which never matches. */
const SCROLL_UP_MARKER = /\s↑\s*$/;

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
  return { key, scrolled, endRow: composer + cleaned.length - 1, endColumn: terminalCellWidth(cleaned.at(-1)!) };
}

function bodyMatches(entry: SubmittedCodexInput, body: ComposerBody): boolean {
  return body.scrolled
    ? entry.key.length > body.key.length && entry.key.endsWith(body.key)
    : entry.key === body.key;
}

/** A committed `user` record with this key after `offset`, then a turn end. */
export function codexRolloutCommittedAfter(path: string, offset: number, key: string, maxBytes = ROLLOUT_WINDOW_BYTES): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.max(0, Math.min(size - offset, maxBytes)));
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, offset + read);
      if (n <= 0) break;
      read += n;
    }
    let committed = false;
    for (const line of buffer.subarray(0, read).toString('utf8').split('\n')) {
      if (!line.includes('"input_text"') && !line.includes('"task_complete"') && !line.includes('"turn_aborted"')) continue;
      let obj: any;
      try { obj = JSON.parse(line); } catch { continue; }
      const payload = obj?.payload;
      if (committed) {
        if (obj?.type === 'event_msg' && (payload?.type === 'task_complete' || payload?.type === 'turn_aborted')) return true;
        continue;
      }
      if (obj?.type !== 'response_item' || payload?.type !== 'message' || payload.role !== 'user') continue;
      const blocks: unknown[] = Array.isArray(payload.content) ? payload.content : [];
      const text = blocks
        .filter((block: any) => block?.type === 'input_text' && typeof block.text === 'string')
        .map((block: any) => block.text as string)
        .join('');
      if (text && composerTextKey(text) === key) committed = true;
    }
    return false;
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
  const entries = remembered.get(pid) ?? [];
  const body = codexComposerBody(state.viewport);
  if (!body || state.cursor.y !== body.endRow || state.cursor.x < body.endColumn) return false;
  if (codexActiveTurnVisible(state)) return false;
  const entry = entries.find(item => bodyMatches(item, body));
  if (!entry || entry.webInputGeneration !== generation) return false;
  // A composer that keeps matching is re-checked every frame; read the
  // rollout at most once per second for the same remembered write.
  const lastRead = proofReadAt.get(entry);
  if (lastRead !== undefined && Date.now() - lastRead < scaleMs(PROOF_REREAD_MS)) return false;
  proofReadAt.set(entry, Date.now());
  if (!codexRolloutCommittedAfter(entry.rollout.path, entry.rollout.offset, entry.key)) return false;
  // The rollout read took time: the screen must be unchanged right before the
  // keys (sent in the same tick), so nothing typed meanwhile goes with them.
  if (!sameCapture(state, capture(terminal))) return false;
  remembered.set(pid, entries.filter(item => item !== entry));
  try {
    terminal.write(KILL_LINE_START.repeat(Math.min(MAX_KILL_PRESSES, entry.lineCount * 2 + 2)));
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
