import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../api/mindmapApi';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { MindMapContentView, type MindMapContentViewHandle } from '../MindMapContentView';
import { VersionHistoryPanel } from '../components/toolbar/VersionHistoryPanel';
import { createMindMapStore, getMindMapStoreForResource, MindMapStoreContext, type MindMapStoreApi } from '../store';
import { readDraft, removeDraftFromStorage, removeConflictSnapshot } from '../store/mindmapDraftStorage';
import type { MindMapDocument, VfsMindMap } from '../types';

vi.mock('../api/mindmapApi', () => ({
  getMindMap: vi.fn(), getMindMapContent: vi.fn(), updateMindMap: vi.fn(),
  getMindMapVersions: vi.fn(), restoreMindMapVersion: vi.fn(),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/dstu', () => ({ dstu: { watch: () => () => {} } }));
vi.mock('../components/agent/MindmapAgentSuggestionBar', () => ({ MindmapAgentSuggestionBar: () => null }));
vi.mock('../components/shell/MindMapToolbar', () => ({ MindMapToolbar: () => null }));
vi.mock('../hooks/useMindMapExcerptBridge', () => ({ useMindMapExcerptBridge: () => {} }));
vi.mock('../hooks/useMindMapHandoutSync', () => ({ useMindMapHandoutSync: () => {} }));
vi.mock('../hooks/useMindMapClipboard', () => ({ useMindMapClipboard: () => {} }));
vi.mock('react-i18next', () => {
  const t = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
  return { initReactI18next: { type: '3rdParty', init: vi.fn() }, useTranslation: () => ({ t }) };
});

// Keep the real inline editors and keyboard listeners, without ReactFlow measurement/layout in jsdom.
vi.mock('../views/MindMapView', async () => {
  const { useMindMapStore } = await import('../store');
  const { NodeContent } = await import('../components/mindmap/nodes/NodeContent');
  const { useMindMapKeyboard } = await import('../hooks/useMindMapKeyboard');
  return {
    MindMapView: React.forwardRef(function Canvas() {
      const containerRef = React.useRef<HTMLDivElement>(null);
      useMindMapKeyboard({ containerRef });
      const root = useMindMapStore(s => s.document.root);
      const title = useMindMapStore(s => s.editingNodeId === root.id);
      const note = useMindMapStore(s => s.editingNoteNodeId === root.id);
      return (
        <div ref={containerRef} className="mm-canvas-edit-host">
          <div className="react-flow__node">
            <NodeContent nodeId={root.id} text={root.text} note={root.note} isRoot isEditing={title} isEditingNote={note} />
          </div>
        </div>
      );
    }),
  };
});

const mapId = 'mm_inline_edit';
const metadata = (revision = 1): VfsMindMap => ({
  id: mapId, title: 'Lesson', resourceId: 'res_lesson', isFavorite: false, defaultView: 'mindmap',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: new Date(1767225600000 + revision * 1000).toISOString(),
});
const doc = (text: string): MindMapDocument => ({
  version: '1.0', root: { id: 'root', text, children: [], note: 'Old note' },
  meta: { createdAt: metadata().createdAt },
});
let store: MindMapStoreApi;
const get = () => store.getState();
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(pointer: coarse)' ? window.innerWidth < 1200 :
      query === 'not (min-width: 768px)' && window.innerWidth < 768,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  vi.mocked(api.getMindMap).mockResolvedValue(metadata());
  vi.mocked(api.getMindMapContent).mockResolvedValue(JSON.stringify(doc('Original')));
  vi.mocked(api.updateMindMap).mockResolvedValue(metadata(2));
  vi.mocked(api.getMindMapVersions).mockResolvedValue([{
    mindmapId: mapId, versionId: 'v1', title: 'History', resourceId: 'res1', createdAt: metadata().createdAt,
  }]);
  vi.mocked(api.restoreMindMapVersion).mockResolvedValue(metadata(3));
});
afterEach(() => {
  cleanup();
  store?.getState().destroy();
  removeDraftFromStorage(mapId);
  removeConflictSnapshot(mapId);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openEditor(view: 'outline' | 'mindmap', field: 'text' | 'note' = 'text') {
  const ref = React.createRef<MindMapContentViewHandle>();
  const result = render(<MindMapContentView ref={ref} resourceId={mapId} isActive />);
  await waitFor(() => expect(getMindMapStoreForResource(mapId)?.getState().mindmapId).toBe(mapId));
  store = getMindMapStoreForResource(mapId)!;
  if (view === 'outline') {
    act(() => ref.current!.switchView('outline'));
    if (field === 'note' || !result.container.querySelector('textarea[data-mm-outline-input]')) {
      fireEvent.click(result.container.querySelector(field === 'text' ? '[data-outline-flyweight]' : '.node-note')!);
    }
  } else {
    act(() => field === 'text' ? get().setEditingNodeId('root') : get().setEditingNoteNodeId('root'));
  }
  const input = result.container.querySelector<HTMLTextAreaElement>(
    field === 'note' ? 'textarea:not([data-mm-outline-input])' : 'textarea',
  )!;
  await waitFor(() => expect(input).toHaveFocus());
  expect(input).toHaveAccessibleName();
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: '最后一行中文' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
  fireEvent.compositionEnd(input);
  return { ...result, ref, input };
}

describe.each(['mindmap', 'outline'] as const)('%s inline persistence', view => {
  it.each([
    ['text', 360, 780], ['note', 430, 932], ['text', 844, 390], ['note', 1280, 800],
  ] as const)('flushes the focused %s at %i × %i on pagehide and reopens after an offline save', async (field, width, height) => {
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', height);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.updateMindMap).mockRejectedValueOnce(new Error('Offline'));
    const { unmount, input, container } = await openEditor(view, field);
    if (width === 1280) container.style.width = '640px';
    const text = '最后一行中文 ' + 'a very long bilingual lesson title 中英混排 '.repeat(16).trim();
    fireEvent.change(input, { target: { value: text } });
    await act(async () => { fireEvent(window, new Event('pagehide')); });
    expect(readDraft(mapId)?.document.root[field]).toBe(text);
    expect(api.updateMindMap).toHaveBeenCalledTimes(1);
    unmount();
    get().destroy();
    store = createMindMapStore();
    await get().loadMindMap(mapId);
    expect(get().document.root[field]).toBe(text);
    expect(get().isDirty).toBe(true);
  });

  it('saves the live input on Ctrl+S, then preserves the next edit on immediate resource replacement', async () => {
    const { input, rerender } = await openEditor(view);
    await act(async () => { fireEvent.keyDown(input, { key: 's', ctrlKey: true }); });
    expect(api.updateMindMap).toHaveBeenCalledWith(mapId, expect.objectContaining({
      content: expect.stringContaining('最后一行中文'),
    }));
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: '下一次编辑' } });
    vi.mocked(api.getMindMap).mockResolvedValueOnce({ ...metadata(), id: 'mm_next' });
    await act(async () => { rerender(<MindMapContentView resourceId="mm_next" isActive />); });
    expect(readDraft(mapId)?.document.root.text).toBe('下一次编辑');
    expect(getMindMapStoreForResource('mm_next')?.getState().document.root.text).toBe('Original');
  });

  it('does not revive a discarded editor on unmount', async () => {
    const { ref, unmount } = await openEditor(view);
    act(() => ref.current!.discardDraft());
    unmount();
    expect(readDraft(mapId)).toBeNull();
    expect(api.updateMindMap).not.toHaveBeenCalled();
    expect(get().document.root.text).toBe('Original');
  });

  it('queues the newest input when the tab becomes hidden during a save', async () => {
    const { input } = await openEditor(view);
    let finish!: (value: VfsMindMap) => void;
    vi.mocked(api.updateMindMap)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(metadata(3));
    fireEvent.keyDown(input, { key: 's', ctrlKey: true });
    fireEvent.change(input, { target: { value: '切后台前又写了一句' } });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    expect(readDraft(mapId)?.document.root.text).toBe('切后台前又写了一句');
    expect(api.updateMindMap).toHaveBeenCalledTimes(1);
    await act(async () => finish(metadata(2)));
    expect(api.updateMindMap).toHaveBeenCalledTimes(2);
    expect(api.updateMindMap).toHaveBeenLastCalledWith(mapId, expect.objectContaining({
      content: expect.stringContaining('切后台前又写了一句'),
      expectedUpdatedAt: metadata(2).updatedAt, versionSource: 'auto',
    }));
    expect(get().isDirty).toBe(false);
    expect(readDraft(mapId)).toBeNull();
  });

  it('keeps the restored document after toolbar undo, a draft flush and redo', async () => {
    const { input } = await openEditor(view);
    await act(async () => { fireEvent.keyDown(input, { key: 's', metaKey: true }); });
    act(() => get().undo());
    expect(get().document.root.text).toBe('Original');
    act(() => get().saveDraftSync());
    expect(readDraft(mapId)?.document.root.text).toBe('Original');
    act(() => get().redo());
    expect(get().document.root.text).toBe('最后一行中文');
  });

  it('commits once on a fast round trip between views and leaves other panes alone', async () => {
    const { ref, container } = await openEditor(view);
    const other = view === 'mindmap' ? 'outline' : 'mindmap';
    act(() => ref.current!.switchView(other));
    expect(get()._documentVersion).toBe(1);
    expect(get().document.root.text).toBe('最后一行中文');
    const sibling = document.createElement('textarea');
    container.parentElement!.appendChild(sibling);
    sibling.focus();
    act(() => ref.current!.switchView(view));
    expect(sibling).toHaveFocus();
    expect(get()._documentVersion).toBe(1);
    sibling.remove();
  });

  it('retains a focused draft across host callback changes and tab deactivation', async () => {
    const { rerender, input } = await openEditor(view);
    const onReady = vi.fn();
    await act(async () => {
      rerender(<MindMapContentView resourceId={mapId} onReady={onReady} isActive />);
    });
    expect(api.getMindMap).toHaveBeenCalledTimes(1);
    expect(input).toHaveFocus();
    rerender(<MindMapContentView resourceId={mapId} onReady={onReady} isActive={false} />);
    expect(readDraft(mapId)?.document.root.text).toBe('最后一行中文');
  });

  it.each(['text', 'note'] as const)('replaces the same root id and restores the live %s on undo', async field => {
    await openEditor(view, field);
    act(() => {
      get().setDocument(doc('Imported'));
      get().saveDraftSync();
    });
    expect(readDraft(mapId)?.document.root).toMatchObject({ text: 'Imported', note: 'Old note' });
    act(() => get().undo());
    expect(get().document.root[field]).toBe('最后一行中文');
  });
});

