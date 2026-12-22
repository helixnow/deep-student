import React, { act } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrepeEditorApi, CrepeSelectionAction } from '@/components/crepe/types';
import { MobileResourceMenuContext } from '@/components/layout/MobileResourceMenuContext';
import { APP_EVENTS, type PrefillChatInputDetail } from '@/events/app';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { addTypedEventListener } from '@/events/registry';
import type { NewSessionPrefill } from '@/shared/pendingChatNavigation';
import type { LectureFinishPersistenceReceipt } from '../components/NoteLectureRecorderBar';
import type { MobileEditorToolbarSelectionActions } from '../components/MobileEditorToolbar';
import type { LectureConfusedSpot, LectureRecordingResult } from '../lectureAudioSync';
import { noteHostCoordinator } from '../noteHostCoordinator';
import { publishNotesFindQuery } from '@/events/notesFindQuery';
import {
  INSERT_WIKILINK_EVENT,
  LECTURE_SYNTHESIS_DISPATCHED_EVENT,
  LEGACY_OPEN_INLINE_COPILOT_EVENT,
  LEGACY_TOGGLE_ACTIVE_RECALL_EVENT,
  OPEN_INLINE_COPILOT_EVENT,
  TOGGLE_ACTIVE_RECALL_EVENT,
  TOGGLE_LECTURE_RECORDER_EVENT,
  type LectureRecordingSynthesisReceipt,
} from '../inlineCopilotBridge';

type LectureHostReceipt = LectureRecordingSynthesisReceipt & LectureFinishPersistenceReceipt;

const mocks = vi.hoisted(() => ({
  isMobile: false,
  isCoarsePointer: false,
  crepeMarkdown: '# 第一章 动力学\n\n<mark>动量守恒定律</mark>适用于合外力为零的系统。',
  crepeSetMarkdown: vi.fn(),
  crepeFocus: vi.fn(),
  crepeOnChange: null as ((md: string) => void) | null,
  crepeOnDocumentChange: null as (() => void) | null,
  crepeSelectionActions: [] as CrepeSelectionAction[],
  sourceOpenSearch: vi.fn(),
  sourceFocus: vi.fn(),
  printDialogMountedCount: 0,
  occlusionModalMountedCount: 0,
  lastOcclusionDetail: undefined as unknown,
  saveAssetMock: vi.fn(),
  createNoteMock: vi.fn(),
  selectionToChatMock: vi.fn(),
  createSelectionRef: vi.fn(async () => ({ resourceId: 'ref-selection', hash: 'h', typeId: 'selection' })),
  openQuickAssistantMock: vi.fn(async () => true),
  showNotificationMock: vi.fn(),
  autoExcerptListeners: true,
  reviewDueDate: null as string | null,
  selectedSampleText: '',
  mobileToolbarProps: null as {
    visible: boolean;
    hasSelection?: boolean;
    selectionActions?: MobileEditorToolbarSelectionActions;
  } | null,
  lectureBarCallbacks: null as {
    onInsertConfusedSpot?: (payload: { spot: LectureConfusedSpot; markdownLink: string }) => void;
    onFinishRecording: (result: LectureRecordingResult) => Promise<LectureHostReceipt | void> | void;
    onSessionActiveChange?: (active: boolean) => void;
  } | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => {
    if (command === 'notes_state_list') return [];
    if (command === 'notes_state_put') return { id: 'draft-1', revision: 1 };
    if (command === 'notes_state_delete') return true;
    return null;
  }),
  convertFileSrc: (path: string) => path,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock('@/features/notes/NoteFormatGate', () => ({
  NoteFormatGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({ isDragging: false }),
}));

vi.mock('@/hooks/useBreakpoint', () => ({
  useIsMobile: () => mocks.isMobile,
}));

vi.mock('@/hooks/useMediaQuery', () => ({
  useMediaQuery: () => mocks.isCoarsePointer,
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => mocks.showNotificationMock(...args),
}));

vi.mock('@/utils/notesApi', () => ({
  NotesAPI: {
    saveAsset: (...args: unknown[]) => mocks.saveAssetMock(...args),
    historyList: async () => ({ items: [], next_cursor: null }),
  },
}));

vi.mock('@/dstu/adapters/notesDstuAdapter', () => ({
  notesDstuAdapter: {
    createNote: (...args: unknown[]) => mocks.createNoteMock(...args),
    listNotes: vi.fn(async () => ({ ok: true, value: [] })),
  },
}));

vi.mock('@/features/chat/context/selectionRef', () => ({
  selectionToChat: (...args: unknown[]) => mocks.selectionToChatMock(...args),
  createSelectionRef: mocks.createSelectionRef,
  openChatSession: vi.fn(),
}));

vi.mock('@/features/chat', async () => ({
  sessionManager: (await import('@/features/chat/core/session/sessionManager')).sessionManager,
  createSelectionRef: mocks.createSelectionRef,
}));

vi.mock('@/quick-assistant/window', () => ({
  openQuickAssistantWindow: () => mocks.openQuickAssistantMock(),
}));

vi.mock('@/ui-kernel/bootstrap', () => ({
  getAppKernel: () => ({
    dnd: {
      hasAutoExcerptListeners: () => mocks.autoExcerptListeners,
      emitAutoExcerpt: vi.fn((payload: unknown) => payload),
    },
  }),
}));

vi.mock('@/dstu', () => ({
  dstu: {
    get: vi.fn(async (path: string) => ({
      ok: true,
      value: {
        id: path.slice(1),
        path,
        type: 'note',
        name: '力学讲义',
        updatedAt: 1000,
        metadata: {
          props: mocks.reviewDueDate ? { study_review_date: mocks.reviewDueDate } : {},
        },
      },
    })),
    getContent: vi.fn(async () => ({ ok: true, value: '# 远端内容' })),
    setMetadata: vi.fn(async () => ({ ok: true, value: null })),
    watch: () => () => {},
    list: async () => ({ ok: true, value: [] }),
  },
  updatedAtToVersionToken: (ms: number) => new Date(ms).toISOString(),
}));

vi.mock('@/features/notes/inlineCards/inlineCardSyncService', () => ({
  syncInlineCardsForNote: vi.fn(async () => undefined),
}));

vi.mock('@/features/notes/wikilinkNotesCache', () => ({
  buildWikilinkPluginHostConfig: () => ({}),
  refreshWikilinkNotesCache: vi.fn(async () => undefined),
}));

vi.mock('@/features/notes/components/NotesEditorHeader', () => ({
  NotesEditorHeader: ({ initialTitle }: { initialTitle?: string }) => (
    <div className="notes-document-header" data-testid="mock-header">
      {initialTitle ?? '无标题'}
      <textarea className="notes-document-title" data-testid="header-title" defaultValue={initialTitle} />
    </div>
  ),
}));

vi.mock('@/features/notes/components/FindReplacePanel', () => ({
  FindReplacePanel: ({ initialQuery }: { initialQuery?: string }) => (
    <div data-testid="mock-find-replace" data-query={initialQuery ?? ''} />
  ),
}));

vi.mock('@/features/notes/components/NotePrintPreviewDialog', () => ({
  NotePrintPreviewDialog: ({ open }: { open: boolean }) => {
    mocks.printDialogMountedCount += 1;
    return open ? <div data-testid="lazy-print-preview-dialog" /> : null;
  },
}));

vi.mock('@/components/anki/occlusion/ImageOcclusionBuilderModal', () => ({
  ImageOcclusionBuilderModal: ({
    open,
    initialDetail,
  }: {
    open?: boolean;
    initialDetail?: unknown;
  }) => {
    mocks.occlusionModalMountedCount += 1;
    mocks.lastOcclusionDetail = initialDetail;
    return open ? <div data-testid="lazy-image-occlusion-modal" /> : null;
  },
}));

vi.mock('@/features/notes/components/NoteSourceEditor', () => ({
  NoteSourceEditor: React.forwardRef(function MockSourceEditor(
    {
      value,
      onChange,
    }: {
      value: string;
      onChange: (next: string) => void;
    },
    ref: React.Ref<{ focus: () => void; openSearch: (query?: string) => void }>,
  ) {
    const textareaRef = React.useRef<HTMLTextAreaElement>(null);
    React.useImperativeHandle(ref, () => ({
      focus: () => {
        mocks.sourceFocus();
        textareaRef.current?.focus();
      },
      openSearch: (query?: string) => {
        mocks.sourceOpenSearch(query);
      },
      insertAtCursor: (text: string) => {
        const el = textareaRef.current;
        if (!el || !text) return false;
        const start = el.selectionStart ?? el.value.length;
        const end = el.selectionEnd ?? start;
        const next = `${el.value.slice(0, start)}${text}${el.value.slice(end)}`;
        onChange(next);
        return true;
      },
    }));
    return (
      <div data-testid="mock-source-editor">
        <textarea
          ref={textareaRef}
          data-testid="source-textarea"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    );
  }),
}));

vi.mock('@/features/notes/components/MobileEditorToolbar', () => ({
  MobileEditorToolbar: (props: {
    visible: boolean;
    hasSelection?: boolean;
    selectionActions?: MobileEditorToolbarSelectionActions;
  }) => {
    mocks.mobileToolbarProps = props;
    if (!props.visible) return null;
    return (
      <div
        data-testid="mock-mobile-toolbar"
        data-has-selection={props.hasSelection ? 'true' : 'false'}
      >
        {props.hasSelection && props.selectionActions && (
          <div>
            <button type="button" data-testid="mob-sel-highlight" onClick={props.selectionActions.onHighlight}>
              高亮
            </button>
            <button type="button" data-testid="mob-sel-cloze" onClick={props.selectionActions.onCloze}>
              挖空
            </button>
            <button type="button" data-testid="mob-sel-ask-ai" onClick={props.selectionActions.onAskAi}>
              问AI
            </button>
            <button type="button" data-testid="mob-sel-quote" onClick={props.selectionActions.onQuoteToChat}>
              引用
            </button>
            <button type="button" data-testid="mob-sel-mindmap" onClick={props.selectionActions.onExcerptToMindmap}>
              导图
            </button>
          </div>
        )}
      </div>
    );
  },
}));

vi.mock('@/features/notes/components/NoteLectureRecorderBar', () => ({
  NoteLectureRecorderBar: (props: {
    open: boolean;
    compact?: boolean;
    hideCloseButton?: boolean;
    onClose: () => void;
    onSessionActiveChange?: (active: boolean) => void;
    onInsertConfusedSpot?: (payload: { spot: LectureConfusedSpot; markdownLink: string }) => void;
    onFinishRecording: (result: LectureRecordingResult) => Promise<LectureHostReceipt | void> | void;
  }) => {
    mocks.lectureBarCallbacks = props.open
      ? {
          onInsertConfusedSpot: props.onInsertConfusedSpot,
          onFinishRecording: props.onFinishRecording,
          onSessionActiveChange: props.onSessionActiveChange,
        }
      : null;
    if (!props.open) return null;
    return (
      <div
        data-testid="note-lecture-recorder-bar"
        data-compact={props.compact ? 'true' : 'false'}
      >
        {!props.hideCloseButton && (
          <button type="button" data-testid="lecture-close-btn" onClick={props.onClose}>
            关闭
          </button>
        )}
      </div>
    );
  },
}));

vi.mock('@/shared/selection', () => ({
  useTextSelection: () => ({
    selectedText: mocks.selectedSampleText,
    selectionRect: new DOMRect(10, 10, 80, 20),
    isVisible: Boolean(mocks.selectedSampleText),
    clear: vi.fn(),
  }),
  SelectionToolbar: () => null,
}));

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({
    children,
    viewportRef,
  }: {
    children: React.ReactNode;
    viewportRef?: React.Ref<HTMLDivElement>;
  }) => (
    <div className="scroll-area__viewport" ref={viewportRef}>
      {children}
    </div>
  ),
}));

