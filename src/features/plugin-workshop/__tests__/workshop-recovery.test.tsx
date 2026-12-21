import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ChatToolResultProps } from '@/ui-kernel/contracts/chat';
import { HostWorkshopAdapter, workshopItem, type WorkshopCard, type WorkshopRemote } from '../host-adapter';
import { createWorkshopIntegration } from '../integration';
import { WorkshopComposer } from '../WorkshopComposer';
import type { WorkshopAdapter, WorkshopItem } from '../types';

vi.mock('react-i18next', async () => (await import('../../plugin-manager/__tests__/i18nMock')).i18nMock());

const record: WorkshopCard = {
  kind: 'dstu-plugin-workshop', id: 'work-a', pluginId: 'workshop.a', sessionId: 'chat-a',
  title: '课堂笔记', description: '整理课堂笔记', template: 'learning-tool', state: 'generating',
  revision: 4, proposalRevision: 3, version: null, capabilities: [], changes: [], trust: 'full',
  source: 'workshop', risk: '', check: null, error: null, previousVersion: null, createdAt: '', updatedAt: '',
};

function slots(adapter: WorkshopAdapter) {
  const sessions = {
    create: vi.fn(), activateSkill: vi.fn(), bindSession: vi.fn(), navigate: vi.fn(), prefill: vi.fn(), focus: vi.fn(),
  };
  const integration = createWorkshopIntegration({ adapter, sessions, reportError: vi.fn() });
  const { component: Body, status: Header } = integration.toolResult;
  const card = (sessionId = record.sessionId, extra: Partial<WorkshopCard> & { bindRequired?: boolean } = {}) => {
    const props = {
      block: { id: 'tool-1' }, store: { getState: () => ({ sessionId }) }, toolOutput: { ...record, ...extra },
    } as unknown as ChatToolResultProps;
    return <>{Header && <Header {...props} />}<Body {...props} /></>;
  };
  return { card, sessions, creations: integration.workshop.allCreations };
}

function fixture(item: WorkshopItem) {
  let poll!: () => void;
  const adapter: WorkshopAdapter = {
    list: vi.fn().mockResolvedValue([item]), act: vi.fn(), get: vi.fn(),
    subscribe: listener => { poll = listener; return vi.fn(); },
  };
  return { ...slots(adapter), adapter, refresh: () => act(async () => { poll(); }) };
}

