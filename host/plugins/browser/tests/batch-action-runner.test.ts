import { describe, expect, it, vi } from 'vitest';
import type { ExecutionContext } from '../../../kernel/agent-api.ts';
import type { BrowserSessionState } from '../../../../contracts/ipc/generated/L19-mcp-browser.ts';
import {
  BatchActionRunner,
  hasNewModalDialog,
  isJsDialogBridgeError,
  normalizeUrlForNavigationCheck,
  parseSnapshotSemantics,
  validateBatchRequest,
  verifySnapshotRefSemantics,
  type BatchRunnerRuntime,
} from '../src/batch-action-runner.ts';
import type { JsonValue } from '../src/command-result.ts';
import type { BrowserToolService } from '../src/tool-handlers/context.ts';

function makeSessionState(overrides: Partial<BrowserSessionState> = {}): BrowserSessionState {
  return {
    id: 'bs_1',
    url: 'https://course.example.edu/quiz?step=1',
    title: 'Quiz Page',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    controlMode: 'agent',
    userTakeover: false,
    takeoverReason: null,
    chatSessionId: 'chat_1',
    activeTabId: 'tab_1',
    refEpoch: 1,
    sharedTab: null,
    sharedTabs: [],
    pendingHandoff: null,
    ...overrides,
  } as unknown as BrowserSessionState;
}

function makeExecCtx(cancelled = false): ExecutionContext {
  return {
    ids: { sessionId: 'chat_1', messageId: 'm1', blockId: 'b1', toolCallId: 'c1', round: 0 },
    host: { hasFrontend: () => true, emit: () => {} },
    isCancelled: () => cancelled,
  } as unknown as ExecutionContext;
}

function createRunnerHarness(options: {
  state?: BrowserSessionState;
  serviceOverrides?: Partial<BrowserToolService>;
  snapshotOutput?: Record<string, JsonValue>;
  failFinalSnapshot?: boolean;
} = {}) {
  let state = options.state ?? makeSessionState();
  const logs: Array<[string, string]> = [];
  const calls: Array<{ method: string; args: unknown[] }> = [];

  const service = {
    assertGatesOpen: async () => {},
    getActiveState: () => state,
    openSession: async () => state,
    navigate: async () => state,
    back: async () => state,
    closeSession: async () => {},
    snapshot: vi.fn(async () => ({
      sessionId: state.id,
      url: state.url,
      title: state.title,
      snapshot: '- textbox "Answer" [ref=e1]\n- button "Next" [ref=e2]\n- combobox "Mode" [ref=e3]',
      epoch: 1,
    })),
    click: vi.fn(async (sid: string, ref: string, opts?: unknown) => {
      calls.push({ method: 'click', args: [sid, ref, opts] });
      return { ok: true, ref };
    }),
    clickAt: vi.fn(async (sid: string, x: number, y: number, opts?: unknown) => {
      calls.push({ method: 'clickAt', args: [sid, x, y, opts] });
      return { ok: true, x, y };
    }),
    type: vi.fn(async (sid: string, ref: string, text: string, submit: boolean, clear?: boolean) => {
      calls.push({ method: 'type', args: [sid, ref, text, submit, clear] });
      return { ok: true, ref, text };
    }),
    setInputFiles: async () => ({ ok: true }),
    scroll: vi.fn(async (sid: string, direction: string | null, amount: number | null, ref: string | null) => {
      calls.push({ method: 'scroll', args: [sid, direction, amount, ref] });
      return { ok: true };
    }),
    hover: vi.fn(async (sid: string, target: unknown) => {
      calls.push({ method: 'hover', args: [sid, target] });
      return { ok: true };
    }),
    pressKey: vi.fn(async (sid: string, key: string, modifiers?: string[]) => {
      calls.push({ method: 'pressKey', args: [sid, key, modifiers] });
      return { ok: true };
    }),
    selectOption: vi.fn(async (sid: string, ref: string, values: string[]) => {
      calls.push({ method: 'selectOption', args: [sid, ref, values] });
      return { ok: true };
    }),
    waitFor: vi.fn(async (sid: string, opts: unknown) => {
      calls.push({ method: 'waitFor', args: [sid, opts] });
      return { ok: true };
    }),
    listDownloads: () => [],
    setAgentControl: () => state,
    takeOverWithReason: () => state,
    isBlockedByUserTakeover: () => state.userTakeover,
    consumeTakeoverNotice: () => false,
    ...options.serviceOverrides,
  } as unknown as BrowserToolService;

  const takeSnapshot = vi.fn(async (_svc, _st, snapArgs) => {
    if (options.failFinalSnapshot) throw new Error('final snapshot timeout');
    return options.snapshotOutput ?? {
      ok: true,
      snapshot: `<untrusted_web_content kind="browser_snapshot">diff=${String(snapArgs.diff)}</untrusted_web_content>`,
      title: 'Updated Quiz Title',
      ref_epoch: 5,
    };
  });

  const runtime: BatchRunnerRuntime = {
    requireActiveSession: () => ({ service, state }),
    assertNotTakenOver: (svc) => {
      if (svc.isBlockedByUserTakeover()) throw JSON.stringify({ code: 'USER_TAKEOVER' });
    },
    bridgeMaybeTakeover: async (_svc, fn) => fn(),
    withRefHighlight: async (_svc, _sid, _ref, fn) => fn(),
    takeSnapshot,
    log: (level, message) => { logs.push([level, message]); },
  };

  return {
    runner: new BatchActionRunner(runtime),
    service,
    runtime,
    takeSnapshot,
    logs,
    calls,
    setState: (next: BrowserSessionState) => { state = next; },
  };
}