vi.mock('@/components/crepe', () => ({
  CrepeEditor: ({
    defaultValue = '',
    onReady,
    onChange,
    onDocumentChange,
    selectionActions,
  }: {
    defaultValue?: string;
    onReady?: (api: Partial<CrepeEditorApi>) => void;
    onChange?: (md: string) => void;
    onDocumentChange?: () => void;
    selectionActions?: CrepeSelectionAction[];
  }) => {
    mocks.crepeSelectionActions = selectionActions ?? [];
    mocks.crepeOnChange = onChange ?? null;
    mocks.crepeOnDocumentChange = onDocumentChange ?? null;
    const readySentRef = React.useRef(false);
    React.useEffect(() => {
      if (readySentRef.current) return;
      readySentRef.current = true;
      mocks.crepeMarkdown = defaultValue;
      const api: Partial<CrepeEditorApi> = {
        getMarkdown: () => mocks.crepeMarkdown,
        setMarkdown: (md: string) => {
          mocks.crepeSetMarkdown(md);
          mocks.crepeMarkdown = md;
          return true;
        },
        normalizeMarkdown: (md: string) => md,
        focus: () => mocks.crepeFocus(),
        focusStart: () => mocks.crepeFocus(),
        focusEnd: () => mocks.crepeFocus(),
        getCrepe: () => null,
        scrollToHeading: () => true,
        acquireReviewLease: () => () => {},
      };
      onReady?.(api);
    }, [defaultValue, onReady]);

    return (
      <div className="crepe-editor-wrapper">
        <div className="ProseMirror" tabIndex={0} data-testid="mock-prosemirror">
          <h2>牛顿运动定律</h2>
          <p>
            <mark data-testid="recall-target-mark">合外力等于动量变化率</mark>
            <span data-cloze="true" data-testid="recall-target-cloze">F = dp/dt</span>
          </p>
        </div>
      </div>
    );
  },
}));

import { NotesCrepeEditor } from '../NotesCrepeEditor';

// This host test isolates the receiver. inlineCopilotHandoff mounts the actual
// chat hooks and composer, including cold starts and a rejected handoff.
function captureCompanionPrefills() {
  const prefillEvents: PrefillChatInputDetail[] = [];
  const sessionId = 'test-companion';
  const dispose = addTypedEventListener<NewSessionPrefill>(APP_EVENTS.PREFILL_CHAT_INPUT, detail => {
    prefillEvents.push(detail);
    sessionManager.setCurrentSessionId(sessionId);
    sessionManager.getOrCreate(sessionId).getState().setInputValue(detail.content);
    detail.onPrefillResult?.(true, sessionId);
  });
  return {
    prefillEvents,
    unlistenPrefill: async () => {
      dispose();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(sessionId);
    },
  };
}

