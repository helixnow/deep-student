import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as tauriCore from '@tauri-apps/api/core';
import { dstu, type DstuNode } from '@/dstu';
import { addTypedEventListener } from '@/events';
import { sessionManager } from '@/features/chat';
import {
  peekPendingChatNavigation,
  requestChatSessionNavigation,
  resetChatNavigationHandshakeForTest,
} from '@/shared/pendingChatNavigation';
import {
  applyStudyFlowStagePreset,
  getStagePresetState,
  mapStudySpacePresetToStagePreset,
  resetStagePresetStoreForTests,
} from '../stagePresets';
import { resetWorkspaceRegistryForTests } from '../../apps/notes/workspaceRegistry';
import { tilingPairKey } from '../tiling';
import { handleStudySpaceChanged, saveSpaceWorkbenchEntry } from '../spaceSnapshots';
import { workbenchBus } from '../workbenchBus';
import { resetWindowStoreForTests, useWindowStore } from '../windowStore';
import { makeWin, registerTestApp } from './testUtils';

function registerStageApps(): void {
  registerTestApp('files', { instanceMode: 'single' });
  registerTestApp('file-preview', { instanceMode: 'multi' });
  registerTestApp('textbook', { instanceMode: 'multi' });
  registerTestApp('media', { instanceMode: 'single' });
  registerTestApp('notes', { instanceMode: 'single' });
  registerTestApp('chat', { instanceMode: 'single' });
  registerTestApp('flashcards', { instanceMode: 'single' });
  registerTestApp('exam', { instanceMode: 'single' });
  registerTestApp('todo', { instanceMode: 'single' });
}

beforeEach(() => {
  registerStageApps();
  localStorage.clear();
  workbenchBus.setEnabled(false);
  resetWindowStoreForTests({ w: 1600, h: 900 });
  resetStagePresetStoreForTests();
});

afterEach(() => {
  workbenchBus.setEnabled(false);
  resetChatNavigationHandshakeForTest();
  resetWorkspaceRegistryForTests();
  vi.restoreAllMocks();
});

describe('mapStudySpacePresetToStagePreset', () => {
  it('maps StudySpace WorkbenchLayoutPreset values to StudyFlowStagePresetId', () => {
    expect(mapStudySpacePresetToStagePreset('split_reader_chat')).toBe('deep-reading-map');
    expect(mapStudySpacePresetToStagePreset('split_notes_chat')).toBe('note-cocreation');
    expect(mapStudySpacePresetToStagePreset('chat_focus')).toBe('note-cocreation');
    expect(mapStudySpacePresetToStagePreset('practice_review')).toBe('practice-correction');
    expect(mapStudySpacePresetToStagePreset('freeform_desktop')).toBe('freeform-desktop');
    expect(mapStudySpacePresetToStagePreset(undefined)).toBe('freeform-desktop');
  });
});

