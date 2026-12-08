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
/** Recorded codex-cli 0.167.0 screen (30-row pane) holding a 45-line draft
 *  r1..r45: the composer scrolled, only r30..r45 show and `↑` marks the rest.
 *  The cursor sits after `r45` at {x: 5, y: 26}. */
const TALL_VIEWPORT = [
  '',
  '  >_ OpenAI Codex (v0.167.0)',
  '     ~/project',
  ...Array<string>(8).fill(''),
  `› r30${' '.repeat(94)}↑`,
  ...Array.from({ length: 15 }, (_, i) => `  r${i + 31}`),
  '',
  '  gpt-5 high · ~/project',
  `${' '.repeat(74)}⚠ 3 warnings · f2 to view`,
  '',
].join('\n');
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

/** A terminal for the pure API: busy while remembering, then `screen`. */
function tallTerminal(text: string) {
  const writes: string[] = [];
  let screen = { viewport: `Previous conversation\n${BUSY_ROW}\n› \n  gpt-5 · /tmp · Ready\n  ? for shortcuts\n`, cursor: { x: 2, y: 2 } };
  const term = { cliPid: 777, write: (d: string) => { writes.push(d); }, captureInputState: () => screen } as unknown as PtyHandle;
  rememberCodexSubmittedInput(term, text, context, { sessionId: SID, codexHome: home });
  commitToRollout(text);
  endTurnInRollout();
  screen = { viewport: TALL_VIEWPORT, cursor: { x: 5, y: 26 } };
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
});
