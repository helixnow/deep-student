import { beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopAgentManifest } from '../agentManifest';

const { ipc, launch } = vi.hoisted(() => ({ ipc: vi.fn(), launch: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc }));
vi.mock('@/dstu/api', () => ({ search: vi.fn() }));
vi.mock('../../../apps/chat/newSession', () => ({ openChatSession: launch }));
vi.mock('@/features/chat/core/session', () => ({ sessionManager: { getCurrentSessionId: () => 'sess_draft' } }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const ctx = { windowId: 'desktop', typeId: 'desktop', instanceKey: null };
const lookup = (query: string) => desktopAgentManifest.execute!(ctx, {
  name: 'globalSearch', args: { query, kinds: ['chat'] },
});
const open = (signal?: AbortSignal) => desktopAgentManifest.execute!({ ...ctx, signal }, {
  name: 'openSearchResult', args: { kind: 'chat', id: 'sess_target' },
});

describe('desktop chat search with real providers', () => {
  beforeEach(() => {
    ipc.mockReset().mockResolvedValue([]);
    launch.mockReset().mockReturnValue(null);
  });

  it('does not expose an internal current ID, including during a read failure', async () => {
    expect(await lookup('未命名')).toMatchObject({ handled: true, details: { items: [] } });
    ipc.mockRejectedValue(new Error('maintenance'));
    expect(await lookup('未命名')).toMatchObject({ handled: false, code: 'SEARCH_FAILED' });
    expect(launch).not.toHaveBeenCalled();
  });

  it('reports partial failure without discarding a valid session-level hit', async () => {
    ipc.mockImplementation(async (cmd) => {
      if (cmd === 'chat_v2_search_content') throw new Error('busy');
      return [{ id: 'sess_target', title: '词典' }];
    });
    expect(await lookup('词典')).toMatchObject({
      handled: true,
      details: {
        items: [{ id: 'sess_target', ref: 'desktop:search:chat:sess_target' }],
        degradedKinds: [{ kind: 'chat' }],
      },
    });
  });

  it.each([
    null,
    { id: 'sess_elsewhere' },
    { id: 'sess_target', persistStatus: 'archived' },
    { id: 'sess_target', persistStatus: 'deleted' },
    { id: 'sess_target', mode: 'agent' },
    { id: 'sess_target', metadata: { superagent: 'worker' } },
    { id: 'sess_target', metadata: { super_agent: { hidden: true } } },
    { id: 'sess_target', metadata: { chatV2Draft: { hidden: true } } },
  ])('will not open a no-longer-visible result %j', async row => {
    ipc.mockResolvedValue(row);
    expect(await open()).toMatchObject({ handled: false, changed: false, code: 'RESULT_EXPIRED' });
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([
    { mode: 'automation', metadata: { headless: true } },
    { mode: 'chat', metadata: { super_agent: { active: true, hidden: false } } },
    { mode: 'subagent', metadata: { is_subagent: true } },
  ])('retains visible global sessions %j', async props => {
    ipc.mockResolvedValue({ id: 'sess_target', ...props });
    await open();
    expect(launch).toHaveBeenCalledWith('sess_target', 'api');
  });

  it('does not start an already cancelled lookup or misreport user cancellation as a timeout', async () => {
    const controller = new AbortController();
    const request = () => desktopAgentManifest.execute!({ ...ctx, signal: controller.signal }, {
      name: 'globalSearch', args: { query: '词典', kinds: ['chat'] },
    });
    ipc.mockImplementation(async () => new Promise(() => {}));
    const pending = request();
    controller.abort();
    expect(await pending).toMatchObject({ handled: false, changed: false, code: 'ABORTED' });
    ipc.mockClear();
    expect(await request()).toMatchObject({ handled: false, changed: false, code: 'ABORTED' });
    expect(ipc).not.toHaveBeenCalled();
  });

  it('times out a suspended read and ignores its late success', async () => {
    vi.useFakeTimers();
    try {
      let release!: (value: unknown) => void;
      ipc.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      const action = open();
      await vi.advanceTimersByTimeAsync(3100);
      expect(await action).toMatchObject({ code: 'SEARCH_TIMEOUT' });
      release({ id: 'sess_target' });
      await vi.advanceTimersByTimeAsync(1);
      expect(launch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not launch on failed verification or cancellation during verification', async () => {
    ipc.mockRejectedValueOnce(new Error('offline'));
    expect(await open()).toMatchObject({ handled: false, changed: false, code: 'SEARCH_FAILED' });
    const controller = new AbortController();
    ipc.mockResolvedValue({ id: 'sess_target' });
    const pending = open(controller.signal);
    controller.abort();
    await pending;
    expect(launch).not.toHaveBeenCalled();
  });
});