describe('NotesCrepeEditor Study Enhancements Host Integration', () => {
  let getClientRectsSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    getClientRectsSpy = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue(
      [{ width: 390, height: 800 }] as unknown as DOMRectList,
    );
    mocks.isMobile = false;
    mocks.isCoarsePointer = false;
    mocks.crepeMarkdown = '# 第一章 动力学\n\n合外力等于动量变化率。';
    mocks.crepeSetMarkdown.mockClear();
    mocks.crepeFocus.mockClear();
    mocks.sourceOpenSearch.mockClear();
    mocks.sourceFocus.mockClear();
    mocks.printDialogMountedCount = 0;
    mocks.occlusionModalMountedCount = 0;
    mocks.lastOcclusionDetail = undefined;
    mocks.saveAssetMock.mockReset();
    mocks.createNoteMock.mockReset();
    mocks.selectionToChatMock.mockReset();
    mocks.createSelectionRef.mockClear();
    mocks.openQuickAssistantMock.mockClear();
    mocks.showNotificationMock.mockClear();
    mocks.reviewDueDate = null;
    mocks.selectedSampleText = '';
    mocks.mobileToolbarProps = null;
    mocks.lectureBarCallbacks = null;
  });

  afterEach(() => {
    getClientRectsSpy?.mockRestore();
    getClientRectsSpy = null;
    cleanup();
  });

  it('1. lazy-loads NotePrintPreviewDialog and ImageOcclusionBuilderModal only when opened', async () => {
    render(<NotesCrepeEditor noteId="note-lazy" initialContent="# Lazy Test" initialTitle="物理笔记" />);
    await screen.findByTestId('mock-prosemirror');

    expect(mocks.printDialogMountedCount).toBe(0);
    expect(mocks.occlusionModalMountedCount).toBe(0);
    expect(screen.queryByTestId('lazy-print-preview-dialog')).toBeNull();
    expect(screen.queryByTestId('lazy-image-occlusion-modal')).toBeNull();

    // Open print preview dialog -> lazy chunk mounts inside Suspense
    fireEvent.click(screen.getByTestId('notes-topbar-print-button'));
    expect(await screen.findByTestId('lazy-print-preview-dialog')).toBeInTheDocument();
    expect(mocks.printDialogMountedCount).toBeGreaterThan(0);

    // Dispatch ds:open-image-occlusion-builder -> lazy modal mounts without dropping initial detail
    act(() => {
      window.dispatchEvent(
        new CustomEvent('ds:open-image-occlusion-builder', {
          detail: { imageDataUrl: 'data:image/png;base64,AAAA', sourceTitle: '受力分析图' },
        }),
      );
    });
    expect(await screen.findByTestId('lazy-image-occlusion-modal')).toBeInTheDocument();
    expect(mocks.lastOcclusionDetail).toEqual({
      imageDataUrl: 'data:image/png;base64,AAAA',
      sourceTitle: '受力分析图',
    });
  });

  it('2. opens NoteInlineCopilotBar via Mod+J (guarded against IME) or custom event, and routes Socratic vs OCC edit intents', async () => {
    mocks.selectedSampleText = '合外力等于动量变化率';
    const { prefillEvents, unlistenPrefill } = captureCompanionPrefills();

    try {
      const { container } = render(
        <NotesCrepeEditor
          noteId="note-copilot"
          initialTitle="经典力学"
          initialContent={'# 第二章 动量\n\n合外力等于动量变化率。'}
        />,
      );
      const pm = await screen.findByTestId('mock-prosemirror');
      act(() => pm.focus());

      // IME composing keydown must be ignored
      fireEvent.keyDown(pm, { key: 'j', ctrlKey: true, isComposing: true, keyCode: 229 });
      expect(screen.queryByTestId('note-inline-copilot-bar')).toBeNull();

      // Non-composing Mod+J opens Inline Copilot with extracted selection & heading context
      fireEvent.keyDown(pm, { key: 'j', ctrlKey: true });
      const bar = await screen.findByTestId('note-inline-copilot-bar');
      expect(bar).toBeInTheDocument();
      expect(screen.getByTestId('note-inline-copilot-context')).toHaveAttribute('title', '合外力等于动量变化率');

      // Click Socratic preset -> instructs companion NOT to call note_replace
      const socraticBtn = container.querySelector<HTMLButtonElement>('[data-preset-id="socratic"]');
      expect(socraticBtn).not.toBeNull();
      fireEvent.click(socraticBtn!);

      await waitFor(() => {
        expect(prefillEvents.length).toBe(1);
      });
      expect(prefillEvents[0]?.autoSend).toBe(true);
      expect(prefillEvents[0]?.newSession).toBe(true);
      expect(mocks.openQuickAssistantMock).not.toHaveBeenCalled();
      expect(prefillEvents[0]?.content).toContain('请勿直接改动或覆盖当前笔记正文');
      expect(prefillEvents[0]?.content).not.toContain('note_replace');
      expect(prefillEvents[0]?.content).not.toContain('OCC');
      expect(prefillEvents[0]?.content).toContain('第二章 动量');
      expect(mocks.selectionToChatMock).not.toHaveBeenCalled();
      expect(mocks.createSelectionRef).toHaveBeenCalledWith(
        expect.objectContaining({
          text: '合外力等于动量变化率',
          source: expect.objectContaining({ kind: 'note', sourceId: 'note-copilot' }),
        }),
      );

      // Re-open via custom event and trigger Refine preset -> learner-friendly review guidance with zero OCC / tool jargon
      act(() => {
        window.dispatchEvent(
          new CustomEvent(OPEN_INLINE_COPILOT_EVENT, {
            detail: { noteId: 'note-copilot', selectedText: '需要润色的原句' },
          }),
        );
      });
      await screen.findByTestId('note-inline-copilot-bar');
      const refineBtn = container.querySelector<HTMLButtonElement>('[data-preset-id="refine"]');
      expect(refineBtn).not.toBeNull();
      fireEvent.click(refineBtn!);

      await waitFor(() => {
        expect(prefillEvents.length).toBe(2);
      });
      expect(prefillEvents[1]?.content).toContain('修改审阅面板');
      expect(prefillEvents[1]?.content).not.toContain('note_replace');
      expect(prefillEvents[1]?.content).not.toContain('note_append');
      expect(prefillEvents[1]?.content).not.toContain('OCC');
    } finally {
      await unlistenPrefill();
    }
  });

  it('routes an unscoped same-note event to the focused host, then follows focus and unmount', () => {
    const first = render(<NotesCrepeEditor noteId="same" acrWindowId="one" />);
    const second = render(<NotesCrepeEditor noteId="same" acrWindowId="two" />);
    const [left, right] = screen.getAllByTestId('mock-prosemirror');
    const open = (selectedText: string) => fireEvent(window, new CustomEvent(OPEN_INLINE_COPILOT_EVENT, {
      detail: { noteId: 'same', selectedText },
    }));
    act(() => right.focus());
    open('第二窗片段');
    expect(first.container.querySelector('.note-inline-copilot')).toBeNull();
    expect(second.container.querySelector('.note-inline-copilot-context')).toHaveAttribute('title', '第二窗片段');
    act(() => left.focus());
    open('第一窗片段');
    expect(first.container.querySelector('.note-inline-copilot-context')).toHaveAttribute('title', '第一窗片段');
    expect(second.container.querySelector('.note-inline-copilot-context')).toHaveAttribute('title', '第二窗片段');
    first.unmount();
    open('只剩第二窗');
    expect(screen.getByTestId('note-inline-copilot-context')).toHaveAttribute('title', '只剩第二窗');
    fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, {
      detail: { noteId: 'same', windowId: 'one', open: true },
    }));
    expect(screen.queryByTestId('note-lecture-recorder-bar')).toBeNull();
  });

  it('requires matching window, note and pane for targeted commands, including a DOM window without acrWindowId', () => {
    render(<>
      <div data-wb-window-id="one">
        <div data-notes-pane="right"><NotesCrepeEditor noteId="same" /></div>
      </div>
      <div data-wb-window-id="two">
        <div data-notes-pane="main"><NotesCrepeEditor noteId="other" /></div>
        <div data-notes-pane="right"><NotesCrepeEditor noteId="same" /></div>
      </div>
      <NotesCrepeEditor noteId="same" />
    </>);
    const target = { noteId: 'same', paneId: 'right', windowId: 'two' };
    const [left, , right] = screen.getAllByTestId('mock-prosemirror');
    act(() => left.focus());
    fireEvent(window, new CustomEvent(OPEN_INLINE_COPILOT_EVENT, { detail: { ...target, paneId: 'main' } }));
    expect(screen.queryByTestId('note-inline-copilot-bar')).toBeNull();
    fireEvent(window, new CustomEvent(OPEN_INLINE_COPILOT_EVENT, { detail: target }));
    const rightShell = right.closest('.notes-crepe-shell');
    expect(rightShell).toContainElement(screen.getByTestId('note-inline-copilot-bar'));
    fireEvent(window, new CustomEvent(TOGGLE_ACTIVE_RECALL_EVENT, { detail: target }));
    expect(rightShell).toContainElement(screen.getByTestId('note-active-recall-bar'));
    fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: target }));
    expect(rightShell).toContainElement(screen.getByTestId('note-lecture-recorder-bar'));
    const wrong = new CustomEvent(INSERT_WIKILINK_EVENT, {
      cancelable: true, detail: { ...target, windowId: 'closed', title: '不应写入' },
    });
    fireEvent(window, wrong);
    expect(wrong.defaultPrevented).toBe(false);
    expect(mocks.crepeSetMarkdown).not.toHaveBeenCalled();
  });

  it('does not broadcast legacy commands with ambiguous focus or address an inactive, hidden or inert editor', () => {
    render(<>
      <NotesCrepeEditor noteId="A" />
      <NotesCrepeEditor noteId="B" />
      <NotesCrepeEditor noteId="inactive" isActive={false} />
      <div hidden><NotesCrepeEditor noteId="hidden" /></div>
      <div aria-hidden="true"><NotesCrepeEditor noteId="history" /></div>
      <div data-testid="blocked"><NotesCrepeEditor noteId="blocked" /></div>
    </>);
    screen.getByTestId('blocked').setAttribute('inert', '');
    fireEvent(window, new CustomEvent(LEGACY_OPEN_INLINE_COPILOT_EVENT));
    expect(screen.queryAllByTestId('note-inline-copilot-bar')).toHaveLength(0);
    for (const noteId of ['inactive', 'hidden', 'history', 'blocked']) {
      fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: { noteId } }));
    }
    expect(screen.queryAllByTestId('note-lecture-recorder-bar')).toHaveLength(0);
    const [, right] = screen.getAllByTestId('mock-prosemirror');
    act(() => right.focus());
    fireEvent(window, new CustomEvent(LEGACY_TOGGLE_ACTIVE_RECALL_EVENT));
    expect(right.closest('.notes-crepe-shell')).toContainElement(screen.getByTestId('note-active-recall-bar'));
  });

  it('keeps the underlying note out of command routing while its version history is open', async () => {
    render(<NotesCrepeEditor noteId="history-note" acrWindowId="history-window" />);
    const target = { noteId: 'history-note', windowId: 'history-window', paneId: 'main' };
    fireEvent.click(screen.getByRole('button', { name: /更多笔记操作|More note actions/i }));
    fireEvent.click(await screen.findByText(/历史版本|Version history/i));
    await screen.findByRole('dialog', { name: /历史|history/i });
    fireEvent(window, new CustomEvent(OPEN_INLINE_COPILOT_EVENT, { detail: target }));
    fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: target }));
    const insert = new CustomEvent(INSERT_WIKILINK_EVENT, { cancelable: true, detail: { ...target, title: '其他笔记' } });
    fireEvent(window, insert);
    expect(insert.defaultPrevented).toBe(false);
    expect(mocks.crepeSetMarkdown).not.toHaveBeenCalled();
    expect(screen.queryByTestId('note-inline-copilot-bar')).toBeNull();
    expect(screen.queryByTestId('note-lecture-recorder-bar')).toBeNull();
  });

  it('only permits insertion into a temporarily inactive pane when its overlay inspector is open', () => {
    const view = (overlay: boolean) => (
      <div data-wb-window-id="one">
        <div className="notes-main-content" data-backlinks-open={String(overlay)} data-backlinks-overlay="true">
          <div data-notes-pane="main"><NotesCrepeEditor noteId="target" isActive={false} /></div>
        </div>
      </div>
    );
    const mounted = render(view(false));
    const insert = () => {
      const event = new CustomEvent(INSERT_WIKILINK_EVENT, {
        cancelable: true, detail: { noteId: 'target', windowId: 'one', paneId: 'main', title: '讲义' },
      });
      fireEvent(window, event);
      return event.defaultPrevented;
    };
    expect(insert()).toBe(false);
    expect(mocks.crepeSetMarkdown).not.toHaveBeenCalled();
    mounted.rerender(view(true));
    expect(insert()).toBe(true);
    expect(mocks.crepeSetMarkdown).toHaveBeenCalledTimes(1);
  });

  it('opens a live find request only in the focused same-note window and still accepts a cold request', () => {
    render(<>
      <NotesCrepeEditor noteId="find-same" acrWindowId="one" />
      <NotesCrepeEditor noteId="find-same" acrWindowId="two" />
    </>);
    const [, right] = screen.getAllByTestId('mock-prosemirror');
    act(() => right.focus());
    act(() => publishNotesFindQuery({ noteId: 'find-same', query: '原提纲' }));
    expect(right.closest('.notes-crepe-shell')).toContainElement(screen.getByTestId('mock-find-replace'));
    act(() => publishNotesFindQuery({ noteId: 'find-cold', query: '冷启动' }));
    const cold = render(<NotesCrepeEditor noteId="find-cold" />);
    expect(cold.container.querySelector('[data-testid="mock-find-replace"]')).toHaveAttribute('data-query', '冷启动');
  });

  it('inserts lecture timestamps and explicitly targeted wiki links at the source cursor in the correct split', async () => {
    render(<div data-wb-window-id="two">
      <div data-notes-pane="main"><NotesCrepeEditor noteId="same" /></div>
      <div data-notes-pane="right"><NotesCrepeEditor noteId="same" /></div>
    </div>);
    const [, right] = screen.getAllByTestId('mock-prosemirror');
    act(() => right.focus());
    fireEvent.keyDown(right, { key: 'm', ctrlKey: true, shiftKey: true });
    const textarea = await screen.findByTestId('source-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '甲乙' } });
    textarea.setSelectionRange(1, 1);
    const target = { noteId: 'same', windowId: 'two', paneId: 'right' };
    const insert = new CustomEvent(INSERT_WIKILINK_EVENT, { cancelable: true, detail: { ...target, title: '讲义' } });
    fireEvent(window, insert);
    expect(insert.defaultPrevented).toBe(true);
    expect(textarea.value).toBe('甲[[讲义]]乙');
    expect(mocks.crepeSetMarkdown).not.toHaveBeenCalled();
    textarea.setSelectionRange(1, 1);
    fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: target }));
    act(() => mocks.lectureBarCallbacks!.onInsertConfusedSpot?.({
      spot: lectureSample().confusedSpots[0], markdownLink: '[00:02 · 问题]',
    }));
    expect(textarea.value).toBe('甲[00:02 · 问题][[讲义]]乙');
  });

  it('keeps Mod+J local after moving focus to a different pane or an unrelated input', () => {
    render(<>
      <NotesCrepeEditor noteId="A" />
      <NotesCrepeEditor noteId="B" />
      <input aria-label="chat" />
    </>);
    const [left, right] = screen.getAllByTestId('mock-prosemirror');
    act(() => left.focus());
    fireEvent.keyDown(left, { ctrlKey: true, key: 'j' });
    const chat = screen.getByLabelText('chat');
    act(() => chat.focus());
    expect(fireEvent.keyDown(chat, { ctrlKey: true, key: 'j' })).toBe(true);
    act(() => right.focus());
    fireEvent.keyDown(right, { ctrlKey: true, key: 'j' });
    expect(screen.getAllByTestId('note-inline-copilot-bar')).toHaveLength(2);
    const input = right.closest('.notes-crepe-shell')!.querySelector('input')!;
    act(() => input.focus());
    fireEvent.keyDown(input, { metaKey: true, key: 'j' });
    expect(left.closest('.notes-crepe-shell')).toContainElement(screen.getByTestId('note-inline-copilot-bar'));
  });

  it('does not publish another pane’s DOM selection under this note from the touch toolbar', async () => {
    mocks.isMobile = true;
    mocks.selectedSampleText = '本篇选文';
    render(<><NotesCrepeEditor noteId="A" /><p data-testid="other-pane">其他窗口的文字</p></>);
    const other = screen.getByTestId('other-pane');
    const range = document.createRange();
    range.selectNodeContents(other);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    try {
      await act(async () => { fireEvent.click(screen.getByTestId('mob-sel-quote')); });
      expect(mocks.selectionToChatMock).not.toHaveBeenCalled();
    } finally {
      selection.removeAllRanges();
    }
  });

  it('does not reuse a mobile selection callback after deactivation or unmount', async () => {
    mocks.isMobile = true;
    mocks.selectedSampleText = '之前的选文';
    const view = render(<NotesCrepeEditor noteId="A" />);
    const quote = mocks.mobileToolbarProps!.selectionActions!.onQuoteToChat!;
    view.rerender(<NotesCrepeEditor noteId="A" isActive={false} suppressMobileToolbar />);
    await act(async () => { quote(); });
    expect(mocks.selectionToChatMock).not.toHaveBeenCalled();
    view.rerender(<NotesCrepeEditor noteId="A" />);
    view.unmount();
    await act(async () => { quote(); });
    expect(mocks.selectionToChatMock).not.toHaveBeenCalled();
  });

  it('3. toggles NoteActiveRecallBar via custom event, masks highlights/clozes in editor container, and reveals on click', async () => {
    render(<NotesCrepeEditor noteId="note-recall" initialContent="# Recall" />);
    await screen.findByTestId('mock-prosemirror');

    expect(screen.queryByTestId('note-active-recall-bar')).toBeNull();

    act(() => {
      window.dispatchEvent(
        new CustomEvent(TOGGLE_ACTIVE_RECALL_EVENT, { detail: { noteId: 'note-recall' } }),
      );
    });

    expect(await screen.findByTestId('note-active-recall-bar')).toBeInTheDocument();
    const markEl = screen.getByTestId('recall-target-mark');
    const clozeEl = screen.getByTestId('recall-target-cloze');

    await waitFor(() => {
      expect(markEl).toHaveClass('ds-recall-masked');
      expect(clozeEl).toHaveClass('ds-recall-masked');
      expect(markEl).toHaveAttribute('aria-pressed', 'false');
    });

    fireEvent.click(markEl);
    expect(markEl).toHaveClass('ds-recall-revealed');
    expect(markEl).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: /退出背诵|退出主动回忆|exit/i }));
    expect(screen.queryByTestId('note-active-recall-bar')).toBeNull();
    expect(markEl).not.toHaveClass('ds-recall-masked');
  });

  it('4. wires NoteLectureRecorderBar confused-spot insertion, audio asset archival, pending mediaref binding, and synthesis dispatch', async () => {
    mocks.saveAssetMock.mockResolvedValueOnce({
      absolute_path: '/abs/notes_assets/lec_01.webm',
      relative_path: 'notes_assets\\lec_01.webm',
    });

    const { prefillEvents, unlistenPrefill } = captureCompanionPrefills();

    try {
      render(
        <NotesCrepeEditor
          noteId="note-lecture"
          initialTitle="量子力学导论"
          initialContent="# 波函数"
          onSave={async () => undefined}
        />,
      );
      await screen.findByTestId('mock-prosemirror');

      act(() => {
        window.dispatchEvent(
          new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: { noteId: 'note-lecture', open: true } }),
        );
      });
      expect(await screen.findByTestId('note-lecture-recorder-bar')).toBeInTheDocument();
      expect(mocks.lectureBarCallbacks).not.toBeNull();

      // Insert confused spot at cursor without unpersisted dead link
      const spot: LectureConfusedSpot = {
        id: 'spot-1',
        createdElapsedMs: 84_000,
        seekSeconds: 79,
        formattedTime: '01:24',
        label: '01:24 · 此处待复盘',
        contextSnippet: '波函数坍缩',
      };
      act(() => {
        mocks.lectureBarCallbacks!.onInsertConfusedSpot?.({
          spot,
          markdownLink: '[01:24 · 此处待复盘]',
        });
      });

      expect(mocks.crepeMarkdown).toContain('[01:24 · 此处待复盘]');
      expect(mocks.crepeMarkdown).not.toContain('pending-lecture-audio');

      // 4a. Simulate saveAsset failure -> returns savedAsset: false, notifies error, never writes dead mediaref
      const audioBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' });
      mocks.saveAssetMock.mockReset();
      mocks.saveAssetMock
        .mockRejectedValueOnce(new Error('ENOSPC: 磁盘空间不足'))
        .mockResolvedValueOnce({
          absolute_path: '/abs/notes_assets/lec_01.webm',
          relative_path: 'notes_assets\\lec_01.webm',
        });
      let failedReceipt: LectureRecordingSynthesisReceipt | void;
      await act(async () => {
        failedReceipt = await mocks.lectureBarCallbacks!.onFinishRecording({
          sessionId: 'sess-42',
          audioBlob,
          mimeType: 'audio/webm',
          durationMs: 120_000,
          paragraphAnchors: [],
          confusedSpots: [spot],
        });
      });
      expect(failedReceipt).toMatchObject({ ok: false, savedAsset: false });
      expect(mocks.showNotificationMock).toHaveBeenCalledWith('error', expect.stringContaining('磁盘空间不足'));
      expect(mocks.crepeMarkdown).not.toContain('pending-lecture-audio');
      expect(prefillEvents.length).toBe(0);

      // 4b. Retry saveAsset succeeds -> returns savedAsset: true, upgrades plain marker to mediaref://notes_assets%2Flec_01.webm
      let okReceipt: LectureRecordingSynthesisReceipt | void;
      await act(async () => {
        okReceipt = await mocks.lectureBarCallbacks!.onFinishRecording({
          sessionId: 'sess-42',
          audioBlob,
          mimeType: 'audio/webm',
          durationMs: 120_000,
          paragraphAnchors: [],
          confusedSpots: [spot],
        });
      });

      expect(okReceipt).toMatchObject({ ok: true, savedAsset: true });
      expect(mocks.saveAssetMock).toHaveBeenCalledWith('note-lecture', expect.any(String), 'webm');
      expect(mocks.crepeMarkdown).toContain('mediaref://notes_assets%2Flec_01.webm?t=79');
      expect(mocks.crepeMarkdown).not.toContain('pending-lecture-audio');
      expect(prefillEvents.length).toBe(1);
      expect(prefillEvents[0]?.content).toContain('notes_assets/lec_01.webm');
      expect(prefillEvents[0]?.content).toContain('01:24');
    } finally {
      await unlistenPrefill();
    }
  });

  function lectureSample(): LectureRecordingResult {
    return {
      sessionId: 'lesson-1',
      audioBlob: new Blob(['mock-audio'], { type: 'audio/webm' }),
      mimeType: 'audio/webm',
      durationMs: 25_000,
      paragraphAnchors: [],
      confusedSpots: [
        { id: 'spot-A', createdElapsedMs: 6000, seekSeconds: 2, formattedTime: '00:02', label: '问题' },
      ],
    };
  }

  it('retries just the rejected lecture handoff with its original prompt, with no second asset or duplicate event', async () => {
    render(<NotesCrepeEditor noteId="lesson" initialTitle="一堂课" initialContent="原提纲 [00:02 · 问题]" />);
    fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: { noteId: 'lesson' } }));
    const sent = vi.fn();
    const stopSent = addTypedEventListener(LECTURE_SYNTHESIS_DISPATCHED_EVENT, sent);
    let firstPrompt: string | undefined;
    const reject = addTypedEventListener<NewSessionPrefill>(APP_EVENTS.PREFILL_CHAT_INPUT, detail => {
      firstPrompt = detail.content;
      detail.onPrefillResult?.(false);
    });
    mocks.saveAssetMock.mockResolvedValueOnce({ relative_path: 'audio/lesson.webm' });
    try {
      const receipt = await act(async () => mocks.lectureBarCallbacks!.onFinishRecording(lectureSample()));
      expect(receipt).toMatchObject({ ok: false, savedAsset: true, retryHandoff: expect.any(Function) });
      if (!receipt || !receipt.retryHandoff) throw new Error('Missing lecture retry');
      expect(sent).not.toHaveBeenCalled();
      reject();
      const { prefillEvents, unlistenPrefill } = captureCompanionPrefills();
      try {
        mocks.crepeMarkdown = '后续修改';
        const cancelled = new AbortController();
        cancelled.abort();
        expect(await receipt.retryHandoff(cancelled.signal)).toBe(false);
        expect(prefillEvents).toHaveLength(0);
        expect(await receipt.retryHandoff(new AbortController().signal)).toBe(true);
        expect(prefillEvents.map(event => event.content)).toEqual([firstPrompt]);
        expect(sent).toHaveBeenCalledTimes(1);
        expect(sent.mock.calls[0][0]).toMatchObject({ noteId: 'lesson', assetId: 'audio/lesson.webm', persisted: true });
        expect(mocks.crepeMarkdown).toBe('后续修改');
        expect(mocks.saveAssetMock).toHaveBeenCalledTimes(1);
      } finally {
        await unlistenPrefill();
      }
    } finally {
      reject();
      stopSent();
    }
  });

  it.each(['typing', 'unmount', 'switch'])('protects the live note when audio storage finishes after %s', async (mode) => {
    const onSave = vi.fn(async (_markdown: string) => {});
    const view = render(<NotesCrepeEditor noteId="lesson" initialContent="初始 [00:02 · 问题]" onSave={onSave} />);
    fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: { noteId: 'lesson' } }));
    let finishSave!: () => void;
    mocks.saveAssetMock.mockImplementationOnce(() => new Promise(resolve => {
      finishSave = () => resolve({ relative_path: 'audio/lesson.webm' });
    }));
    const reject = addTypedEventListener<NewSessionPrefill>(APP_EVENTS.PREFILL_CHAT_INPUT, detail => detail.onPrefillResult?.(false));
    try {
      const pending = mocks.lectureBarCallbacks!.onFinishRecording(lectureSample());
      await waitFor(() => expect(mocks.saveAssetMock).toHaveBeenCalledTimes(1));
      if (mode === 'typing') {
        act(() => {
          mocks.crepeMarkdown = '初始 [00:02 · 问题] 后续输入';
          mocks.crepeOnDocumentChange?.();
          mocks.crepeOnChange?.(mocks.crepeMarkdown);
        });
      } else if (mode === 'switch') {
        view.rerender(<NotesCrepeEditor noteId="other" initialContent="另一篇" onSave={onSave} />);
      } else {
        view.unmount();
      }
      mocks.crepeSetMarkdown.mockClear();
      await act(async () => { finishSave(); await pending; });
      if (mode === 'typing') {
        expect(mocks.crepeMarkdown).toBe('初始 [00:02 · 问题](mediaref://audio%2Flesson.webm?t=2) 后续输入');
        await waitFor(() => expect(onSave).toHaveBeenCalledWith(mocks.crepeMarkdown), { timeout: 3000 });
      } else {
        expect(mocks.crepeSetMarkdown).not.toHaveBeenCalled();
      }
    } finally {
      reject();
    }
  });

  it('keeps the hidden suffix out of the editable prefix when binding a recording', async () => {
    const prefix = '开头 [00:02 · 问题]';
    const onSave = vi.fn(async (_markdown: string) => {});
    render(<NotesCrepeEditor noteId="lesson" initialContent={prefix} onSave={onSave}
      extendEditorApi={api => ({
        ...api, getFullMarkdown: () => api.getMarkdown() + '\n隐藏尾段', isDocumentWindowed: () => true,
      })} />);
    fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: { noteId: 'lesson' } }));
    mocks.saveAssetMock.mockResolvedValueOnce({ relative_path: 'audio/lesson.webm' });
    const { prefillEvents, unlistenPrefill } = captureCompanionPrefills();
    try {
      await act(async () => { await mocks.lectureBarCallbacks!.onFinishRecording(lectureSample()); });
      expect(prefillEvents[0]?.content).toContain('隐藏尾段');
      expect(mocks.crepeMarkdown).toBe('开头 [00:02 · 问题](mediaref://audio%2Flesson.webm?t=2)');
      await waitFor(() => expect(onSave).toHaveBeenCalledWith(mocks.crepeMarkdown), { timeout: 3000 });
    } finally {
      await unlistenPrefill();
    }
  });

  it('protects a live recording from the outer toggle and an unqualified close command', () => {
    render(<NotesCrepeEditor noteId="lesson" />);
    fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: { noteId: 'lesson' } }));
    act(() => { mocks.lectureBarCallbacks!.onSessionActiveChange?.(true); });
    fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: { noteId: 'lesson', open: false } }));
    expect(screen.getByTestId('note-lecture-recorder-bar')).toBeInTheDocument();
    act(() => { mocks.lectureBarCallbacks!.onSessionActiveChange?.(false); });
    fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: { noteId: 'lesson', open: false } }));
    expect(screen.queryByTestId('note-lecture-recorder-bar')).toBeNull();
  });

  it('keeps an ongoing recording through a temporary note lock without inserting into a locked editor', () => {
    render(<NotesCrepeEditor noteId="lesson-lock" />);
    fireEvent(window, new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: { noteId: 'lesson-lock' } }));
    act(() => { mocks.lectureBarCallbacks!.onSessionActiveChange?.(true); });
    const participant = noteHostCoordinator.get('lesson-lock')!;
    let release!: () => void;
    act(() => { release = participant.lock(); });
    try {
      expect(screen.getByTestId('note-lecture-recorder-bar')).toBeInTheDocument();
      expect(mocks.lectureBarCallbacks!.onInsertConfusedSpot).toBeUndefined();
    } finally {
      act(() => release());
    }
    expect(screen.getByTestId('note-lecture-recorder-bar')).toBeInTheDocument();
    expect(mocks.lectureBarCallbacks!.onInsertConfusedSpot).toBeDefined();
  });


  it('keeps body commands away from the focused title and restores them on blur', async () => {
    mocks.isMobile = true;
    render(<NotesCrepeEditor noteId="touch-title" initialTitle="力学" initialContent="body" />);
    await screen.findByTestId('mock-mobile-toolbar');
    const title = screen.getByTestId('header-title');
    act(() => title.focus());
    expect(screen.queryByTestId('mock-mobile-toolbar')).toBeNull();
    act(() => title.blur());
    expect(screen.getByTestId('mock-mobile-toolbar')).toBeInTheDocument();
  });

  it('5. passes real hasSelection and all 5 study selectionActions to MobileEditorToolbar on touch surfaces', async () => {
    mocks.isMobile = true;
    mocks.isCoarsePointer = true;
    mocks.selectedSampleText = '动量定理核心推论';

    render(<NotesCrepeEditor noteId="note-mob" initialTitle="力学" initialContent="# Mobile" />);
    await screen.findByTestId('mock-prosemirror');

    const toolbar = await screen.findByTestId('mock-mobile-toolbar');
    expect(toolbar).toHaveAttribute('data-has-selection', 'true');

    fireEvent.click(screen.getByTestId('mob-sel-quote'));
    await waitFor(() => {
      expect(mocks.selectionToChatMock).toHaveBeenCalledWith(
        expect.objectContaining({
          text: '动量定理核心推论',
          source: expect.objectContaining({ kind: 'note', sourceId: 'note-mob' }),
        }),
      );
    });

    fireEvent.click(screen.getByTestId('mob-sel-mindmap'));
    expect(mocks.showNotificationMock).toHaveBeenCalledWith('success', expect.stringContaining('思维导图'));
  });

  it('keeps edits made after starting a conflict copy while the host is still writing it', async () => {
    let finish!: () => void;
    mocks.createNoteMock.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, value: { id: 'copy', name: 'copy' } });
    }));
    const onSave = vi.fn(async (_text: string) => {});
    render(<NotesCrepeEditor noteId="copy-race" initialTitle="Lecture" initialContent="remote" onSave={onSave} />);
    await screen.findByTestId('mock-prosemirror');
    act(() => {
      window.dispatchEvent(new CustomEvent('notes:content-conflict', {
        detail: { noteId: 'copy-race', mineContent: 'my old edit', serverContent: 'remote', restoreMine: vi.fn() },
      }));
    });
    fireEvent.click(await screen.findByRole('button', { name: /另存为冲突副本/ }));
    act(() => {
      mocks.crepeMarkdown = 'new edits during the copy';
      mocks.crepeOnDocumentChange?.();
      mocks.crepeOnChange?.(mocks.crepeMarkdown);
    });
    await act(async () => { finish(); });
    expect(mocks.crepeMarkdown).toBe('new edits during the copy');
    expect(mocks.createNoteMock).toHaveBeenCalledWith(expect.any(String), 'my old edit');
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('new edits during the copy'), { timeout: 3000 });
  });

  it('6. supports both lossless diff3 auto-merge and Keep Both conflict copy creation on NotesConflictBanner', async () => {
    const onSaveMock = vi.fn(async () => undefined);
    mocks.createNoteMock.mockResolvedValue({
      ok: true,
      value: { id: 'note-conflict-copy-1', name: '热力学 (冲突副本)' },
    });

    render(
      <NotesCrepeEditor
        noteId="note-conf"
        initialTitle="热力学"
        initialContent={'# 热力学\n原始上段\n\n原始下段\n'}
        onSave={onSaveMock}
      />,
    );
    await screen.findByTestId('mock-prosemirror');

    // Simulate local unsaved edit in upper paragraph
    act(() => {
      mocks.crepeMarkdown = '# 热力学\n本地修改上段\n\n原始下段\n';
      mocks.crepeOnDocumentChange?.();
      mocks.crepeOnChange?.(mocks.crepeMarkdown);
    });

    // 6a. Trigger non-overlapping conflict with baseContent -> lossless diff3 merge button appears
    act(() => {
      window.dispatchEvent(
        new CustomEvent('notes:content-conflict', {
          detail: {
            noteId: 'note-conf',
            baseContent: '# 热力学\n原始上段\n\n原始下段\n',
            serverContent: '# 热力学\n原始上段\n\n远端修改下段\n',
            restoreMine: vi.fn(),
          },
        }),
      );
    });

    const mergeBtn = await screen.findByTestId('notes-conflict-apply-merged');
    fireEvent.click(mergeBtn);

    expect(mocks.crepeMarkdown).toBe('# 热力学\n本地修改上段\n\n远端修改下段\n');
    expect(screen.queryByTestId('notes-conflict-merge-bar')).toBeNull();

    // 6b. Trigger overlapping conflict -> click Keep Both ("另存为冲突副本")
    act(() => {
      mocks.crepeMarkdown = '# 热力学\n我的冲突草稿正文\n';
      mocks.crepeOnDocumentChange?.();
      mocks.crepeOnChange?.(mocks.crepeMarkdown);
    });
    act(() => {
      window.dispatchEvent(
        new CustomEvent('notes:content-conflict', {
          detail: {
            noteId: 'note-conf',
            baseContent: '# 热力学\n原始正文\n',
            serverContent: '# 热力学\n远端权威正文\n',
            restoreMine: vi.fn(),
          },
        }),
      );
    });

    const keepBothBtn = await screen.findByRole('button', { name: /另存为冲突副本/ });
    await act(async () => {
      fireEvent.click(keepBothBtn);
    });

    expect(mocks.createNoteMock).toHaveBeenCalledWith(
      expect.stringMatching(/^热力学 \(冲突副本 /),
      '# 热力学\n我的冲突草稿正文\n',
    );
    expect(mocks.crepeMarkdown).toBe('# 热力学\n远端权威正文\n');
  });

  it('7. forwards search query into NoteSourceEditor.openSearch(query) and preserves NotesReviewCheckinBanner in readingMode', async () => {
    mocks.reviewDueDate = '2020-01-01';
    render(
      <NotesCrepeEditor
        noteId="note-src-rev"
        initialTitle="电磁学"
        initialContent={'# 麦克斯韦方程组\n\n位移电流假设'}
        onSave={async () => undefined}
      />,
    );
    const pm = await screen.findByTestId('mock-prosemirror');

    // Review check-in banner is visible in editing mode
    expect(await screen.findByTestId('notes-review-checkin-bar')).toBeInTheDocument();

    // Enter user reading mode -> Review check-in banner MUST remain visible!
    const readToggleBtn = screen.getByRole('button', { name: /阅读|reading_mode/i });
    await act(async () => {
      fireEvent.click(readToggleBtn);
    });
    expect(screen.getByTestId('notes-review-checkin-bar')).toBeInTheDocument();

    // Exit reading mode, switch to Source Mode, and publish find query
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /编辑|editing_mode/i }));
    });
    act(() => pm.focus());
    fireEvent.keyDown(pm, { key: 'm', ctrlKey: true, shiftKey: true });

    await screen.findByTestId('mock-source-editor');
    act(() => {
      publishNotesFindQuery({ noteId: 'note-src-rev', query: '位移电流' });
    });

    expect(mocks.sourceOpenSearch).toHaveBeenCalledWith('位移电流');
  });

  it('8. suppresses .notes-mobile-save-bar during routine auto-save cycles to eliminate topbar layout shift, showing only on error', async () => {
    mocks.isMobile = true;
    mocks.isCoarsePointer = true;
    const menuPortalHost = document.createElement('div');
    document.body.appendChild(menuPortalHost);

    let rejectNextSave = false;
    const onSaveMock = vi.fn(async () => {
      if (rejectNextSave) {
        throw Object.assign(new Error('磁盘写入失败'), { isNonRetryable: true });
      }
    });

    try {
      render(
        <MobileResourceMenuContext.Provider value={{ element: menuPortalHost, close: vi.fn() }}>
          <NotesCrepeEditor
            noteId="note-mob-save"
            initialContent="# Mobile Save"
            onSave={onSaveMock}
          />
        </MobileResourceMenuContext.Provider>,
      );
      await screen.findByTestId('mock-prosemirror');

      // Trigger routine edit -> saveStatus becomes 'unsaved' / 'saving': mobile save bar MUST NOT mount
      act(() => {
        mocks.crepeMarkdown = '# Mobile Save Updated';
        mocks.crepeOnDocumentChange?.();
        mocks.crepeOnChange?.(mocks.crepeMarkdown);
      });
      expect(screen.queryByTestId('notes-mobile-save-bar')).toBeNull();

      // Trigger failing manual save -> saveStatus becomes 'error': mobile save bar mounts for retry
      rejectNextSave = true;
      const pm = screen.getByTestId('mock-prosemirror');
      act(() => pm.focus());
      await act(async () => {
        fireEvent.keyDown(pm, { key: 's', ctrlKey: true });
      });

      await waitFor(() => {
        expect(screen.getByTestId('notes-mobile-save-bar')).toBeInTheDocument();
      });
    } finally {
      menuPortalHost.remove();
    }
  });

  it('9. intercepts notes:insert-wikilink at live rich/source cursor with preventDefault() and supports legacy Learning Hub command events', async () => {
    render(
      <NotesCrepeEditor
        noteId="note-wiki-live"
        initialTitle="线性代数"
        initialContent="# 谱分解定理"
        onSave={async () => undefined}
      />,
    );
    const pm = await screen.findByTestId('mock-prosemirror');

    // 9a. Rich mode intercepts cancelable notes:insert-wikilink and calls preventDefault()
    const richEvent = new CustomEvent(INSERT_WIKILINK_EVENT, {
      cancelable: true,
      detail: {
        noteId: 'note-wiki-live',
        paneId: 'main',
        targetId: 'note-2',
        title: '实对称矩阵正交对角化',
        wikilinkMarkdown: '[[实对称矩阵正交对角化]]',
      },
    });
    let notCancelled = true;
    act(() => {
      notCancelled = window.dispatchEvent(richEvent);
    });
    expect(notCancelled).toBe(false);
    expect(richEvent.defaultPrevented).toBe(true);
    expect(mocks.crepeMarkdown).toContain('[[实对称矩阵正交对角化]]');

    // 9b. Switch to Source Mode, place cursor in middle of text, and verify exact cursor insertion
    act(() => pm.focus());
    fireEvent.keyDown(pm, { key: 'm', ctrlKey: true, shiftKey: true });
    const textarea = (await screen.findByTestId('source-textarea')) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '前缀 -> 后缀' } });
    textarea.setSelectionRange(6, 6);

    const srcEvent = new CustomEvent(INSERT_WIKILINK_EVENT, {
      cancelable: true,
      detail: {
        noteId: 'note-wiki-live',
        title: '施密特正交化',
        wikilinkMarkdown: '[[施密特正交化]]',
      },
    });
    act(() => {
      window.dispatchEvent(srcEvent);
    });
    expect(srcEvent.defaultPrevented).toBe(true);
    expect((screen.getByTestId('source-textarea') as HTMLTextAreaElement).value).toBe('前缀 -> [[施密特正交化]]后缀');

    // 9c. Exit Source Mode and verify legacy Learning Hub events (NOTES_TOGGLE_ACTIVE_RECALL & NOTES_OPEN_INLINE_COPILOT)
    fireEvent.keyDown(textarea, { key: 'm', ctrlKey: true, shiftKey: true });
    await screen.findByTestId('mock-prosemirror');

    act(() => {
      window.dispatchEvent(new CustomEvent(LEGACY_TOGGLE_ACTIVE_RECALL_EVENT));
    });
    expect(await screen.findByTestId('note-active-recall-bar')).toBeInTheDocument();

    // Opening Inline Copilot mutually-exclusively dismisses Active Recall bar so toolbars never stack
    act(() => {
      window.dispatchEvent(new CustomEvent(LEGACY_OPEN_INLINE_COPILOT_EVENT));
    });
    expect(await screen.findByTestId('note-inline-copilot-bar')).toBeInTheDocument();
    expect(screen.queryByTestId('note-active-recall-bar')).toBeNull();
  });

  it('10. enforces auxiliary bar mutual exclusion, collapses active lecture recorder into compact capsule, and hides redundant close X when outer toggles are visible', async () => {
    render(
      <NotesCrepeEditor
        noteId="note-aux-arb"
        initialTitle="量子力学"
        initialContent="# 薛定谔方程"
        visibleAuxiliaryToggles={{
          findReplace: true,
          activeRecall: true,
          lectureRecorder: true,
          inlineCopilot: true,
        }}
      />,
    );
    await screen.findByTestId('mock-prosemirror');

    // Open Lecture Recorder -> outer toggle is visible, so redundant close X is hidden
    act(() => {
      window.dispatchEvent(
        new CustomEvent(TOGGLE_LECTURE_RECORDER_EVENT, { detail: { noteId: 'note-aux-arb', open: true } }),
      );
    });
    const lectureBar = await screen.findByTestId('note-lecture-recorder-bar');
    expect(lectureBar).toHaveAttribute('data-compact', 'false');
    expect(screen.queryByTestId('lecture-close-btn')).toBeNull();

    // Mark lecture session as actively recording, then open Inline Copilot -> Lecture Recorder shrinks to compact capsule instead of closing/stacking full bars
    act(() => {
      mocks.lectureBarCallbacks?.onSessionActiveChange?.(true);
    });
    act(() => {
      window.dispatchEvent(
        new CustomEvent(OPEN_INLINE_COPILOT_EVENT, { detail: { noteId: 'note-aux-arb' } }),
      );
    });
    expect(await screen.findByTestId('note-inline-copilot-bar')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '关闭指令栏' })).toBeNull();
    expect(screen.getByTestId('note-lecture-recorder-bar')).toHaveAttribute('data-compact', 'true');

    // Opening FindReplace dismisses Inline Copilot while keeping active recording in compact mode
    act(() => {
      publishNotesFindQuery({ noteId: 'note-aux-arb', query: '薛定谔' });
    });
    expect(await screen.findByTestId('mock-find-replace')).toHaveAttribute('data-query', '薛定谔');
    expect(screen.queryByTestId('note-inline-copilot-bar')).toBeNull();
    expect(screen.getByTestId('note-lecture-recorder-bar')).toHaveAttribute('data-compact', 'true');

    // Finishing releases the session guard. The compact receipt must remain readable
    // until the user dismisses it or explicitly opens another tool.
    act(() => { mocks.lectureBarCallbacks!.onSessionActiveChange?.(false); });
    expect(screen.getByTestId('note-lecture-recorder-bar')).toHaveAttribute('data-compact', 'true');
    fireEvent(window, new CustomEvent(OPEN_INLINE_COPILOT_EVENT, { detail: { noteId: 'note-aux-arb' } }));
    expect(screen.queryByTestId('note-lecture-recorder-bar')).toBeNull();
  });
});
