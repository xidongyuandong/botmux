import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import type { PtyHandle, WriteInputContext } from '../src/adapters/cli/types.js';
import { terminalCellWidth } from '../src/cli/terminal-width.js';
import {
  clearCommittedCodexComposerResidue,
  clearOwnCodexComposerResidue,
  rememberCodexSubmittedInput,
  resetCodexComposerResidueMemory,
} from '../src/services/codex-composer-residue.js';
import { flushFakeTimers } from './helpers/flush-fake-timers.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const SID = '019dd80d-d922-7a11-8339-0208d8c5b4ee';
// A botmux Lark envelope: multi-line, with a unique message id.
const STEERED = [
  '<user_message>',
  'Please also update the changelog for this fix.',
  '</user_message>',
  '<message_location message_id="om_steer_0001" chat_id="oc_example"/>',
].join('\n');
const NEXT = [
  '<user_message>',
  'Now run the full test suite.',
  '</user_message>',
  '<message_location message_id="om_next_0002" chat_id="oc_example"/>',
].join('\n');
/** A TUI applies keys a few frames after the write returns. */
const KEY_LATENCY_MS = 120;
const BUSY_ROW = '• Working (12s • esc to interrupt)';
/** A recorded codex-cli 0.167.0 screen (30 rows, 100 columns) with `rows`
 *  placed at their recorded row index; every other row is as recorded. */
function codex0167Screen(rows: Record<number, string>): string {
  const screen = Array<string>(31).fill('');
  screen[1] = '  >_ OpenAI Codex (v0.167.0)';
  screen[2] = '     ~/project';
  screen[28] = '  gpt-5 high · ~/project';
  screen[29] = `${' '.repeat(74)}⚠ 3 warnings · f2 to view`;
  for (const [row, text] of Object.entries(rows)) screen[Number(row)] = text;
  return screen.join('\n');
}
/** 45-line draft r1..r45 in that pane: the composer scrolled, only r30..r45
 *  show and `↑` marks the rest. The cursor sits after `r45` at {x: 5, y: 26}. */
const TALL_VIEWPORT = codex0167Screen({
  11: `› r30${' '.repeat(94)}↑`,
  ...Object.fromEntries(Array.from({ length: 15 }, (_, i) => [12 + i, `  r${i + 31}`])),
});
let home: string;
let rollout: string;
let webInput: number;
const context: WriteInputContext = { webInputGeneration: () => webInput };

beforeEach(() => {
  vi.useFakeTimers();
  home = mkdtempSync(join(tmpdir(), 'codex-composer-residue-'));
  vi.stubEnv('CODEX_HOME', home);
  vi.stubEnv('BOTMUX_TIME_SCALE', '1');
  const dir = join(home, 'sessions', '2026', '12', '08');
  mkdirSync(dir, { recursive: true });
  rollout = join(dir, `rollout-2026-12-08T08-00-00-${SID}.jsonl`);
  writeFileSync(rollout, `${JSON.stringify({ type: 'session_meta', payload: { id: SID } })}\n`);
  webInput = 0;
  resetCodexComposerResidueMemory();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetCodexComposerResidueMemory();
  rmSync(home, { recursive: true, force: true });
});

/** The model received this text: the rollout records a committed message. */
function commitToRollout(text: string, role = 'user'): void {
  appendFileSync(rollout, `${JSON.stringify({
    type: 'response_item',
    payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
  })}\n`);
}
function endTurnInRollout(): void {
  appendFileSync(rollout, `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } })}\n`);
}

/** Stateful, cursor-aware Codex composer. Ctrl-U follows Codex's
 * kill_to_beginning_of_line: it kills [line start, cursor), or the preceding
 * newline when the cursor is at a line start. Keys land KEY_LATENCY_MS after
 * the write returns. Enter submits and writes the history receipt; a running
 * turn shows Codex's live status row above the composer. */