describe('workshop recovery across views', () => {
  it('does not submit the composer shortcut while an IME is composing, then retries the retained request once', async () => {
    const submit = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    render(<WorkshopComposer workshop={{ onCreate: vi.fn(), onModify: vi.fn(), onSubmit: submit, creations: null }} />);
    const request = screen.getByTestId('workshop-request');
    fireEvent.change(request, { target: { value: '错题复习' } });
    fireEvent.keyDown(request, { key: 'Enter', ctrlKey: true, isComposing: true });
    expect(submit).not.toHaveBeenCalled();
    fireEvent.keyDown(request, { key: 'Enter', ctrlKey: true });
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(request).toHaveValue('错题复习');
    await act(async () => { fireEvent.keyDown(request, { key: 'Enter', metaKey: true }); });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(request).toHaveValue('');
  });

  it.each(['redo', 'reduce'])('follows the proposal created by %s until a later proposal replaces it', async action => {
    const failed = workshopItem({ ...record, state: 'failed', error: 'ENGINE_INCOMPATIBLE' });
    const { card, adapter, refresh } = fixture(failed);
    const newProposal = workshopItem({ ...record, state: 'draft', revision: 5, proposalRevision: 5 });
    vi.mocked(adapter.act).mockResolvedValueOnce({ item: newProposal });
    render(card());
    const button = await screen.findByTestId(action === 'redo' ? 'workshop-error-next' : 'workshop-reduce');
    await act(async () => { fireEvent.click(button); });
    expect(adapter.act).toHaveBeenCalledWith(action, failed);
    expect(screen.getByTestId('workshop-action-start')).toBeEnabled();
    vi.mocked(adapter.list).mockResolvedValue([workshopItem({ ...record, revision: 7, proposalRevision: 6 })]);
    await refresh();
    expect(screen.getByTestId('workshop-superseded')).toBeVisible();
    expect(screen.queryByTestId('workshop-action-stop')).toBeNull();
  });

  it('never reuses a pre-cancel poll when returning to the workshop or reopening the conversation', async () => {
    let current = record;
    const remote: WorkshopRemote = {
      list: vi.fn(async () => [current]), status: vi.fn(async () => current),
      cancel: vi.fn(async () => {
        current = { ...record, state: 'cancelled', revision: 5 };
        return current;
      }),
      bindSession: vi.fn(), create: vi.fn(), install: vi.fn(), revoke: vi.fn(), restore: vi.fn(), export: vi.fn(),
    };
    const adapter = new HostWorkshopAdapter(remote, { list: vi.fn().mockResolvedValue({ plugins: [] }), setEnabled: vi.fn() });
    const { card, creations } = slots(adapter);
    const first = render(card());
    const stop = await screen.findByRole('button', { name: '停下' });
    let release!: () => void;
    vi.mocked(remote.list).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([record]); }));
    const oldRead = adapter.list();
    await act(async () => { fireEvent.click(stop); });
    expect(remote.cancel).toHaveBeenCalledWith('work-a', 4);
    expect(screen.getByTestId('workshop-cancelled')).toBeVisible();
    first.unmount();
    render(<>{creations}{card()}</>);
    await act(async () => { release(); await oldRead; });
    expect(screen.queryAllByRole('button', { name: '停下' })).toHaveLength(0);
    expect(screen.getByTestId('workshop-tool-stage')).toHaveAttribute('data-phase', 'cancelled');
    expect(remote.cancel).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer poll when a delayed action returns the older job revision', async () => {
    const { card, adapter, refresh } = fixture(workshopItem(record));
    let finish!: () => void;
    vi.mocked(adapter.act).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ item: workshopItem({ ...record, revision: 5, state: 'cancelled' }) });
    }));
    render(card());
    fireEvent.click(await screen.findByRole('button', { name: '停下' }));
    vi.mocked(adapter.list).mockResolvedValue([workshopItem({ ...record, revision: 6, state: 'superseded' })]);
    await refresh();
    expect(screen.getByTestId('workshop-superseded')).toBeVisible();
    await act(async () => { finish(); });
    expect(screen.getByTestId('workshop-tool-stage')).toHaveAttribute('data-phase', 'superseded');
  });

  it('keeps changes for one conversation out of the next one even when the record id and revision match', async () => {
    const { card } = fixture(workshopItem({ ...record, state: 'draft', settings: [{ key: 'title', kind: 'text', title: '标题' }] }));
    const view = render(card());
    fireEvent.change(await screen.findByLabelText('标题'), { target: { value: 'in conversation A' } });
    view.rerender(card('chat-b'));
    expect(await screen.findByLabelText('标题')).toHaveValue('');
  });

  it('does not prefill a conversation left before its binding completes', async () => {
    const work = workshopItem({ ...record, state: 'installed', version: '1' });
    const { card, adapter, sessions } = fixture(work);
    let finish!: () => void;
    vi.mocked(adapter.act).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ item: { ...work, sessionId: 'chat-b' } });
    }));
    const view = render(card('chat-b', { bindRequired: true }));
    fireEvent.click(await screen.findByTestId('workshop-bind-here'));
    view.rerender(card('chat-c', { bindRequired: true }));
    await act(async () => { finish(); });
    expect(sessions.prefill).not.toHaveBeenCalled();
    expect(sessions.focus).not.toHaveBeenCalled();
    expect(screen.getByTestId('workshop-bind-here')).toBeEnabled();
  });

  it('does not request focus for a previous chat when an edit prompt finishes late', async () => {
    const { card, sessions } = fixture(workshopItem({ ...record, state: 'installed', version: '1' }));
    let finish!: () => void;
    sessions.prefill.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const view = render(card());
    fireEvent.click(await screen.findByTestId('workshop-modify'));
    view.rerender(card('chat-b'));
    await act(async () => { finish(); });
    expect(sessions.prefill).toHaveBeenCalledWith('chat-a', expect.any(String));
    expect(sessions.focus).not.toHaveBeenCalled();
  });

  it('refreshes stale creation actions on return from offline without waiting for another poll', async () => {
    const { adapter, creations } = fixture(workshopItem(record));
    render(creations);
    await screen.findByRole('button', { name: '停下' });
    vi.mocked(adapter.list).mockResolvedValue([workshopItem({ ...record, state: 'cancelled', revision: 5 })]);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(screen.queryByRole('button', { name: '停下' })).toBeNull();
    expect(adapter.act).not.toHaveBeenCalled();
  });

  it('does not leave a running task in the chat header after it disappears on the host', async () => {
    const { card, adapter, refresh } = fixture(workshopItem(record));
    render(card());
    await screen.findByRole('button', { name: '停下' });
    vi.mocked(adapter.list).mockResolvedValue([]);
    await refresh();
    expect(screen.getByText(/找不到这个作品了/)).toBeVisible();
    expect(screen.queryByTestId('workshop-tool-stage')).toBeNull();
  });

  it('keeps only the latest proposal actionable when a never-installed work is revised', async () => {
    const { card } = fixture(workshopItem({ ...record, revision: 7, proposalRevision: 6 }));
    render(<>{card('chat-a')}{card('chat-b', { proposalRevision: 6 })}</>);
    await waitFor(() => expect(screen.getAllByTestId('workshop-card')).toHaveLength(2));
    expect(screen.getAllByRole('button', { name: '停下' })).toHaveLength(1);
    expect(screen.getByTestId('workshop-superseded')).toBeVisible();
  });
});
