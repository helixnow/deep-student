import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FINDER_HOST_IDS, getFinderStore, resetFinderStoreRegistryForTests } from '@/features/learning-hub/stores/finderStore';
import WorkbenchEventBridge from '@/features/workbench/components/WorkbenchEventBridge';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import { ContextRefsDisplay } from '../../components/ContextRefsDisplay';
import { dispatchContextRefPreview } from '../../utils/contextRefPreview';
import { useChatPageEvents, type UseChatPageEventsDeps } from '../useChatPageEvents';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (path: string) => path }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/features/workbench/hooks/useWorkbenchA11y', () => ({ announceWorkbench: vi.fn() }));

const folder = { id: 'fld_physics', title: 'Physics revised' };
const ref = { typeId: 'folder', resourceId: 'res_physics', hash: 'snapshot-hash', displayName: 'Physics (50/203)' };
const resource = { id: ref.resourceId, type: 'retrieval', hash: ref.hash, sourceId: folder.id };

function page(isSmallScreen = false): UseChatPageEventsDeps {
  return {
    notesContext: null, t: ((key: string) => key) as UseChatPageEventsDeps['t'],
    currentSessionId: 'session-1', isInitialLoading: true, loadSessions: vi.fn(async () => undefined),
    createSession: vi.fn(), createAnalysisSession: vi.fn(), setSessions: vi.fn(), setCurrentSessionId: vi.fn(),
    isSmallScreen, canvasSidebarOpen: false, toggleCanvasSidebar: vi.fn(), setPendingOpenResource: vi.fn(),
    setOpenApp: vi.fn(), setMobileResourcePanelOpen: vi.fn(), toggleRightPanel: vi.fn(), showAttachment: vi.fn(),
    sidebarCollapsed: false, handleSidebarCollapsedChange: vi.fn(),
  };
}

function History({ deps, name = ref.displayName }: { deps: UseChatPageEventsDeps; name?: string }) {
  useChatPageEvents(deps);
  return <ContextRefsDisplay
    contextSnapshot={{ userRefs: [{ ...ref, displayName: name }], retrievalRefs: [] }}
    onPreview={item => dispatchContextRefPreview(item)}
  />;
}

function current(mobile = false) {
  return getFinderStore(mobile ? FINDER_HOST_IDS.canvasMobile : FINDER_HOST_IDS.canvas).getState().currentPath;
}