function codexTerminal(pid = 4242) {
  let draft = '';
  let cursor = 0;
  let busy = false;
  let strandEnter = false;
  let ignoreKeys = false;
  let repaint: Array<'blank' | 'first-line'> = [];
  let afterCapture: (() => void) | undefined;
  const submitted: string[] = [];
  const receipt = (text: string) => appendFileSync(join(home, 'history.jsonl'), `${JSON.stringify({ session_id: SID, text })}\n`);
  const kill = () => {
    const bol = draft.lastIndexOf('\n', cursor - 1) + 1;
    if (cursor === bol) {
      if (bol === 0) return;
      draft = draft.slice(0, bol - 1) + draft.slice(bol); cursor = bol - 1; return;
    }
    draft = draft.slice(0, bol) + draft.slice(cursor); cursor = bol;
  };
  const enter = () => {
    if (!draft) return;
    submitted.push(draft); receipt(draft); draft = ''; cursor = 0;
  };
  const insert = (text: string) => { draft = draft.slice(0, cursor) + text + draft.slice(cursor); cursor += text.length; };
  const frame = (text: string, at: number) => {
    const lines = (text || 'Ask Codex to do anything').split('\n');
    const before = text.slice(0, at).split('\n');
    const status = busy ? `${BUSY_ROW}\n` : '';
    return {
      viewport: `Previous conversation\n${status}› ${lines.join('\n  ')}\n  gpt-5 · /tmp · Ready\n  ? for shortcuts\n`,
      cursor: { x: 2 + (text ? terminalCellWidth(before.at(-1)!) : 0), y: before.length + (busy ? 1 : 0) },
    };
  };
  const target: PtyHandle = {
    cliPid: pid,
    expectedCodexSessionId: SID,
    write: vi.fn((data: string) => {
      if (/^\x15+$/.test(data)) {
        setTimeout(() => { if (!ignoreKeys) for (let i = 0; i < data.length; i++) kill(); }, KEY_LATENCY_MS);
        return;
      }
      if (data === '\r') return enter();
      insert(data);
    }),
    submitBracketedPaste: vi.fn((text: string) => {
      insert(text);
      if (strandEnter) { strandEnter = false; return true; }
      return enter();
    }),
    captureInputState: vi.fn(() => {
      const next = repaint.shift();
      const firstLine = draft.split('\n')[0]!;
      const shown = next === 'blank'
        ? { viewport: 'Previous conversation\n', cursor: { x: 0, y: 1 } }
        : next === 'first-line' ? frame(firstLine, firstLine.length) : frame(draft, cursor);
      const hook = afterCapture;
      afterCapture = undefined;
      hook?.();
      return shown;
    }),
  };
  return {
    target,
    submitted,
    draft: () => draft,
    setBusy: (value: boolean) => { busy = value; },
    /** Codex restores a pending steer into the composer at turn end. */
    restore: (text: string, opts: { at?: number; frames?: Array<'blank' | 'first-line'> } = {}) => {
      draft = text; cursor = opts.at ?? text.length; repaint = opts.frames ?? [];
    },
    strandNextEnter: () => { strandEnter = true; },
    /** A remapped keymap: Ctrl-U does nothing. */
    ignoreClearKeys: () => { ignoreKeys = true; },
    /** A person types right after the next screen capture. */
    typeAfterNextCapture: (chars: string) => { afterCapture = () => { draft += chars; cursor = draft.length; }; },
    clearKeys: () => vi.mocked(target.write).mock.calls.filter(([data]) => /^\x15+$/.test(String(data))).length,
  };
}

async function write(target: PtyHandle, text: string, ctx: WriteInputContext = context) {
  const pending = createCodexAdapter().writeInput(target, text, ctx);
  await flushFakeTimers();
  return pending;
}

/** Message B arrives mid-turn (a steer), Codex commits it and the turn ends. */
async function steerCommitted(t: ReturnType<typeof codexTerminal>, text = STEERED) {
  t.setBusy(true);
  expect(await write(t.target, text)).toMatchObject({ submitted: true });
  commitToRollout(text);
  endTurnInRollout();
  t.setBusy(false);
}

/** A terminal for the pure API: a steer remembered while busy, committed, the
 *  turn ended, then `viewport` on screen. */
function tallTerminal(
  text: string, viewport = TALL_VIEWPORT, cursor: { x: number; y: number } = { x: 5, y: 26 },
  before?: (term: PtyHandle) => void,
) {
  const writes: string[] = [];
  let screen = { viewport: `Previous conversation\n${BUSY_ROW}\n› \n  gpt-5 · /tmp · Ready\n  ? for shortcuts\n`, cursor: { x: 2, y: 2 } };
  const term = { cliPid: 777, write: (d: string) => { writes.push(d); }, captureInputState: () => screen } as unknown as PtyHandle;
  before?.(term);
  rememberCodexSubmittedInput(term, text, context, { sessionId: SID, codexHome: home });
  commitToRollout(text);
  endTurnInRollout();
  screen = { viewport, cursor };
  return { term, writes, screen };
}

