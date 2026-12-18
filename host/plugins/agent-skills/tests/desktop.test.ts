import { describe, expect, it, vi } from 'vitest';
import type { ExecutionContext } from '../../chat/api.ts';
import { DesktopController } from '../src/desktop/controller.ts';
import { actionParameters, type NativeClient, type NativeRequest, type Snapshot } from '../src/desktop/contract.ts';

const main = { window: 'main', webview: 'main' };
const remote = { ...main, origin: 'https://example.org' };
const first = { id: 'pid-stamp-handle', app: 'Editor', title: 'Sample', width: 800, height: 500 };
const other = { ...first, id: 'other-handle', title: 'Private window' };
const frame: Snapshot = {
  window: first, front: true, width: 1600, height: 1000, jpeg: '/9j/private-pixels',
  controls: [
    { role: 'Edit', path: '1.2', name: 'Example field', value: 'private-value', editable: true },
    { role: 'Button', path: '1.3', name: 'Apply', pressable: true },
    { role: 'Edit', path: '1.4', name: '', editable: true, protected: true },
  ],
};

function harness(handle?: (req: NativeRequest, signal?: AbortSignal) => unknown) {
  const calls: NativeRequest[] = [];
  const native: NativeClient = async <T>(req: NativeRequest, signal?: AbortSignal) => {
    calls.push(req);
    const result = handle?.(req, signal);
    if (result !== undefined) return await result as T;
    if (req.op === 'windows') return { windows: [first, other] } as T;
    if (req.op === 'act') return { dispatched: true } as T;
    return frame as T;
  };
  const events = vi.fn();
  const desktop = new DesktopController(native, events);
  const save = vi.fn();
  const emitEnd = vi.fn();
  const ctx = {
    session_id: 's', message_id: 'msg', block_id: 'block', tryWindow: () => main,
    emitToolCallStart: vi.fn(), emitToolCallEnd: emitEnd, emitToolCallError: vi.fn(), saveToolBlock: save,
  };
  const run = (name: string, args: unknown = {}, overrides: Partial<ExecutionContext> = {}) =>
    desktop.execute({ id: 'c1', name: 'builtin-desktop_' + name, arguments: args },
      { ...ctx, ...overrides } as unknown as ExecutionContext);
  const command = (op: string, args: object = {}) => desktop.control(main, 's', { op, ...args });
  const offer = () => desktop.offer('s', 'msg', 'model', main, 'scope');
  const share = async (edit = true) => {
    await command('start', { id: first.id, modelId: 'model', edit });
    expect(offer()?.schemas).toHaveLength(4);
  };
  const observe = async () => {
    const result = await run('observe', { target: 'w1' });
    expect(result.success).toBe(true);
    const { observation } = result.output as { observation: string };
    return { target: 'w1', observation, kind: 'press', control: 2 };
  };
  return { desktop, events, save, emitEnd, calls, command, run, offer, share, observe };
}