describe('folder links in chat history', () => {
  beforeEach(() => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'vfs_get_resource') return resource;
      if (cmd === 'dstu_folder_list') return [{ ...folder, id: 'fld_same_title' }, folder];
      if (cmd === 'dstu_folder_get_breadcrumbs') return [{ id: folder.id, name: folder.title }];
      throw new Error(cmd);
    });
  });
  afterEach(() => {
    invoke.mockReset();
    notify.mockReset();
    resetFinderStoreRegistryForTests();
  });

  it('keeps the linked count separate from the path, and never exposes the parent directories', () => {
    const { rerender } = render(<History deps={page()} name="/Users/example/private/Physics (50/203)" />);
    const button = screen.getByRole('button', { name: /Physics \(50\/203\)/ });
    expect(button).not.toHaveAccessibleName(/Users|private/);
    expect(button).toHaveTextContent('Physics');
    expect(screen.getByText('50/203')).toBeVisible();
    rerender(<History deps={page()} name="C:\\private\\Biology" />);
    expect(screen.getByRole('button', { name: /Biology/ })).not.toHaveAccessibleName(/private/);
    rerender(<History deps={page()} name="/Users/example/private/res_hidden (50/203)" />);
    expect(screen.getByRole('button')).toHaveAccessibleName(/\(50\/203\)/);
    expect(screen.getByRole('button')).not.toHaveAccessibleName(/private|res_hidden/);
  });

  it.each([false, true])('opens the live folder in the correct chat library (mobile=%s)', async mobile => {
    const deps = page(mobile);
    render(<History deps={deps} />);
    const card = screen.getByRole('button');
    card.focus();
    await userEvent.setup().keyboard('{Enter}');
    await waitFor(() => expect(current(mobile).folderId).toBe(folder.id));
    expect(current(mobile).breadcrumbs.at(-1)?.name).toBe(folder.title);
    expect(current(!mobile).folderId).toBeNull();
    expect(deps.setOpenApp).toHaveBeenCalledWith(null);
    expect(deps.showAttachment).not.toHaveBeenCalled();
    expect(deps.toggleCanvasSidebar).toHaveBeenCalledTimes(mobile ? 0 : 1);
    expect(deps.setMobileResourcePanelOpen).toHaveBeenCalledTimes(mobile ? 1 : 0);
    expect(invoke).toHaveBeenCalledWith('vfs_get_resource', { resourceId: ref.resourceId });
    expect(notify).not.toHaveBeenCalled();
  });

  it('lets the workbench open Files once without also opening a chat panel', async () => {
    const deps = page();
    const activate = vi.spyOn(workbenchBus, 'activate').mockResolvedValue(true);
    workbenchBus.setEnabled(true);
    try {
      render(<><WorkbenchEventBridge /><History deps={deps} /></>);
      const card = screen.getByRole('button');
      fireEvent.click(card);
      await waitFor(() => expect(activate).toHaveBeenCalledOnce());
      expect(activate).toHaveBeenCalledWith(expect.objectContaining({
        typeId: 'files', action: 'openFolder', payload: { folderId: folder.id },
        fallbackLaunch: expect.objectContaining({ typeId: 'files' }),
      }));
      expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['vfs_get_resource', 'dstu_folder_list']);
      expect(deps.toggleCanvasSidebar).not.toHaveBeenCalled();
      expect(deps.setOpenApp).not.toHaveBeenCalled();

      invoke.mockResolvedValueOnce(resource).mockResolvedValueOnce([]);
      fireEvent.click(card);
      await waitFor(() => expect(notify).toHaveBeenCalledOnce());
      expect(activate).toHaveBeenCalledOnce();
    } finally {
      activate.mockRestore();
      workbenchBus.setEnabled(false);
    }
  });

  it.each([
    'deleted', 'wrong version', 'wrong type', 'wrong id', 'missing', 'no source', 'offline', 'lookup failed',
  ])('keeps the previous panel intact when %s, then permits retry', async failure => {
    const deps = { ...page(), canvasSidebarOpen: true };
    render(<History deps={deps} />);
    switch (failure) {
      case 'wrong version': invoke.mockResolvedValueOnce({ ...resource, hash: 'another-version' }); break;
      case 'wrong type': invoke.mockResolvedValueOnce({ ...resource, type: 'file' }); break;
      case 'wrong id': invoke.mockResolvedValueOnce({ ...resource, id: 'res_other' }); break;
      case 'missing': invoke.mockResolvedValueOnce(null); break;
      case 'no source': invoke.mockResolvedValueOnce({ ...resource, sourceId: null }); break;
      case 'deleted': invoke.mockResolvedValueOnce(resource).mockResolvedValueOnce([{ ...folder, id: 'fld_same_title' }]); break;
      case 'offline': invoke.mockResolvedValueOnce(resource).mockRejectedValueOnce(new Error('disconnected')); break;
      case 'lookup failed': invoke.mockRejectedValueOnce(new Error('cannot read /Users/example/private/db')); break;
    }
    const card = screen.getByRole('button');
    fireEvent.click(card);
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    const failed = failure === 'offline' || failure === 'lookup failed';
    expect(notify).toHaveBeenCalledWith(failed ? 'error' : 'warning',
      failed ? 'dstu:api.folder.getFailed' : 'contextRef.previewFailedDesc',
      'contextRef.previewFailedTitle');
    expect(deps.setOpenApp).not.toHaveBeenCalled();
    expect(current().folderId).toBeNull();
    fireEvent.click(card);
    await waitFor(() => expect(current().folderId).toBe(folder.id));
    expect(deps.toggleCanvasSidebar).not.toHaveBeenCalled();
  });

  async function delayedPreview() {
    let finish!: (folders: typeof folder[]) => void;
    const waiting = new Promise<typeof folder[]>(resolve => { finish = resolve; });
    const deps = page();
    const view = render(<History deps={deps} />);
    invoke.mockResolvedValueOnce(resource).mockImplementationOnce(() => waiting);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('dstu_folder_list', {}));
    return { deps, view, resolve: () => act(async () => { finish([folder]); }) };
  }

  it.each([true, false])('uses the current layout after a delayed lookup (mobile=%s)', async mobile => {
    const { deps, view, resolve } = await delayedPreview();
    view.rerender(<History deps={{ ...deps, isSmallScreen: mobile, canvasSidebarOpen: !mobile }} />);
    await resolve();
    expect(current(mobile).folderId).toBe(folder.id);
    expect(current(!mobile).folderId).toBeNull();
    expect(deps.setMobileResourcePanelOpen).toHaveBeenCalledTimes(mobile ? 1 : 0);
    expect(deps.toggleCanvasSidebar).not.toHaveBeenCalled();
  });

  it.each(['session switch', 'unmount', 'another preview'])('ignores a lookup completed after %s', async change => {
    const { deps, view, resolve } = await delayedPreview();
    if (change === 'session switch') view.rerender(<History deps={{ ...deps, currentSessionId: 'session-2' }} />);
    if (change === 'unmount') view.unmount();
    if (change === 'another preview') {
      window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', { detail: { id: 'note_abc', type: 'note' } }));
      expect(deps.showAttachment).toHaveBeenCalledOnce();
    }
    await resolve();
    expect(current().folderId).toBeNull();
    expect(deps.setOpenApp).not.toHaveBeenCalledWith(null);
    expect(deps.toggleCanvasSidebar).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