describe('Codex composer residue of an already committed botmux steer', () => {
  it('clears the restored steer once and delivers the next message alone', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    t.restore(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: true });
    expect(t.submitted).toEqual([STEERED, NEXT]);
    expect(t.clearKeys()).toBe(1);
    expect(t.draft()).toBe('');
  });

  it('waits out the frames before the clear lands, even after a progressive repaint', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    t.restore(STEERED, { frames: ['blank', ...Array<'first-line'>(9).fill('first-line')] });
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: true });
    expect(t.submitted).toEqual([STEERED, NEXT]);
    expect(t.clearKeys()).toBe(1);
  });

  it('clears through the opening-input check as well', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    t.restore(STEERED);
    const pending = createCodexAdapter().settleInputBox!(t.target, context);
    await flushFakeTimers(1000);
    expect(await pending).toBeUndefined();
    expect(t.draft()).toBe('');
  });

  it('clears for worker paths that hold before any adapter write', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    t.restore(STEERED);
    const pending = clearOwnCodexComposerResidue(t.target, context);
    await flushFakeTimers(1000);
    expect(await pending).toBe(true);
    expect(t.draft()).toBe('');
  });

  it('reports a human draft as not cleared on those worker paths', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    t.restore('human draft');
    const pending = clearOwnCodexComposerResidue(t.target, context);
    await flushFakeTimers(1000);
    expect(await pending).toBe(false);
    expect(t.draft()).toBe('human draft');
    expect(t.clearKeys()).toBe(0);
  });

  it('gives up after a bounded wait when the clear keys have no effect', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    t.restore(STEERED);
    t.ignoreClearKeys();
    let result: boolean | undefined;
    void clearOwnCodexComposerResidue(t.target, context).then(value => { result = value; });
    await flushFakeTimers(3000);
    expect(result).toBe(false);
    expect(t.draft()).toBe(STEERED);
  });

  it('preserves a human draft and sends no clear key', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    t.restore('human draft typed in the web terminal');
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false, failureReason: expect.any(String) });
    expect(t.draft()).toBe('human draft typed in the web terminal');
    expect(t.clearKeys()).toBe(0);
  });

  it('preserves the residue once a human has added to it', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    const edited = `${STEERED}\nand also bump the version`;
    t.restore(edited);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(edited);
    expect(t.clearKeys()).toBe(0);
  });

  it('preserves the residue when the cursor is not at its end (someone is editing)', async () => {
    const t = codexTerminal();
    const text = 'alpha one\nbravo two\ncharlie three';
    await steerCommitted(t, text);
    t.restore(text, { at: 'alpha one\nbravo two'.length });
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(text);
    expect(t.clearKeys()).toBe(0);
  });

  it('preserves text a person types between the check and the clear', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    t.restore(STEERED);
    t.typeAfterNextCapture('\nplease hold, I am editing this');
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(`${STEERED}\nplease hold, I am editing this`);
    expect(t.clearKeys()).toBe(0);
  });

  it('keeps a steer after any web-terminal input since it was written', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    webInput++;
    t.restore(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(0);
  });

  it('keeps a steer the model never received', async () => {
    const t = codexTerminal();
    t.setBusy(true);
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    endTurnInRollout();
    t.setBusy(false);
    t.restore(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(0);
  });

  it('keeps a committed steer until its turn has ended', async () => {
    const t = codexTerminal();
    t.setBusy(true);
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    commitToRollout(STEERED);
    // Later records of the same turn, but not its end.
    commitToRollout('environment refresh', 'developer');
    t.setBusy(false);
    t.restore(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(0);
  });

  it('keeps the residue while a turn is running on screen', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    t.setBusy(true);
    t.restore(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(0);
  });

  it('does not take the same text in a non-user rollout record as delivery', async () => {
    const t = codexTerminal();
    t.setBusy(true);
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    commitToRollout(STEERED, 'developer');
    endTurnInRollout();
    t.setBusy(false);
    t.restore(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(0);
  });

  it('clears a restored steer written in wide characters', async () => {
    const t = codexTerminal();
    await steerCommitted(t, '继续');
    t.restore('继续');
    expect(await write(t.target, 'next')).toMatchObject({ submitted: true });
    expect(t.submitted).toEqual(['继续', 'next']);
  });

  it('keeps an undelivered repeat of an earlier delivered steer', async () => {
    const t = codexTerminal();
    await steerCommitted(t, '继续');
    // The same text is sent again mid-turn; its Enter is stranded.
    t.setBusy(true);
    t.strandNextEnter();
    expect(await write(t.target, '继续')).toMatchObject({ submitted: false });
    t.setBusy(false);
    expect(t.draft()).toBe('继续');
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: false });
    expect(t.draft()).toBe('继续');
    expect(t.clearKeys()).toBe(0);
  });

  it('keeps a draft equal to text botmux wrote while Codex was idle', async () => {
    const t = codexTerminal();
    expect(await write(t.target, 'ok')).toMatchObject({ submitted: true });
    commitToRollout('ok');
    endTurnInRollout();
    t.restore('ok');
    expect(await write(t.target, 'next')).toMatchObject({ submitted: false });
    expect(t.draft()).toBe('ok');
    expect(t.clearKeys()).toBe(0);
  });

  it('keeps committed text that botmux never typed into this process', async () => {
    const t = codexTerminal();
    commitToRollout(STEERED);
    endTurnInRollout();
    t.restore(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(0);
  });

  it('keeps the residue without web-terminal evidence (adopted panes)', async () => {
    const t = codexTerminal();
    t.setBusy(true);
    expect(await write(t.target, STEERED, {})).toMatchObject({ submitted: true });
    commitToRollout(STEERED);
    endTurnInRollout();
    t.setBusy(false);
    t.restore(STEERED);
    expect(await write(t.target, NEXT, {})).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(0);
  });

  it('does not carry the memory over to a replaced Codex process', async () => {
    const first = codexTerminal(4242);
    await steerCommitted(first);
    const second = codexTerminal(5353);
    second.restore(STEERED);
    expect(await write(second.target, NEXT)).toMatchObject({ submitted: false });
    expect(second.draft()).toBe(STEERED);
    expect(second.clearKeys()).toBe(0);
  });

  it('clears the same residue at most once', async () => {
    const t = codexTerminal();
    await steerCommitted(t);
    t.restore(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: true });
    t.restore(STEERED);
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(1);
  });

  it('recognises a tall residue Codex scrolled inside its composer (codex 0.167 screen)', () => {
    // 45 lines in a 30-row pane: only r30..r45 are visible, `↑` marks the rest.
    const text = Array.from({ length: 45 }, (_, i) => `r${i + 1}`).join('\n');
    const { term, writes, screen } = tallTerminal(text);
    expect(clearCommittedCodexComposerResidue(term, screen, context)).toBe(true);
    expect(writes).toEqual(['\x15'.repeat(45 * 2 + 2)]);
  });

  it('does not take the visible tail of different text for a tall residue', () => {
    const text = Array.from({ length: 45 }, (_, i) => `q${i + 1}`).join('\n');
    const { term, writes, screen } = tallTerminal(text);
    expect(clearCommittedCodexComposerResidue(term, screen, context)).toBe(false);
    expect(writes).toEqual([]);
  });

  it('does not take a whole short text for the hidden part of a tall composer', () => {
    // Only the visible lines were written: the `↑` marker proves more text above.
    const text = Array.from({ length: 16 }, (_, i) => `r${i + 30}`).join('\n');
    const { term, writes, screen } = tallTerminal(text);
    expect(clearCommittedCodexComposerResidue(term, screen, context)).toBe(false);
    expect(writes).toEqual([]);
  });

  it('keeps a scrolled tail once the record of older botmux writes overflowed', () => {
    const tail = Array.from({ length: 16 }, (_, i) => `r${i + 30}`);
    const delivered = ['A: please deploy staging', ...tail].join('\n');
    // Earlier writes that no longer fit the record: one of them could end the same way.
    const { term, writes, screen } = tallTerminal(delivered, TALL_VIEWPORT, { x: 5, y: 26 }, earlier => {
      for (let i = 0; i < 3; i++) rememberCodexSubmittedInput(earlier, `${i}`.repeat(200 * 1024), context, { sessionId: SID, codexHome: home });
    });
    expect(clearCommittedCodexComposerResidue(term, screen, context)).toBe(false);
    expect(writes).toEqual([]);
  });

  it('keeps a scrolled tail that another recent botmux write shares', () => {
    // A was a delivered steer; B, written later while idle and never sent,
    // ends in the same visible lines.
    const tail = Array.from({ length: 16 }, (_, i) => `r${i + 30}`);
    const delivered = ['A: please deploy staging', ...tail].join('\n');
    const undelivered = ['B: do not deploy, roll back instead', 'extra B line', ...tail].join('\n');
    const { term, writes, screen } = tallTerminal(delivered);
    rememberCodexSubmittedInput(term, undelivered, context, { sessionId: SID, codexHome: home });
    expect(clearCommittedCodexComposerResidue(term, screen, context)).toBe(false);
    expect(writes).toEqual([]);
  });

  it('holds two copies of one text in a turn until both are committed', async () => {
    const t = codexTerminal();
    t.setBusy(true);
    expect(await write(t.target, '继续')).toMatchObject({ submitted: true });
    // The second copy's Enter is stranded: it waits unsent in the composer.
    t.strandNextEnter();
    expect(await write(t.target, '继续')).toMatchObject({ submitted: false });
    // Only the first copy is committed, after the second copy's anchor.
    commitToRollout('继续');
    endTurnInRollout();
    t.setBusy(false);
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: false });
    expect(t.draft()).toBe('继续');
    expect(t.clearKeys()).toBe(0);
  });

  it('counts commits from the first copy, even when it was committed before the second was written', async () => {
    const t = codexTerminal();
    t.setBusy(true);
    expect(await write(t.target, '继续')).toMatchObject({ submitted: true });
    commitToRollout('继续');
    expect(await write(t.target, '继续')).toMatchObject({ submitted: true });
    commitToRollout('继续');
    endTurnInRollout();
    t.setBusy(false);
    t.restore('继续');
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: true });
    expect(t.submitted).toEqual(['继续', '继续', 'third message']);
  });

  it('does not match a record written before the copy it would cover', async () => {
    const t = codexTerminal();
    // An idle copy, delivered, plus another record of the same text (turn not ended).
    expect(await write(t.target, '继续')).toMatchObject({ submitted: true });
    commitToRollout('继续');
    commitToRollout('继续');
    // A steer whose Enter never landed, written after both records.
    t.setBusy(true);
    t.strandNextEnter();
    expect(await write(t.target, '继续')).toMatchObject({ submitted: false });
    endTurnInRollout();
    t.setBusy(false);
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: false });
    expect(t.draft()).toBe('继续');
    expect(t.clearKeys()).toBe(0);
  });

  it('does not let a settled earlier steer and an idle copy cover an undelivered steer', async () => {
    const t = codexTerminal();
    // Turn 1: a steer, committed, turn ended (no residue).
    t.setBusy(true);
    expect(await write(t.target, '继续')).toMatchObject({ submitted: true });
    commitToRollout('继续');
    endTurnInRollout();
    t.setBusy(false);
    // An idle copy, delivered.
    expect(await write(t.target, '继续')).toMatchObject({ submitted: true });
    commitToRollout('继续');
    // Turn 2: a steer whose Enter never landed.
    t.setBusy(true);
    t.strandNextEnter();
    expect(await write(t.target, '继续')).toMatchObject({ submitted: false });
    endTurnInRollout();
    t.setBusy(false);
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: false });
    expect(t.draft()).toBe('继续');
    expect(t.clearKeys()).toBe(0);
  });

  it('never clears a text whose copies outgrew the bookkeeping', async () => {
    const t = codexTerminal();
    t.setBusy(true);
    for (let i = 0; i < 9; i++) rememberCodexSubmittedInput(t.target, '继续', context, {}, () => rollout);
    for (let i = 0; i < 9; i++) commitToRollout('继续');
    endTurnInRollout();
    t.setBusy(false);
    t.restore('继续');
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: false });
    expect(t.draft()).toBe('继续');
    // Not even after a later, fully proven copy of the same text.
    t.restore('');
    t.setBusy(true);
    expect(await write(t.target, '继续')).toMatchObject({ submitted: true });
    commitToRollout('继续');
    endTurnInRollout();
    t.setBusy(false);
    t.restore('继续');
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: false });
    expect(t.clearKeys()).toBe(0);
  });

  it('stops clearing in a process whose bookkeeping overflowed', async () => {
    const t = codexTerminal();
    t.setBusy(true);
    // Many texts, each sent more often than can be tracked.
    for (let text = 0; text < 65; text++) {
      for (let i = 0; i < 9; i++) rememberCodexSubmittedInput(t.target, `copy ${text}`, context, {}, () => rollout);
    }
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    commitToRollout(STEERED);
    endTurnInRollout();
    t.setBusy(false);
    t.restore(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(0);
  });

  it('does not take a late commit of an idle copy for an undelivered steer', async () => {
    const t = codexTerminal();
    // An idle copy whose user record is not written yet.
    t.strandNextEnter();
    expect(await write(t.target, '继续')).toMatchObject({ submitted: false });
    t.restore('');
    t.setBusy(true);
    t.strandNextEnter();
    expect(await write(t.target, '继续')).toMatchObject({ submitted: false });
    // The idle copy's record lands only now, after the steer's anchor.
    commitToRollout('继续');
    endTurnInRollout();
    t.setBusy(false);
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: false });
    expect(t.draft()).toBe('继续');
    expect(t.clearKeys()).toBe(0);
  });

  it('forgets a settled copy, so a long rollout does not hide a later one', async () => {
    const t = codexTerminal();
    await steerCommitted(t, '继续');
    appendFileSync(rollout, `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(9 * 1024 * 1024) } })}\n`);
    endTurnInRollout();
    await steerCommitted(t, '继续');
    t.restore('继续');
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: true });
    expect(t.submitted).toEqual(['继续', '继续', 'third message']);
  });

  it('does not count a commit from before the steer was written', async () => {
    const t = codexTerminal();
    // Sent while idle and delivered: not a steer, so not remembered.
    expect(await write(t.target, '继续')).toMatchObject({ submitted: true });
    commitToRollout('继续');
    endTurnInRollout();
    // The same text as a steer whose Enter never landed.
    t.setBusy(true);
    t.strandNextEnter();
    expect(await write(t.target, '继续')).toMatchObject({ submitted: false });
    endTurnInRollout();
    t.setBusy(false);
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: false });
    expect(t.draft()).toBe('继续');
    expect(t.clearKeys()).toBe(0);
  });

  it('clears two copies of one text once both were committed', async () => {
    const t = codexTerminal();
    t.setBusy(true);
    expect(await write(t.target, '继续')).toMatchObject({ submitted: true });
    expect(await write(t.target, '继续')).toMatchObject({ submitted: true });
    commitToRollout('继续');
    commitToRollout('继续');
    endTurnInRollout();
    t.setBusy(false);
    t.restore('继续');
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: true });
    expect(t.submitted).toEqual(['继续', '继续', 'third message']);
  });

  it('finds the end of a long turn whose output outgrows the read window', async () => {
    const t = codexTerminal();
    t.setBusy(true);
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    commitToRollout(STEERED);
    // More than the 8 MiB window of tool output before the turn ends.
    appendFileSync(rollout, `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(9 * 1024 * 1024) } })}\n`);
    endTurnInRollout();
    t.setBusy(false);
    t.restore(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: true });
    expect(t.submitted).toEqual([STEERED, NEXT]);
  });

  it('does not take a turn end before the commit for the end of a long turn', async () => {
    const t = codexTerminal();
    t.setBusy(true);
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    endTurnInRollout();
    commitToRollout(STEERED);
    appendFileSync(rollout, `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(9 * 1024 * 1024) } })}\n`);
    t.setBusy(false);
    t.restore(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
  });

  // Cursor positions recorded from codex-cli 0.167.0: whether the cursor is at
  // the end of the text decides if Ctrl-U removes all of it.
  it.each([
    ['CJK, cursor at end', '中文ab', { 26: '› 中文ab' }, { x: 8, y: 26 }, true],
    ['CJK, cursor one left', '中文ab', { 26: '› 中文ab' }, { x: 7, y: 26 }, false],
    ['CJK last, cursor one left', 'ab中文', { 26: '› ab中文' }, { x: 6, y: 26 }, false],
    ['ZWJ emoji, cursor at end', 'ab👨‍👩‍👧', { 26: '› ab👨‍👩‍👧' }, { x: 6, y: 26 }, true],
    ['ZWJ emoji, cursor one left', 'ab👨‍👩‍👧x', { 26: '› ab👨‍👩‍👧x' }, { x: 6, y: 26 }, false],
    ['VS16 emoji, cursor at end', 'ab⚠️', { 26: '› ab⚠️' }, { x: 6, y: 26 }, true],
    ['VS16 emoji, cursor one left', 'ab⚠️x', { 26: '› ab⚠️ x' }, { x: 6, y: 26 }, false],
    ['line exactly fills the width', 'x'.repeat(97), { 25: `› ${'x'.repeat(97)}` }, { x: 2, y: 26 }, true],
    ['blank row below, cursor not at text start', 'x'.repeat(97), { 25: `› ${'x'.repeat(97)}` }, { x: 5, y: 26 }, false],
    ['one cell past the width', 'x'.repeat(98), { 25: `› ${'x'.repeat(97)}`, 26: '  x' }, { x: 3, y: 26 }, true],
  ] as const)('judges the cursor position: %s', (_name, text, rows, cursor, clears) => {
    const { term, writes, screen } = tallTerminal(text, codex0167Screen(rows), cursor);
    expect(clearCommittedCodexComposerResidue(term, screen, context)).toBe(clears);
    expect(writes.length).toBe(clears ? 1 : 0);
  });
});