describe('applyStudyFlowStagePreset', () => {
  function trackStageEvents() {
    const events: Array<[string, unknown]> = [];
    for (const type of [
      'workbench:hydrate-notes-stage', 'workbench:prefer-mindmap-tab',
      'workbench:hydrate-recent-resource', 'qbank:control',
    ]) {
      onTestFinished(addTypedEventListener(type, (detail) => { events.push([type, detail]); }));
    }
    return events;
  }

  function holdRecentNotes() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(dstu, 'list').mockImplementation(async (_path, opts) => {
      if (opts?.typeFilter === 'note') await gate;
      return { ok: true, value: [] };
    });
    vi.spyOn(tauriCore, 'invoke').mockResolvedValue([]);
    return release;
  }

  it.each(['deep-reading-map', 'note-cocreation', 'practice-correction'] as const)(
    'does not apply a delayed %s after the user returns to freeform',
    async (preset) => {
      workbenchBus.setEnabled(true);
      const release = holdRecentNotes();
      const store = useWindowStore.getState;
      const draft = store().openWindow({ typeId: 'todo', payload: { draft: '未完成' } });
      const events = trackStageEvents();
      const pending = applyStudyFlowStagePreset(preset, { defaultDeckId: 'deck' });
      await applyStudyFlowStagePreset('freeform-desktop');
      release();
      await pending;
      expect(getStagePresetState().activeStagePreset).toBe('freeform-desktop');
      expect(Object.keys(store().windows)).toEqual([draft]);
      expect(store().focusStack).toEqual([draft]);
      expect(store().launchPayloads[draft]).toEqual({ draft: '未完成' });
      expect(events).toEqual([]);
    },
  );

  it('does not split around a reader closed while loading its companion', async () => {
    const release = holdRecentNotes();
    const store = useWindowStore.getState;
    const other = store().openWindow({ typeId: 'todo' });
    const reader = store().openWindow({ typeId: 'file-preview', instanceKey: 'old' });
    const pending = applyStudyFlowStagePreset('deep-reading-map');
    store().closeWindow(reader);
    release();
    await pending;
    expect(store().focusStack).toEqual([other]);
    expect(store().tilingRatios).toEqual({});
    expect(getStagePresetState().activeStagePreset).toBe('freeform-desktop');
  });

  it('keeps the approved close of an unrelated window during a layout change', async () => {
    const store = useWindowStore.getState;
    const closing = store().openWindow({ typeId: 'todo' });
    store().openWindow({ typeId: 'file-preview', instanceKey: 'a' });
    store().openWindow({ typeId: 'notes' });
    store().setWindowTransient(closing, 'closing');
    await applyStudyFlowStagePreset('deep-reading-map');
    expect(store().transientPhases?.[closing]).toBe('closing');
    expect(store().windows[closing].minimized).toBe(false);
  });

  it('does not lose a pending split when a task is projected in the background', async () => {
    const release = holdRecentNotes();
    const store = useWindowStore.getState;
    workbenchBus.setEnabled(true);
    const reader = store().openWindow({ typeId: 'file-preview', instanceKey: 'reading' });
    const pending = applyStudyFlowStagePreset('deep-reading-map');
    const projection = { typeId: 'todo', instanceKey: 'task', title: 'Background', background: true };
    const task = workbenchBus.project(projection)!;
    expect(store().focusStack.at(-1)).toBe(reader);
    release();
    const result = await pending;
    expect(result.leftWindowId).toBe(reader);
    expect(store().windows[reader].displayMode).toBe('tiled-left');
    expect(workbenchBus.project(projection)).toBe(task);
    expect(store().windows[task].minimized).toBe(true);
  });

  it('does not revive the selected notes host while its approved close is animating', async () => {
    const store = useWindowStore.getState;
    const reader = store().openWindow({ typeId: 'file-preview', instanceKey: 'reading' });
    const closing = store().openWindow({ typeId: 'notes' });
    store().setWindowTransient(closing, 'closing');
    const result = await applyStudyFlowStagePreset('deep-reading-map');
    expect(store().transientPhases?.[closing]).toBe('closing');
    expect(result.cancelled).toBe(true);
    expect(store().windows[reader].displayMode).toBe('floating');
  });

  it('honors an explicit foreground change during lookup', async () => {
    const release = holdRecentNotes();
    const store = useWindowStore.getState;
    const draft = store().openWindow({ typeId: 'todo' });
    store().openWindow({ typeId: 'file-preview', instanceKey: 'reading' });
    const pending = applyStudyFlowStagePreset('deep-reading-map');
    store().focusWindow(draft);
    release();
    expect((await pending).cancelled).toBe(true);
    expect(store().focusStack.at(-1)).toBe(draft);
    expect(store().windows[draft].minimized).toBe(false);
  });

  it('falls back to the latest non-agent chat if the active session is unavailable', async () => {
    useWindowStore.getState().openWindow({ typeId: 'notes' });
    vi.spyOn(sessionManager, 'getCurrentSessionId').mockImplementation(() => {
      throw new Error('offline');
    });
    vi.spyOn(tauriCore, 'invoke').mockImplementation(async (cmd, args) => {
      if (cmd !== 'chat_v2_list_sessions') return [];
      return args && 'groupId' in args && args.groupId === '*'
        ? [
            { id: 'grouped', updatedAt: '2026-01-02' },
            { id: 'agent', mode: 'agent', updatedAt: '2026-01-03' },
          ]
        : [{ id: 'older', updatedAt: '2026-01-01' }];
    });

    const result = await applyStudyFlowStagePreset('note-cocreation');
    expect(useWindowStore.getState().windows[result.rightWindowId!].instanceKey).toBe('grouped');
  });

  it('keeps the in-flight navigation of an open chat host when tiling it', async () => {
    const store = useWindowStore.getState;
    store().openWindow({ typeId: 'notes' });
    const chat = store().openWindow({ typeId: 'chat' });
    vi.spyOn(sessionManager, 'getCurrentSessionId').mockReturnValue('previous-session');
    requestChatSessionNavigation('selected-session');
    const result = await applyStudyFlowStagePreset('note-cocreation');
    expect(result.rightWindowId).toBe(chat);
    expect(peekPendingChatNavigation()).toMatchObject({ sessionId: 'selected-session' });
  });

  it('ignores previous-space results when a saved layout has already been restored', async () => {
    const release = holdRecentNotes();
    const spaceId = 'saved-layout';
    await saveSpaceWorkbenchEntry({
      spaceKey: spaceId, activeStagePreset: 'freeform-desktop',
      snapshot: {
        version: 1, windows: [makeWin({ id: 'target', typeId: 'todo' })],
        dockPinned: [], tilingRatios: {},
      },
    });
    const pending = applyStudyFlowStagePreset('note-cocreation');
    await handleStudySpaceChanged({
      spaceId, memoryScope: 'space_and_global', rootFolderId: null,
      defaultDeckId: null, targetRetention: 0.9, workbenchLayoutPreset: 'freeform_desktop',
    });
    release();
    await pending;
    expect(Object.keys(useWindowStore.getState().windows)).toEqual(['target']);
    expect(useWindowStore.getState().focusStack).toEqual(['target']);
    expect(getStagePresetState().activeStagePreset).toBe('freeform-desktop');
  });

  it('compares the two most recent open documents without creating empty notes or restoring chat', async () => {
    const store = useWindowStore.getState;
    const chat = store().openWindow({ typeId: 'chat' });
    const slides = store().openWindow({ typeId: 'file-preview', instanceKey: 'slides' });
    const old = store().openWindow({ typeId: 'textbook', instanceKey: 'old' });
    store().minimizeWindow(old, true);
    const sheet = store().openWindow({ typeId: 'file-preview', instanceKey: 'sheet' });
    const result = await applyStudyFlowStagePreset('deep-reading-map');
    expect(result).toMatchObject({ leftWindowId: sheet, rightWindowId: slides, sidecar: null });
    expect(store().windows[chat].minimized).toBe(true);
    expect(store().windows[old].minimized).toBe(true);
    expect(Object.keys(store().windows)).toHaveLength(4);
    store().setTilingRatio(tilingPairKey(sheet, slides), 0.53);
    store().focusWindow(slides);
    const reselected = await applyStudyFlowStagePreset('deep-reading-map');
    expect(reselected).toMatchObject({ leftWindowId: sheet, rightWindowId: slides, splitRatio: 0.53 });
  });

  it('keeps a selected notes workspace when two other documents are open', async () => {
    const store = useWindowStore.getState;
    store().openWindow({ typeId: 'file-preview', instanceKey: 'slides' });
    const sheet = store().openWindow({ typeId: 'file-preview', instanceKey: 'sheet' });
    const notes = store().openWindow({ typeId: 'notes' });
    const result = await applyStudyFlowStagePreset('deep-reading-map');
    expect(result).toMatchObject({ leftWindowId: sheet, rightWindowId: notes });
  });

  it('disables dual-reader without orphan tiles, tab loss, stale ratios or replacing Reader A after focusing Reader B', async () => {
    const readerA = useWindowStore.getState().openWindow({ typeId: 'file-preview', instanceKey: 'a' });
    const readerB = useWindowStore.getState().openWindow({ typeId: 'file-preview', instanceKey: 'b' });
    useWindowStore.getState().focusWindow(readerA);
    const dual = await applyStudyFlowStagePreset('deep-reading-map', { sidecar: 'dual_reader' });
    expect(dual.leftWindowId).toBe(readerA);
    expect(dual.sidecarWindowId).toBe(readerB);
    useWindowStore.getState().focusWindow(readerB);
    const pair = await applyStudyFlowStagePreset('deep-reading-map', { sidecar: null });
    expect(pair.leftWindowId).toBe(readerA);
    const { windows, tilingRatios } = useWindowStore.getState();
    expect(windows[readerA].displayMode).toBe('tiled-left');
    expect(windows[pair.rightWindowId!].displayMode).toBe('tiled-right');
    expect(windows[readerB]).toMatchObject({ minimized: true, displayMode: 'floating', instanceKey: 'b' });
    expect(Object.keys(windows)).toHaveLength(3);
    expect(tilingRatios['h-left']).toBeUndefined();
    expect(tilingRatios[tilingPairKey(readerA, pair.rightWindowId!)]).toBe(0.48);
    expect(Object.values(windows).some((win) => win.displayMode === 'tiled-bl')).toBe(false);
  });
  it('preserves reader/notes hosts and payloads across reading -> review -> reading without stealing the active tab', async () => {
    const reader = useWindowStore.getState().openWindow({ typeId: 'file-preview', instanceKey: 'active-document', payload: { activeTab: 'chapter-3' } });
    const notes = useWindowStore.getState().openWindow({ typeId: 'notes', payload: { activeTab: 'my-map' } });
    const preferMindmap = vi.fn();
    const dispose = addTypedEventListener('workbench:prefer-mindmap-tab', preferMindmap);
    try {
      await applyStudyFlowStagePreset('deep-reading-map');
      await applyStudyFlowStagePreset('practice-correction');
      const result = await applyStudyFlowStagePreset('deep-reading-map');
      expect(result.leftWindowId).toBe(reader);
      expect(result.rightWindowId).toBe(notes);
      expect(useWindowStore.getState().launchPayloads[reader]).toEqual({ activeTab: 'chapter-3' });
      expect(useWindowStore.getState().launchPayloads[notes]).toEqual({ activeTab: 'my-map' });
      expect(Object.values(useWindowStore.getState().windows).filter((w) => w.typeId === 'notes')).toHaveLength(1);
      expect(preferMindmap).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it('deep-reading-map reuses open Reader + Notes at 0.48 split and minimizes unrelated windows without closing them', async () => {
    const store = useWindowStore.getState();
    const floatingDraftId = store.openWindow({
      typeId: 'todo',
      title: 'Unsaved Todo Draft',
      initialFrame: { x: 120, y: 90, w: 460, h: 360 },
    });
    const pdfWinId = store.openWindow({
      typeId: 'file-preview',
      instanceKey: 'pdf_math_101',
      title: '线性代数讲义.pdf',
      initialFrame: { x: 60, y: 50, w: 720, h: 600 },
    });

    const preferEvents: Array<{ rootFolderId: string | null }> = [];
    const dispose = addTypedEventListener<{ rootFolderId: string | null }>(
      'workbench:prefer-mindmap-tab', (detail) => { preferEvents.push(detail); },
    );

    try {
      const result = await applyStudyFlowStagePreset('deep-reading-map', {
        spaceId: 'space_math',
        rootFolderId: 'fld_math',
      });

      const after = useWindowStore.getState();
      expect(result.presetId).toBe('deep-reading-map');
      expect(result.leftWindowId).toBe(pdfWinId);
      expect(result.rightWindowId).toBeTruthy();
      expect(after.windows[pdfWinId].displayMode).toBe('tiled-left');
      expect(after.windows[result.rightWindowId!].typeId).toBe('notes');
      expect(after.windows[result.rightWindowId!].displayMode).toBe('tiled-right');
      expect(
        after.tilingRatios[tilingPairKey(pdfWinId, result.rightWindowId!)],
      ).toBe(0.48);
      expect(after.tilingRatios['v']).toBe(0.48);
      expect(after.focusStack.at(-1)).toBe(result.rightWindowId);

      // Unrelated floating window is minimized, NEVER closed
      expect(after.windows[floatingDraftId]).toBeDefined();
      expect(after.windows[floatingDraftId].minimized).toBe(true);
      expect(preferEvents).toEqual([{ rootFolderId: 'fld_math' }]);
      expect(getStagePresetState()).toEqual({
        activeStagePreset: 'deep-reading-map',
        sidecarMode: null,
      });
    } finally {
      dispose();
    }
  });

  it('deep-reading-map opens files navigated to rootFolderId when no Reader window is open', async () => {
    workbenchBus.setEnabled(true);
    const activateSpy = vi.spyOn(workbenchBus, 'activate').mockResolvedValue(true);

    const result = await applyStudyFlowStagePreset('deep-reading-map', {
      spaceId: 'space_bio',
      rootFolderId: 'fld_bio_root',
    });

    const after = useWindowStore.getState();
    expect(after.windows[result.leftWindowId!].typeId).toBe('files');
    expect(after.windows[result.leftWindowId!].displayMode).toBe('tiled-left');
    expect(after.windows[result.rightWindowId!].typeId).toBe('notes');
    expect(after.windows[result.rightWindowId!].displayMode).toBe('tiled-right');
    expect(activateSpy).toHaveBeenCalledWith({
      typeId: 'files',
      instanceKey: '',
      action: 'openFolder',
      payload: { folderId: 'fld_bio_root' },
    });
  });

  it('supports 3-pane sidecar arrangement (tiled-left + tiled-tr + tiled-br) in deep-reading-map', async () => {
    const pdfWinId = useWindowStore.getState().openWindow({
      typeId: 'textbook',
      instanceKey: 'tb_1',
    });

    const result = await applyStudyFlowStagePreset('deep-reading-map', {
      sidecar: 'chat',
    });

    const after = useWindowStore.getState();
    expect(result.leftWindowId).toBe(pdfWinId);
    expect(after.windows[result.leftWindowId!].displayMode).toBe('tiled-left');
    expect(after.windows[result.rightWindowId!].typeId).toBe('notes');
    expect(after.windows[result.rightWindowId!].displayMode).toBe('tiled-tr');
    expect(after.windows[result.sidecarWindowId!].typeId).toBe('chat');
    expect(after.windows[result.sidecarWindowId!].displayMode).toBe('tiled-br');
    expect(after.tilingRatios['v']).toBe(0.48);
    expect(after.tilingRatios['h-right']).toBe(0.58);
    expect(after.focusStack.at(-1)).toBe(result.rightWindowId);
    expect(getStagePresetState()).toEqual({
      activeStagePreset: 'deep-reading-map',
      sidecarMode: 'chat',
    });
  });

  it('keeps the active media lesson visible beside notes while toggling the sidecar', async () => {
    const store = useWindowStore.getState;
    const player = store().openWindow({ typeId: 'media', payload: { resourceId: 'lesson' } });
    const pair = await applyStudyFlowStagePreset('note-cocreation');
    expect(pair.rightWindowId).toBe(player);
    expect(store().windows[player]).toMatchObject({ displayMode: 'tiled-right', minimized: false });
    expect(store().windows[pair.leftWindowId!].typeId).toBe('notes');
    expect(Object.keys(store().windows)).toHaveLength(2);
    store().focusWindow(pair.leftWindowId!);
    const triple = await applyStudyFlowStagePreset('note-cocreation', { sidecar: 'flashcards' });
    expect(triple.rightWindowId).toBe(player);
    expect(store().windows[player]).toMatchObject({ displayMode: 'tiled-tr', minimized: false });
    store().focusWindow(triple.sidecarWindowId!);
    const restored = await applyStudyFlowStagePreset('note-cocreation', { sidecar: null });
    expect(restored.rightWindowId).toBe(player);
    expect(store().launchPayloads[player]).toEqual({ resourceId: 'lesson' });

    const chat = store().openWindow({ typeId: 'chat' });
    const chatPair = await applyStudyFlowStagePreset('note-cocreation');
    expect(chatPair.rightWindowId).toBe(chat);
    expect(store().windows[player].minimized).toBe(true);
  });

  it('note-cocreation tiles notes (0.52) + chat (0.48) and practice-correction tiles flashcards/exam + companion', async () => {
    const noteRes = await applyStudyFlowStagePreset('note-cocreation');
    let state = useWindowStore.getState();
    expect(state.windows[noteRes.leftWindowId!].typeId).toBe('notes');
    expect(state.windows[noteRes.leftWindowId!].displayMode).toBe('tiled-left');
    expect(state.windows[noteRes.rightWindowId!].typeId).toBe('chat');
    expect(state.windows[noteRes.rightWindowId!].displayMode).toBe('tiled-right');
    expect(
      state.tilingRatios[tilingPairKey(noteRes.leftWindowId!, noteRes.rightWindowId!)],
    ).toBe(0.52);

    // Since both notes and chat are now open, practice-correction arranges 3-pane flashcards + notes + chat!
    const practiceRes = await applyStudyFlowStagePreset('practice-correction', {
      defaultDeckId: 'deck_calculus',
    });
    state = useWindowStore.getState();
    expect(state.windows[practiceRes.leftWindowId!].typeId).toBe('flashcards');
    expect(state.windows[practiceRes.leftWindowId!].displayMode).toBe('tiled-left');
    expect(state.launchPayloads[practiceRes.leftWindowId!]).toEqual({
      deckId: 'deck_calculus',
    });
    expect(state.windows[practiceRes.rightWindowId!].typeId).toBe('notes');
    expect(state.windows[practiceRes.rightWindowId!].displayMode).toBe('tiled-tr');
    expect(state.windows[practiceRes.sidecarWindowId!].typeId).toBe('chat');
    expect(state.windows[practiceRes.sidecarWindowId!].displayMode).toBe('tiled-br');
    expect(state.tilingRatios['v']).toBe(0.5);
    expect(state.tilingRatios['h-right']).toBe(0.55);
    // S4-11: 刷题订正必须把闪卡/试卷主练窗带入前台，而非让右侧辅助窗抢焦
    expect(state.focusStack[state.focusStack.length - 1]).toBe(practiceRes.leftWindowId);
  });

  it('freeform-desktop transitions all tiled-* windows back to floating and restores original restoreFrames', async () => {
    const store = useWindowStore.getState();
    const notesFrame = { x: 140, y: 110, w: 620, h: 480 };
    const chatFrame = { x: 820, y: 150, w: 540, h: 460 };
    const notesId = store.openWindow({
      typeId: 'notes',
      initialFrame: notesFrame,
    });
    const chatId = store.openWindow({
      typeId: 'chat',
      initialFrame: chatFrame,
    });

    await applyStudyFlowStagePreset('note-cocreation');
    expect(useWindowStore.getState().windows[notesId].displayMode).toBe('tiled-left');
    expect(useWindowStore.getState().windows[chatId].displayMode).toBe('tiled-right');
    expect(useWindowStore.getState().windows[notesId].restoreFrame).toEqual(notesFrame);

    await applyStudyFlowStagePreset('freeform-desktop');
    const restored = useWindowStore.getState();
    expect(restored.windows[notesId].displayMode).toBe('floating');
    expect(restored.windows[notesId].frame).toEqual(notesFrame);
    expect(restored.windows[notesId].restoreFrame).toBeNull();
    expect(restored.windows[chatId].displayMode).toBe('floating');
    expect(restored.windows[chatId].frame).toEqual(chatFrame);
    expect(restored.windows[chatId].restoreFrame).toBeNull();
    expect(getStagePresetState().activeStagePreset).toBe('freeform-desktop');
  });

  it('S4-11: hydrates recent reader/mindmap, note/chat session, and exam/mistake-note/chat across the 3 study presets when materials exist', async () => {
    const textbookNode: DstuNode = {
      id: 'tb_linear_1',
      sourceId: 'tb_linear_1',
      path: '/tb_linear_1',
      name: '线性代数教材.pdf',
      type: 'textbook',
      createdAt: 100,
      updatedAt: 500,
    };
    const mindmapNode: DstuNode = {
      id: 'mm_linear_1',
      sourceId: 'mm_linear_1',
      path: '/mm_linear_1',
      name: '特征值知识导图',
      type: 'mindmap',
      createdAt: 100,
      updatedAt: 600,
    };
    const mistakeNoteNode: DstuNode = {
      id: 'note_mistake_1',
      sourceId: 'note_mistake_1',
      path: '/note_mistake_1',
      name: '高数错题订正总结',
      type: 'note',
      createdAt: 100,
      updatedAt: 550,
    };
    const examNode: DstuNode = {
      id: 'exam_midterm_1',
      sourceId: 'exam_midterm_1',
      path: '/exam_midterm_1',
      name: '期中模拟卷',
      type: 'exam',
      createdAt: 100,
      updatedAt: 700,
    };

    vi.spyOn(dstu, 'list').mockImplementation((async (_path, opts) => {
      switch (opts?.typeFilter) {
        case 'textbook':
          return { ok: true, value: [textbookNode] };
        case 'mindmap':
          return { ok: true, value: [mindmapNode] };
        case 'note':
          return { ok: true, value: [mistakeNoteNode] };
        case 'exam':
          return { ok: true, value: [examNode] };
        default:
          return { ok: true, value: [] };
      }
    }) as typeof dstu.list);
    vi.spyOn(sessionManager, 'getCurrentSessionId').mockReturnValue('sess_study_active');
    vi.spyOn(tauriCore, 'invoke').mockImplementation(async (cmd: string) => {
      if (cmd === 'review_plan_get_due_with_filter') {
        return { plans: [{ exam_id: 'exam_midterm_1' }], total: 1, has_more: false };
      }
      return [];
    });

    const events = trackStageEvents();
    // 1. 精读导图 -> binds recent textbook reader + recent mindmap
    const readRes = await applyStudyFlowStagePreset('deep-reading-map');
    let state = useWindowStore.getState();
    expect(state.windows[readRes.leftWindowId!].typeId).toBe('file-preview');
    expect(state.windows[readRes.leftWindowId!].instanceKey).toBe('tb_linear_1');
    expect(state.windows[readRes.rightWindowId!].typeId).toBe('notes');
    expect(state.launchPayloads[readRes.rightWindowId!]).toEqual({
      resourceType: 'mindmap',
      resourceId: 'mm_linear_1',
      title: '特征值知识导图',
    });

    expect(events.splice(0)).toEqual([
      ['workbench:prefer-mindmap-tab', { rootFolderId: null }],
    ]);

    await applyStudyFlowStagePreset('deep-reading-map', { rootFolderId: 'fld_math' });
    expect(events.splice(0)).toStrictEqual([
      ['workbench:hydrate-notes-stage', {
        preferredType: 'mindmap', rootFolderId: 'fld_math', preferCorrectionNotes: false,
      }],
    ]);

    // 2. 笔记共创 (clean desktop) -> binds recent note + recent active chat session
    resetWindowStoreForTests({ w: 1600, h: 900 });
    const cocreateRes = await applyStudyFlowStagePreset('note-cocreation');
    state = useWindowStore.getState();
    expect(state.windows[cocreateRes.leftWindowId!].typeId).toBe('notes');
    expect(state.launchPayloads[cocreateRes.leftWindowId!]).toEqual({
      resourceType: 'note',
      resourceId: 'note_mistake_1',
      title: '高数错题订正总结',
    });
    expect(state.windows[cocreateRes.rightWindowId!].typeId).toBe('chat');
    expect(state.windows[cocreateRes.rightWindowId!].instanceKey).toBe('sess_study_active');

    expect(events.splice(0)).toEqual([
      ['workbench:hydrate-notes-stage', {
        preferredType: 'note', rootFolderId: null, preferCorrectionNotes: false,
      }],
    ]);

    // 3. 刷题订正 (clean desktop) -> binds recent exam (review_first) + mistake note + active chat
    resetWindowStoreForTests({ w: 1600, h: 900 });
    const practiceRes = await applyStudyFlowStagePreset('practice-correction');
    state = useWindowStore.getState();
    expect(state.windows[practiceRes.leftWindowId!].typeId).toBe('exam');
    expect(state.launchPayloads[practiceRes.leftWindowId!]).toEqual({
      resourceId: 'exam_midterm_1',
      practiceMode: 'review_first',
      title: '期中模拟卷',
    });
    expect(state.windows[practiceRes.rightWindowId!].typeId).toBe('notes');
    expect(state.launchPayloads[practiceRes.rightWindowId!]).toEqual({
      resourceType: 'note',
      resourceId: 'note_mistake_1',
      title: '高数错题订正总结',
    });
    expect(state.windows[practiceRes.sidecarWindowId!].typeId).toBe('chat');
    expect(state.windows[practiceRes.sidecarWindowId!].instanceKey).toBe('sess_study_active');
    const review = ['qbank:control', { action: 'setPracticeMode', payload: { mode: 'review_first' } }];
    const correction = ['workbench:hydrate-notes-stage', {
      preferredType: 'note', rootFolderId: null, preferCorrectionNotes: true,
    }];
    expect(events.splice(0)).toStrictEqual([
      ['workbench:hydrate-recent-resource', {
        type: 'exam', resourceId: 'exam_midterm_1', practiceMode: 'review_first',
      }],
      review, correction,
    ]);

    // 复用已有试卷时不指定资源，避免覆盖用户刚选中的试卷。
    await applyStudyFlowStagePreset('practice-correction');
    expect(events).toStrictEqual([
      ['workbench:hydrate-recent-resource', { type: 'exam', practiceMode: 'review_first' }],
      review, correction,
    ]);
  });
});
