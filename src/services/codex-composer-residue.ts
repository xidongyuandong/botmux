import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type { PtyHandle } from '../adapters/cli/types.js';
import { composerTextKey } from '../utils/composer-text-key.js';
import { codexSessionRenameSurface } from './codex-terminal-session.js';
import { findCodexRolloutByPid, findCodexRolloutBySessionId } from './codex-transcript.js';

/**
 * Codex can leave a copy of an input it already committed in its composer.
 *
 * A Lark message botmux types while a turn runs becomes a Codex pending steer.
 * When that steer is committed but the TUI's pending-steer bookkeeping does not
 * reconcile it, the turn end (or an interrupt) restores the text into the
 * composer. The model has already received it, yet the composer is no longer
 * empty, so every later input is held behind a "draft" nobody typed.
 *
 * Clear such residue only when all of these hold, otherwise keep holding:
 * 1. botmux itself pasted this exact text into this Codex process (memory
 *    below, keyed by the CLI pid; wrappers around the input handle change per
 *    write, the process does not);
 * 2. the complete composer body equals that text (whitespace-insensitive, via
 *    the same key the native rename check uses) — one extra typed character,
 *    an edit or a human draft next to it keeps the hold;
 * 3. the conversation's own rollout records that text as a committed user
 *    message, so the model already has it and nothing undelivered is dropped.
 *
 * Each remembered input can trigger at most one clear.
 */
interface SubmittedCodexInput {
  readonly key: string;
  readonly text: string;
  sessionId: string | undefined;
  readonly codexHome: string | undefined;
}

/** Inputs older than the last few cannot be the steer Codex restores. */
const MAX_REMEMBERED_PER_PROCESS = 4;
const MAX_REMEMBERED_PROCESSES = 8;
/** Bounded rollout read on the (rare) refusal path. */
const ROLLOUT_TAIL_BYTES = 16 * 1024 * 1024;
/** Ctrl-U (kill to line start) never interrupts, quits or submits; on an
 *  empty composer it is a no-op, so the bounded press count may overshoot. */
const KILL_LINE_START = '\x15';
const MAX_KILL_PRESSES = 512;

const remembered = new Map<number, SubmittedCodexInput[]>();

export function resetCodexComposerResidueMemory(): void {
  remembered.clear();
}

/** Note text botmux is about to paste into the Codex process behind `terminal`. */
export function rememberCodexSubmittedInput(
  terminal: PtyHandle,
  text: string,
  opts: { sessionId?: string; codexHome?: string } = {},
): SubmittedCodexInput | undefined {
  const pid = terminal.cliPid;
  const key = composerTextKey(text);
  if (typeof pid !== 'number' || !key) return undefined;
  const entry: SubmittedCodexInput = { key, text, sessionId: opts.sessionId, codexHome: opts.codexHome };
  const list = (remembered.get(pid) ?? []).filter(item => item.key !== key);
  remembered.delete(pid);
  remembered.set(pid, [...list, entry].slice(-MAX_REMEMBERED_PER_PROCESS));
  while (remembered.size > MAX_REMEMBERED_PROCESSES) {
    remembered.delete(remembered.keys().next().value!);
  }
  return entry;
}

/** The remembered botmux input whose text is exactly the visible composer body. */
export function codexComposerResidueInput(
  terminal: PtyHandle,
  state: { viewport: string; cursor: { x: number; y: number } },
): SubmittedCodexInput | undefined {
  const pid = terminal.cliPid;
  if (typeof pid !== 'number') return undefined;
  return remembered.get(pid)?.find(entry => codexSessionRenameSurface(state, entry.text) === 'unsubmitted');
}

/** Whether the rollout tail holds a committed user message with this key. */
export function codexRolloutHasUserInput(path: string, key: string, maxBytes = ROLLOUT_TAIL_BYTES): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    // A tail window may start mid-line; that fragment never parses as a record.
    const lines = buffer.subarray(0, read).toString('utf8').split('\n');
    for (const line of lines) {
      if (!line.includes('"input_text"')) continue; // cheap skip of tool output
      let obj: any;
      try { obj = JSON.parse(line); } catch { continue; }
      const payload = obj?.payload;
      if (obj?.type !== 'response_item' || payload?.type !== 'message' || payload.role !== 'user') continue;
      if (!Array.isArray(payload.content)) continue;
      const text = payload.content
        .filter((block: any) => block?.type === 'input_text' && typeof block.text === 'string')
        .map((block: any) => block.text as string)
        .join('');
      if (text && composerTextKey(text) === key) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
  }
}

function locateRollout(pid: number, entry: SubmittedCodexInput): string | undefined {
  const owned = findCodexRolloutByPid(pid)?.path;
  if (owned) return owned;
  return entry.sessionId
    ? findCodexRolloutBySessionId(entry.sessionId, entry.codexHome ? { codexHome: entry.codexHome } : undefined)
    : undefined;
}

function forget(pid: number, entry: SubmittedCodexInput): void {
  const list = remembered.get(pid);
  if (list) remembered.set(pid, list.filter(item => item !== entry));
}

/**
 * Clear the composer when it holds only an already-committed botmux input.
 * Returns true after sending the clear keys; the caller must still observe an
 * empty composer before writing. Anything else returns false and sends nothing.
 */
export function clearCommittedCodexComposerResidue(
  terminal: PtyHandle,
  state: { viewport: string; cursor: { x: number; y: number } },
  locate: (pid: number, entry: SubmittedCodexInput) => string | undefined = locateRollout,
): boolean {
  const pid = terminal.cliPid;
  if (typeof pid !== 'number') return false;
  const entry = codexComposerResidueInput(terminal, state);
  if (!entry) return false;
  const path = locate(pid, entry);
  if (!path || !codexRolloutHasUserInput(path, entry.key)) return false;
  forget(pid, entry);
  const lines = entry.text.split('\n').length;
  try {
    terminal.write(KILL_LINE_START.repeat(Math.min(MAX_KILL_PRESSES, lines * 2 + 2)));
  } catch { /* The composer re-check decides; a failed clear keeps the hold. */ }
  return true;
}

/** Record the proven thread after an owned history match, for rollout lookup. */
export function bindCodexSubmittedInputSession(entry: SubmittedCodexInput | undefined, sessionId: string | undefined): void {
  if (entry && sessionId && !entry.sessionId) entry.sessionId = sessionId;
}