describe('worker 5s recheck with a Codex composer residue', () => {
  // Runs the real worker functions against an injected scope.
  async function recheck(webInputAfterWrite: boolean, adoptMode = false) {
    const t = codexTerminal(900);
    const adapter = createCodexAdapter();
    t.setBusy(true);
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    commitToRollout(STEERED);
    endTurnInRollout();
    t.setBusy(false);
    t.restore(STEERED);
    const flushPending = vi.fn(async () => {});
    const scope: Record<string, any> = {
      cliAdapter: adapter, backend: t.target, lastInitConfig: { cliId: 'codex', nativeSessionTitle: 'T', adoptMode },
      cliSpawnGeneration: 1, nativeInputBlockRetryTimer: null, nativeInputBlockLogged: true,
      NATIVE_INPUT_BLOCK_RECHECK_MS: 5_000, hasPendingInputForFlush: () => true, pendingInjections: [],
      flushPending, flushPendingInjections: vi.fn(async () => {}), log: () => {},
      get webTerminalInputGeneration() { return webInput; },
      backendScreenEvidenceIsAuthoritativeForMutation: () => true, captureBackendScreen: () => '',
      traexDimComposerAllowsDelivery: () => false, adapterInputHandle: (x: unknown) => x,
      clearOwnCodexComposerResidue,
    };
    for (const name of ['sessionInputSurfaceSnapshotNow', 'sessionInputSurfaceNow', 'sessionInputBlocksDeliveryNow',
      'codexResidueContext', 'clearOwnCodexResidueBeforeDelivery', 'armNativeInputBlockRecheck']) {
      scope[name] = loadWorkerFunction(name, scope);
    }
    expect(scope.sessionInputBlocksDeliveryNow()).toBe(true);
    if (webInputAfterWrite) webInput++;
    scope.armNativeInputBlockRecheck();
    await flushFakeTimers(9_000);
    const rearmed = scope.nativeInputBlockRetryTimer !== null;
    if (scope.nativeInputBlockRetryTimer) clearTimeout(scope.nativeInputBlockRetryTimer);
    return { t, flushPending, rearmed };
  }

  it('clears a proven residue and resumes the held input', async () => {
    const { t, flushPending } = await recheck(false);
    expect(t.clearKeys()).toBe(1);
    expect(t.draft()).toBe('');
    expect(flushPending).toHaveBeenCalled();
  });

  it('keeps holding after web-terminal input', async () => {
    const { t, flushPending, rearmed } = await recheck(true);
    expect(t.clearKeys()).toBe(0);
    expect(t.draft()).toBe(STEERED);
    expect(flushPending).not.toHaveBeenCalled();
    expect(rearmed).toBe(true);
  });

  it('keeps holding in an adopted pane', async () => {
    const { t, flushPending, rearmed } = await recheck(false, true);
    expect(t.clearKeys()).toBe(0);
    expect(t.draft()).toBe(STEERED);
    expect(flushPending).not.toHaveBeenCalled();
    expect(rearmed).toBe(true);
  });
});