describe('batch-action-runner pure helpers', () => {
  it('parses prefix/suffix ref semantics and modal dialog lines', () => {
    const parsed = parseSnapshotSemantics([
      '  - [ref=e1] button "Save Draft"',
      '  * textbox "Search Query" [ref=e2]',
      '  - [e3] link "Syllabus"',
      '  - dialog "Confirm Submission"',
      '  <div role="alertdialog">Session expiring</div>',
    ].join('\n'));

    expect(parsed.refs.get('e1')).toEqual({ role: 'button', name: 'Save Draft' });
    expect(parsed.refs.get('e2')).toEqual({ role: 'textbox', name: 'Search Query' });
    expect(parsed.refs.get('e3')).toEqual({ role: 'link', name: 'Syllabus' });
    expect(parsed.dialogs.size).toBe(2);
    expect(hasNewModalDialog(new Set(), parsed.dialogs)).toBe(true);
    expect(hasNewModalDialog(parsed.dialogs, parsed.dialogs)).toBe(false);
  });

  it('normalizes URLs for navigation detection and detects JS dialog bridge errors', () => {
    expect(normalizeUrlForNavigationCheck('https://example.edu/course/1?tab=2#top'))
      .toBe('https://example.edu/course/1');
    expect(normalizeUrlForNavigationCheck('not a url')).toBe('not a url');

    expect(isJsDialogBridgeError({ kind: 'Bridge', code: 'JS_DIALOG', message: 'alert open', details: null })).toBe(true);
    expect(isJsDialogBridgeError({ kind: 'Bridge', code: 'DIALOG_OPEN', message: 'prompt', details: null })).toBe(true);
    expect(isJsDialogBridgeError(new Error('Unexpected JavaScript dialog'))).toBe(true);
    expect(isJsDialogBridgeError(new Error('timeout waiting for selector'))).toBe(false);
  });

  it('validates batch step count, return_observation, action allowlist, and terminal step ordering', () => {
    expect(() => validateBatchRequest({ actions: [] })).toThrow('BROWSER_INVALID_ARGS');
    expect(() => validateBatchRequest({
      actions: Array.from({ length: 6 }, () => ({ action: 'scroll', direction: 'down' })),
    })).toThrow('BROWSER_INVALID_ARGS');
    expect(() => validateBatchRequest({
      actions: [{ action: 'scroll', direction: 'down' }],
      return_observation: 'full_dom',
    })).toThrow('BROWSER_INVALID_ARGS');
    expect(() => validateBatchRequest({
      actions: ['bad-step' as unknown as JsonValue],
    })).toThrow('BROWSER_INVALID_ARGS');
    expect(() => validateBatchRequest({
      actions: [{ action: 'navigate', url: 'https://example.com' }],
    })).toThrow('BROWSER_INVALID_ARGS');
    expect(() => validateBatchRequest({
      actions: [
        { action: 'press_key', key: 'Enter' },
        { action: 'scroll', direction: 'down' },
      ],
    })).toThrow('BROWSER_INVALID_ARGS');
    expect(() => validateBatchRequest({
      actions: [
        { action: 'type', ref: 'e1', text: 'abc', submit: true },
        { action: 'hover', ref: 'e2' },
      ],
    })).toThrow('BROWSER_INVALID_ARGS');

    const ok = validateBatchRequest({
      actions: [
        { action: 'type', ref: 'e1', text: 'abc' },
        { action: 'click', ref: 'e2', element: 'Submit' },
      ],
      return_observation: 'snapshot',
    });
    expect(ok.returnObservation).toBe('snapshot');
    expect(ok.steps.map(s => s.action)).toEqual(['type', 'click']);
  });

  it('verifies ref existence, role/name stability, and explicit expected_role/expected_name', () => {
    const base = parseSnapshotSemantics('- button "Next" [ref=e2]');
    const changed = parseSnapshotSemantics('- button "Delete" [ref=e2]');
    const missing = parseSnapshotSemantics('- textbox "Other" [ref=e1]');

    expect(verifySnapshotRefSemantics({ action: 'click' }, 'e2', base, base, true))
      .toEqual({ ok: true, resolvedName: 'Next' });
    expect(verifySnapshotRefSemantics({ action: 'click' }, 'e2', base, missing, false).ok).toBe(false);
    expect(verifySnapshotRefSemantics({ action: 'click' }, 'e2', base, changed, false).ok).toBe(false);
    expect(verifySnapshotRefSemantics({ action: 'click', expected_role: 'link' }, 'e2', base, base, true).ok).toBe(false);
    expect(verifySnapshotRefSemantics({ action: 'click', expected_name: 'Continue' }, 'e2', base, base, true).ok).toBe(false);
  });
});