async function openHistory() {
  store = createMindMapStore();
  await get().loadMindMap(mapId);
  const onClose = vi.fn();
  const result = render(
    <MindMapStoreContext.Provider value={store}>
      <VersionHistoryPanel mindmapId={mapId} onClose={onClose} />
    </MindMapStoreContext.Provider>,
  );
  fireEvent.click(await screen.findByText('mindmap:versions.restore'));
  const confirm = () => fireEvent.click(screen.getByText('mindmap:versions.restoreConfirm'));
  return { ...result, onClose, confirm };
}

describe('version history persistence', () => {
  it('saves the current document once and reloads a confirmed version', async () => {
    const { confirm, onClose } = await openHistory();
    get().updateNode('root', { text: 'Before' });
    vi.mocked(api.getMindMap).mockResolvedValueOnce(metadata(3));
    vi.mocked(api.getMindMapContent).mockResolvedValueOnce(JSON.stringify(doc('History')));
    await act(async () => { confirm(); });
    expect(api.updateMindMap).toHaveBeenCalledTimes(1);
    expect(api.restoreMindMapVersion).toHaveBeenCalledWith('v1');
    expect(get().document.root.text).toBe('History');
    expect(get().isDirty).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not start a restore after its panel closed during the prerequisite save', async () => {
    const { confirm, unmount } = await openHistory();
    get().updateNode('root', { text: 'Before' });
    let finish!: (value: VfsMindMap) => void;
    vi.mocked(api.updateMindMap).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    confirm();
    unmount();
    await act(async () => finish(metadata(2)));
    expect(api.restoreMindMapVersion).not.toHaveBeenCalled();
  });
  it('stops before restore when a new change arrived during the prerequisite save', async () => {
    const { confirm, onClose } = await openHistory();
    get().updateNode('root', { text: 'Before' });
    let finish!: (value: VfsMindMap) => void;
    vi.mocked(api.updateMindMap).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    confirm();
    get().updateNode('root', { text: 'While saving' });
    await act(async () => finish(metadata(2)));
    expect(api.restoreMindMapVersion).not.toHaveBeenCalled();
    expect(get().document.root.text).toBe('While saving');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('preserves edits made while the restored version is being fetched', async () => {
    const { confirm, onClose } = await openHistory();
    let finish!: (value: VfsMindMap) => void;
    vi.mocked(api.getMindMap).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    vi.mocked(api.getMindMapContent).mockResolvedValueOnce(JSON.stringify(doc('History')));
    await act(async () => { confirm(); });
    get().updateNode('root', { text: 'While loading history' });
    await act(async () => finish(metadata(3)));
    expect(get().document.root.text).toBe('While loading history');
    expect(get().isDirty).toBe(true);
    expect(get().canUndo()).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(showGlobalNotification).not.toHaveBeenCalledWith('success', expect.anything());
  });
});