describe('Desktop grants', () => {
  it('accepts grants only from the local main window and requires a concrete candidate', async () => {
    const { desktop, command, calls, offer } = harness();
    for (const source of [remote, { ...main, webview: 'web' }, { ...main, window: 'help' }]) {
      await expect(desktop.control(source, 's', { op: 'windows' })).rejects.toThrow('desktop_local_only');
    }
    await expect(command('start', { modelId: 'model' })).rejects.toThrow('window_required');
    expect(calls).toEqual([]);
    await expect(command('start', { id: 'missing', modelId: 'model' })).rejects.toThrow('window_closed');
    expect(offer()).toBeNull();
    await expect(command('act')).rejects.toThrow('desktop_off');
  });
  it('only exposes granted handles and refuses another session, source, variant, turn or delegated runtime', async () => {
    const { desktop, calls, run, share } = harness();
    await share();
    expect(desktop.offer('other', 'msg', 'model', main, 'scope')).toBeNull();
    expect(desktop.offer('s', 'msg', 'model', remote, 'scope')).toBeNull();
    expect(desktop.offer('s', 'msg', 'model', null, 'scope')).toBeNull();
    expect((await run('windows')).output).toEqual({ windows: [{ ref: 'w1', app: 'Editor', title: 'Sample', edit: true }], systemInput: false });
    for (const ctx of [{ session_id: 'other' }, { message_id: 'old' }, { variant_id: 'compare' },
      { tryWindow: () => remote }, { execution_allowed_tools: ['builtin-desktop_observe'] }]) {
      expect((await run('observe', { target: 'w1' }, ctx)).success).toBe(false);
    }
    expect((await run('observe', { target: first.id })).success).toBe(false);
    expect(calls).toEqual([{ op: 'windows' }]);
  });
  it('keeps pixels, element values and native paths out of tool events and saved chat blocks', async () => {
    const { save, emitEnd, events, desktop, share, offer, observe, command } = harness();
    await share();
    const { target, observation } = await observe();
    expect(await command('describe', { ref: target, observation, control: 1 }))
      .toEqual({ window: 'Sample', control: 'Example field' });
    expect(await command('describe', { ref: target, observation, control: 3 }))
      .toEqual({ window: 'Sample', control: '' });
    await expect(command('describe', { ref: target, observation: 'old', control: 1 })).rejects.toThrow('observe_again');
    const view = offer()!.observations[0]!;
    expect(view).toMatchObject({ callId: 'c1', jpeg: frame.jpeg });
    expect(view.content).toContain('private-value');
    expect(view.content).not.toContain('"path"');
    const stored = JSON.stringify([save.mock.calls, events.mock.calls, emitEnd.mock.calls]);
    for (const secret of [frame.jpeg, 'private-value', first.id, 'Example field']) expect(stored).not.toContain(secret);
    desktop.endTurn('s', 'msg');
    expect(await command('state')).toBeNull();
    expect(desktop.offer('s', 'next', 'model', main, 'scope')).toBeNull();
  });
  it('offers only a question to an eligible composer, with no native reads until the user chooses', async () => {
    const { desktop, command, calls, run, offer } = harness();
    await command('connect', { modelId: 'model' });
    expect(desktop.offer('s', 'msg', 'other', main, 'scope')).toBeNull();
    expect(desktop.offer('s', 'msg', 'model', remote, 'scope')).toBeNull();
    expect(desktop.offer('other', 'msg', 'model', main, 'scope')).toBeNull();
    expect(offer()).toMatchObject({ observations: [], signal: null,
      schemas: [{ function: { name: 'builtin-desktop_request_window' } }] });
    for (const name of ['windows', 'observe', 'act', 'prepare_cards']) {
      expect((await run(name, { target: 'w1' })).success).toBe(false);
    }
    const reason = { reason: 'Read the lecture' };
    for (const overrides of [{ message_id: 'another' }, { variant_id: 'v' }, { tryWindow: () => remote }]) {
      expect((await run('request_window', reason, overrides)).success).toBe(false);
    }
    expect(await command('state')).toBeNull();
    const question = run('request_window', reason);
    expect(await command('state')).toMatchObject({ request: reason.reason, windows: [], input: false });
    expect(calls).toEqual([]);
    await command('share', { id: first.id });
    expect((await question).output).toMatchObject({ ref: 'w1', edit: false });
    expect(offer()?.schemas).toHaveLength(4);
    desktop.endTurn('s', 'msg');
    expect(await command('state')).toBeNull();
    expect(desktop.offer('s', 'msg2', 'model', main, 'scope')?.schemas).toHaveLength(1);
    await command('disconnect');
    expect((await run('request_window', reason, { message_id: 'msg2' })).success).toBe(false);
  });
  it('respects an initial decline even across composer remount and tool retries', async () => {
    const { command, calls, offer, run } = harness();
    await command('connect', { modelId: 'model' });
    offer();
    const ask = () => run('request_window', { reason: 'Read lecture' });
    const question = ask();
    await command('decline');
    expect((await question).error).toContain('window_declined');
    expect(await command('connect', { modelId: 'model' })).toBeNull();
    expect(offer()).toBeNull();
    expect((await ask()).success).toBe(false);
    expect(calls).toEqual([]);
  });
  it('pauses preview, observations, approvals and dispatch until explicitly handed back with fresh observations', async () => {
    const { desktop, command, calls, share, observe, offer, run } = harness();
    await share();
    const action = await observe();
    const review = desktop.review('s', 'msg', action);
    const n = calls.length;
    await command('pause');
    expect(review.reason).toBe('desktop_takeover');
    expect(offer()).toBeNull();
    expect(() => desktop.review('s', 'msg', action)).toThrow('desktop_paused');
    await expect(command('preview', { ref: 'w1' })).rejects.toThrow('desktop_paused');
    expect((await run('observe', action)).success).toBe(false);
    expect((await run('act', action)).success).toBe(false);
    expect(calls.length).toBe(n);
    const waiting = desktop.waitForReturn('s', 'msg', null);
    await command('resume', { instruction: 'Only use page 6' });
    expect(await waiting).toBe(true);
    expect(offer()).toMatchObject({ observations: [], handoff: { instruction: 'Only use page 6', target: 'w1' } });
    expect(offer()?.handoff).toBeUndefined();
    expect((await run('act', action)).error).toContain('observe_again');
    expect((await observe()).observation).not.toBe(action.observation);
  });
  it('pauses automatically on native user activity and releases the waiting pipeline on cancellation', async () => {
    const { desktop, command, share, observe, run } = harness(req => {
      if (req.op === 'act') throw new Error('user_active');
    });
    await share();
    expect((await run('act', await observe())).error).toContain('user_active');
    expect(await command('state')).toMatchObject({ paused: true });
    const cancellation = new AbortController();
    const waiting = desktop.waitForReturn('s', 'msg', cancellation.signal);
    cancellation.abort();
    expect(await waiting).toBe(false);
    expect(await command('state')).toBeNull();
  });
  it('reviews only explicit card excerpts from a live frame, then releases the window without saving cards', async () => {
    const { share, run, command, offer, observe, calls } = harness();
    await share(false);
    const { target, observation } = await observe();
    const card = { question: 'Field?', answer: 'Example', quote: 'Example field', location: '' };
    const args = { deck: 'Review', target, observation, format: 'basic', cards: [card, { ...card, quote: 'unseen' }] };
    expect(offer()?.schemas).toHaveLength(5);
    expect((await run('prepare_cards', { ...args, observation: 'old' })).error).toContain('observe_again');
    expect((await run('prepare_cards', { ...args, cards: [] })).success).toBe(false);
    expect((await run('prepare_cards', args)).output).toEqual({
      source: first.title, matched: [true, false], saved: false, sharingEnded: true,
    });
    expect(await command('state')).toBeNull();
    expect(calls.map(c => c.op)).toEqual(['windows', 'observe']);
  });
  it.each([['new-model', 'scope'], ['model', 'changed-endpoint']])('revokes access on model or endpoint change %s %s', async (id, scope) => {
    const { desktop, share, offer, observe } = harness();
    await share();
    await observe();
    const active = offer()!;
    expect(desktop.offer('s', 'msg', id, main, scope)).toBeNull();
    expect(active.signal?.aborted).toBe(true);
    expect(offer()).toBeNull();
  });
  it('preflights read-only grants and rejects system input until explicitly granted', async () => {
    const { desktop, share, command, observe, run, calls } = harness();
    await share(false);
    const ask = await observe();
    expect(() => desktop.review('s', 'msg', ask)).toThrow('view_only');
    expect((await run('act', ask)).error).toContain('view_only');
    await command('share', { id: first.id, edit: true });
    const click = { ...await observe(), kind: 'click', x: 5, y: 9 };
    expect(() => desktop.review('s', 'msg', click)).toThrow('system_input_off');
    await command('configure', { input: true });
    expect(() => desktop.review('s', 'msg', click)).toThrow('observe_again');
    const current = { ...click, observation: (await observe()).observation };
    expect((await run('act', current)).output).toMatchObject({ dispatched: true, verified: false });
    expect(calls.at(-1)).toMatchObject({ op: 'act', action: { x: 5, y: 9, imageWidth: 1600, windowWidth: 800 } });
  });
  it('consumes the observation even if the effect of a dispatched action is unknown', async () => {
    const { run, share, observe, calls, offer } = harness(req => req.op === 'act' ? { dispatched: false } : undefined);
    await share();
    const action = await observe();
    expect((await run('act', action)).error).toContain('result_unknown');
    expect(offer()!.observations).toEqual([]);
    expect((await run('act', action)).error).toContain('observe_again');
    expect(calls.filter(c => c.op === 'act')).toHaveLength(1);
  });
  it('cancels a pending review, clears system input and preserves the other read-only grant', async () => {
    const { desktop, share, command, observe, run } = harness();
    await share();
    await command('configure', { input: true });
    await command('share', { id: other.id });
    const ask = await observe();
    const signal = desktop.review('s', 'msg', ask);
    await command('revoke', { ref: 'w1' });
    expect(signal.aborted).toBe(true);
    expect((await run('act', ask)).success).toBe(false);
    expect((await run('windows')).output).toMatchObject({ systemInput: false, windows: [{ ref: 'w2', edit: false }] });
    await command('revoke', { ref: 'w2' });
    expect(await command('state')).toBeNull();
  });
  it('discards a native result delivered after Stop', async () => {
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let finish!: (value: Snapshot) => void;
    const late = new Promise<Snapshot>(resolve => { finish = resolve; });
    const { share, command, run, offer } = harness(req => {
      if (req.op === 'observe') { entered(); return late; }
    });
    await share();
    const live = offer()!;
    const pending = run('observe', { target: 'w1' });
    await started;
    await command('stop');
    expect(live.signal?.aborted).toBe(true);
    finish(frame);
    expect((await pending).success).toBe(false);
    expect(offer()).toBeNull();
  });
  it('serializes preview and model capture, and drops queued reads on takeover', async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const preview = new Promise<Snapshot>(resolve => { release = () => resolve(frame); });
    const { share, command, calls, run } = harness(req => {
      if (req.op === 'preview') { entered(); return preview; }
    });
    await share();
    const firstCapture = command('preview', { ref: 'w1' });
    await started;
    const queued = run('observe', { target: 'w1' });
    expect(calls.map(c => c.op)).toEqual(['windows', 'preview']);
    await command('pause');
    release();
    await expect(firstCapture).rejects.toBe('desktop_takeover');
    expect((await queued).success).toBe(false);
    expect(calls.map(c => c.op)).toEqual(['windows', 'preview']);
  });
  it('only resolves a pending request through a user share, decline, or cancellation', async () => {
    const { share, run, command, desktop } = harness();
    await share();
    const ask = () => run('request_window', { reason: 'Read a second document' });
    const accepted = ask();
    await command('share', { id: other.id });
    expect((await accepted).output).toMatchObject({ ref: 'w2', edit: false });
    const denied = ask();
    await command('decline');
    expect((await denied).error).toContain('window_declined');
    const cancelled = ask();
    desktop.stop();
    expect((await cancelled).success).toBe(false);
  });
  it('rejects protected controls, invalid coordinates, invalid operations and stale targets', () => {
    for (const args of [
      { kind: 'setValue', control: 3, text: 'secret' }, { kind: 'press', control: 1 },
      { kind: 'click', x: 1600, y: 0 }, { kind: 'drag', x: 200, y: 10, toX: -1, toY: 1 },
      { kind: 'scroll', x: 0, y: 0, delta: 3001 }, { kind: 'run' },
    ]) expect(() => actionParameters(args, frame, true)).toThrow();
  });
});