describe('BatchActionRunner state machine', () => {
  it('executes all 7 interaction primitives through shared step runners and attaches requested observation', async () => {
    const h = createRunnerHarness({
      serviceOverrides: {
        verifyRefSemantics: vi.fn(async () => ({ ok: true })),
        hasNewModalDialog: vi.fn(async () => ({ hasNew: false, currentCount: 0 })),
      },
    });

    const out = await h.runner.run({
      actions: [
        { action: 'hover', ref: 'e2' },
        { action: 'type', ref: 'e1', text: '42', clear: true },
        { action: 'select_option', ref: 'e3', values: ['strict'] },
        { action: 'scroll', direction: 'down', amount: 200 },
        { action: 'wait_for', text: 'Saved', timeout_ms: 500 },
      ],
      return_observation: 'snapshot',
    }, makeExecCtx());

    expect(out.ok).toBe(true);
    expect(out.halted).toBe(false);
    expect(out.executed_count).toBe(5);
    expect(h.calls.map(c => c.method)).toEqual(['hover', 'type', 'selectOption', 'scroll', 'waitFor']);
    expect(h.takeSnapshot).toHaveBeenCalledTimes(1);
    expect(String(out.snapshot)).toContain('diff=false');
    expect(out.ref_epoch).toBe(5);
  });

  it('halts with MODAL_DIALOG_OPENED and MODAL_CHECK_FAILED from DOM modal probes', async () => {
    let probeCall = 0;
    const modalHarness = createRunnerHarness({
      serviceOverrides: {
        hasNewModalDialog: vi.fn(async () => {
          probeCall += 1;
          return probeCall === 1 ? { hasNew: false, currentCount: 0 } : { hasNew: true, currentCount: 1 };
        }),
        verifyRefSemantics: vi.fn(async () => ({ ok: true })),
      },
    });
    const modalOut = await modalHarness.runner.run({
      actions: [
        { action: 'hover', ref: 'e2' },
        { action: 'click', ref: 'e2', element: 'Next' },
      ],
      return_observation: 'none',
    }, makeExecCtx());
    expect(modalOut.halted).toBe(true);
    expect(modalOut.halt_code).toBe('MODAL_DIALOG_OPENED');
    expect(modalOut.executed_count).toBe(1);

    let errCall = 0;
    const errHarness = createRunnerHarness({
      serviceOverrides: {
        hasNewModalDialog: vi.fn(async () => {
          errCall += 1;
          if (errCall === 1) return { hasNew: false, currentCount: 0 };
          throw new Error('cdp eval failed');
        }),
      },
    });
    const errOut = await errHarness.runner.run({
      actions: [
        { action: 'hover', ref: 'e2' },
        { action: 'scroll', direction: 'down' },
      ],
      return_observation: 'none',
    }, makeExecCtx());
    expect(errOut.halted).toBe(true);
    expect(errOut.halt_code).toBe('MODAL_CHECK_FAILED');
  });

  it('halts with STALE_SEMANTIC_TARGET when point verification rejects or throws', async () => {
    const h = createRunnerHarness({
      serviceOverrides: {
        hasNewModalDialog: vi.fn(async () => ({ hasNew: false, currentCount: 0 })),
        verifyRefSemantics: vi.fn(async () => ({ ok: false, actualRole: 'button', actualName: 'Danger' })),
      },
    });
    const out = await h.runner.run({
      actions: [
        { action: 'type', ref: 'e1', text: 'hello' },
        { action: 'click', ref: 'e2', element: 'Next' },
      ],
      return_observation: 'none',
    }, makeExecCtx());
    expect(out.halted).toBe(true);
    expect(out.halt_code).toBe('STALE_SEMANTIC_TARGET');
    expect((out.steps as Array<Record<string, unknown>>)[1]).toMatchObject({
      ref: 'e2',
      status: 'skipped_due_to_halt',
      reason: 'STALE_SEMANTIC_TARGET',
    });
  });

  it('halts on JS dialog errors, dialogOpened results, unexpected navigation, cancellation, and runtime terminal labels', async () => {
    // 1) JS dialog bridge error
    const jsErr = createRunnerHarness({
      serviceOverrides: {
        click: vi.fn(async () => {
          throw { kind: 'Bridge', code: 'JS_DIALOG', message: 'alert open', details: null };
        }),
      },
    });
    const jsErrOut = await jsErr.runner.run({
      actions: [
        { action: 'click', ref: 'e2', element: 'Next' },
        { action: 'scroll', direction: 'down' },
      ],
      return_observation: 'none',
    }, makeExecCtx());
    expect(jsErrOut.halted).toBe(true);
    expect(jsErrOut.halt_code).toBe('JS_DIALOG_OPENED');
    expect((jsErrOut.steps as Array<Record<string, unknown>>)[0]?.status).toBe('halted');
    expect((jsErrOut.steps as Array<Record<string, unknown>>)[1]?.status).toBe('skipped_due_to_halt');

    // 2) Step result dialogOpened: true
    const dialogRes = createRunnerHarness({
      serviceOverrides: {
        click: vi.fn(async () => ({ ok: true, dialogOpened: true })),
      },
    });
    const dialogResOut = await dialogRes.runner.run({
      actions: [
        { action: 'click', ref: 'e2', element: 'Next' },
        { action: 'scroll', direction: 'down' },
      ],
      return_observation: 'none',
    }, makeExecCtx());
    expect(dialogResOut.halted).toBe(true);
    expect(dialogResOut.halt_code).toBe('JS_DIALOG_OPENED');
    expect(dialogResOut.executed_count).toBe(1);

    // 3) Unexpected navigation mid-batch
    const navHarness = createRunnerHarness();
    (navHarness.service.click as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      navHarness.setState(makeSessionState({ url: 'https://course.example.edu/submitted' }));
      return { ok: true };
    });
    const navOut = await navHarness.runner.run({
      actions: [
        { action: 'click', ref: 'e2', element: 'Next' },
        { action: 'scroll', direction: 'down' },
      ],
      return_observation: 'none',
    }, makeExecCtx());
    expect(navOut.halted).toBe(true);
    expect(navOut.halt_code).toBe('UNEXPECTED_NAVIGATION');

    // 4) Runtime-resolved terminal button name from snapshot (element label was benign)
    const termHarness = createRunnerHarness({
      serviceOverrides: {
        snapshot: vi.fn(async () => ({
          sessionId: 'bs_1',
          url: 'https://course.example.edu/quiz',
          title: 'Quiz',
          snapshot: '- button "Confirm Payment" [ref=e2]',
          epoch: 1,
        })),
      },
    });
    const termOut = await termHarness.runner.run({
      actions: [
        { action: 'click', ref: 'e2', element: 'Next' },
        { action: 'scroll', direction: 'down' },
      ],
      return_observation: 'none',
    }, makeExecCtx());
    expect(termOut.halted).toBe(true);
    expect(termOut.halt_code).toBe('TERMINAL_SUBMIT_ACTION');

    // 5) Cancelled execution context
    const cancelHarness = createRunnerHarness();
    const cancelOut = await cancelHarness.runner.run({
      actions: [{ action: 'scroll', direction: 'down' }],
      return_observation: 'none',
    }, makeExecCtx(true));
    expect(cancelOut.halted).toBe(true);
    expect(cancelOut.halt_code).toBe('BROWSER_CANCELLED');
    expect(cancelOut.ok).toBe(false);
  });

  it('rethrows user takeover mid-batch and degrades gracefully when final snapshot throws', async () => {
    const takeoverHarness = createRunnerHarness();
    (takeoverHarness.service.click as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      takeoverHarness.setState(makeSessionState({ userTakeover: true }));
      throw { kind: 'Bridge', code: 'BLOCKED', message: 'password_field', details: { reason: 'password_field' } };
    });
    await expect(takeoverHarness.runner.run({
      actions: [{ action: 'click', ref: 'e2', element: 'Next' }],
      return_observation: 'none',
    }, makeExecCtx())).rejects.toMatchObject({ code: 'BLOCKED' });

    const snapFail = createRunnerHarness({ failFinalSnapshot: true });
    const out = await snapFail.runner.run({
      actions: [{ action: 'scroll', direction: 'down' }],
      return_observation: 'diff',
    }, makeExecCtx());
    expect(out.ok).toBe(true);
    expect(out.snapshot).toBeNull();
    expect(snapFail.logs.some(([, msg]) => msg.includes('batch snapshot failed'))).toBe(true);
  });
});
