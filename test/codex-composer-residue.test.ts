import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';
import { resetCodexComposerResidueMemory } from '../src/services/codex-composer-residue.js';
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
let home: string;
let rollout: string;
/** A TUI applies keys a few frames after the write returns. */
const KEY_LATENCY_MS = 120;

beforeEach(() => {
  vi.useFakeTimers();
  home = mkdtempSync(join(tmpdir(), 'codex-composer-residue-'));
  vi.stubEnv('CODEX_HOME', home);
  vi.stubEnv('BOTMUX_TIME_SCALE', '1');
  const dir = join(home, 'sessions', '2026', '12', '08');
  mkdirSync(dir, { recursive: true });
  rollout = join(dir, `rollout-2026-12-08T08-00-00-${SID}.jsonl`);
  writeFileSync(rollout, `${JSON.stringify({ type: 'session_meta', payload: { id: SID } })}\n`);
  resetCodexComposerResidueMemory();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetCodexComposerResidueMemory();
  rmSync(home, { recursive: true, force: true });
});

/** The model received this text: Codex's rollout records a committed user message. */
function commitToRollout(text: string): void {
  appendFileSync(rollout, `${JSON.stringify({
    timestamp: '2026-12-08T08:08:10.000Z',
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
  })}\n`);
}

/** Stateful Codex composer. Ctrl-U follows Codex's kill_to_beginning_of_line
 * with the cursor at the end: it kills the current line, or the preceding
 * newline when the line is already empty. Like the real TUI, keys take effect
 * a little after the write returns. Enter submits and writes the history
 * receipt. `repaint` queues frames shown before the composer settles. */
function codexTerminal(pid = 4242) {
  let draft = '';
  let repaint: Array<'blank' | 'first-line'> = [];
  const submitted: string[] = [];
  const receipt = (text: string) => appendFileSync(join(home, 'history.jsonl'), `${JSON.stringify({ session_id: SID, text })}\n`);
  const killLineStart = () => {
    if (!draft) return;
    if (draft.endsWith('\n')) { draft = draft.slice(0, -1); return; }
    const bol = draft.lastIndexOf('\n') + 1;
    draft = draft.slice(0, bol);
  };
  const enter = () => {
    if (!draft) return;
    submitted.push(draft);
    receipt(draft);
    draft = '';
  };
  const frame = (text: string) => {
    const lines = text.split('\n');
    const body = (text || 'Ask Codex to do anything').replace(/\n/g, '\n  ');
    return {
      viewport: `Previous conversation\n› ${body}\n  gpt-5 · /tmp · Ready\n  ? for shortcuts\n`,
      cursor: { x: 2 + (text ? lines.at(-1)!.length : 0), y: lines.length },
    };
  };
  const target: PtyHandle = {
    cliPid: pid,
    expectedCodexSessionId: SID,
    write: vi.fn((data: string) => {
      if (/^\x15+$/.test(data)) {
        setTimeout(() => { for (let i = 0; i < data.length; i++) killLineStart(); }, KEY_LATENCY_MS);
        return;
      }
      if (data === '\r') return enter();
      draft += data;
    }),
    submitBracketedPaste: vi.fn((text: string) => { draft += text; return enter(); }),
    captureInputState: vi.fn(() => {
      const next = repaint.shift();
      if (next === 'blank') return { viewport: 'Previous conversation\n', cursor: { x: 0, y: 1 } };
      if (next === 'first-line') return frame(draft.split('\n')[0]!);
      return frame(draft);
    }),
  };
  return {
    target,
    submitted,
    draft: () => draft,
    /** Codex restores a pending steer into the composer at turn end. */
    restoreIntoComposer: (text: string, frames: Array<'blank' | 'first-line'> = []) => { draft = text; repaint = frames; },
    clearKeys: () => vi.mocked(target.write).mock.calls.filter(([data]) => /^\x15+$/.test(String(data))).length,
  };
}

async function write(target: PtyHandle, text: string) {
  const pending = createCodexAdapter().writeInput(target, text);
  await flushFakeTimers();
  return pending;
}

describe('Codex composer residue of an already committed botmux input', () => {
  it('clears a restored, committed steer once and delivers the next message alone', async () => {
    const t = codexTerminal();
    // Message B is written mid-turn (a steer) and Codex commits it to the model.
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    commitToRollout(STEERED);
    // Turn ends; Codex leaves a copy of B in the composer.
    t.restoreIntoComposer(STEERED);
    // Message C must be written alone, not held and not appended to B.
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: true });
    expect(t.submitted).toEqual([STEERED, NEXT]);
    expect(t.clearKeys()).toBe(1);
    expect(t.draft()).toBe('');
  });

  it('waits out the frames before Codex applies the clear, even after a progressive repaint', async () => {
    const t = codexTerminal();
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    commitToRollout(STEERED);
    // The restore repaints: a blank frame, then only the first line for a while.
    t.restoreIntoComposer(STEERED, ['blank', ...Array<'first-line'>(9).fill('first-line')]);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: true });
    expect(t.submitted).toEqual([STEERED, NEXT]);
    expect(t.clearKeys()).toBe(1);
  });

  it('preserves a human draft and sends no clear key', async () => {
    const t = codexTerminal();
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    commitToRollout(STEERED);
    t.restoreIntoComposer('human draft typed in the web terminal');
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false, failureReason: expect.any(String) });
    expect(t.draft()).toBe('human draft typed in the web terminal');
    expect(t.clearKeys()).toBe(0);
    expect(t.submitted).toEqual([STEERED]);
  });

  it('preserves the residue once a human has added to it', async () => {
    const t = codexTerminal();
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    commitToRollout(STEERED);
    const edited = `${STEERED}\nand also bump the version`;
    t.restoreIntoComposer(edited);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(edited);
    expect(t.clearKeys()).toBe(0);
  });

  it('keeps an input the model never received, even when botmux typed it', async () => {
    const t = codexTerminal();
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    // No rollout user record: e.g. an interrupted turn restored an uncommitted steer.
    t.restoreIntoComposer(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(0);
  });

  it('does not take the same text in a non-user rollout record as delivery', async () => {
    const t = codexTerminal();
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    appendFileSync(rollout, `${JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: STEERED }] },
    })}\n`);
    t.restoreIntoComposer(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(0);
  });

  it('keeps committed text that botmux never typed into this process', async () => {
    const t = codexTerminal();
    // The human sent this earlier and recalled it; botmux has no record of it.
    commitToRollout(STEERED);
    t.restoreIntoComposer(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(0);
  });

  it('does not carry the memory over to a replaced Codex process', async () => {
    const first = codexTerminal(4242);
    expect(await write(first.target, STEERED)).toMatchObject({ submitted: true });
    commitToRollout(STEERED);
    const second = codexTerminal(5353);
    second.restoreIntoComposer(STEERED);
    expect(await write(second.target, NEXT)).toMatchObject({ submitted: false });
    expect(second.draft()).toBe(STEERED);
    expect(second.clearKeys()).toBe(0);
  });

  it('clears the same residue at most once', async () => {
    const t = codexTerminal();
    expect(await write(t.target, STEERED)).toMatchObject({ submitted: true });
    commitToRollout(STEERED);
    t.restoreIntoComposer(STEERED);
    expect(await write(t.target, NEXT)).toMatchObject({ submitted: true });
    // The same text reappears: the one-shot memory is spent, so it is held.
    t.restoreIntoComposer(STEERED);
    expect(await write(t.target, 'third message')).toMatchObject({ submitted: false });
    expect(t.draft()).toBe(STEERED);
    expect(t.clearKeys()).toBe(1);
  });
});
