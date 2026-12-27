import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook } from '@testing-library/react';
import { useComposerSlashAndSend } from '../useComposerSlashAndSend';
import { ComposerTextarea } from '../ComposerTextarea';
import { createDefaultPanelStates } from '../../../core/types/common';

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

describe('Composer typing performance (Round 2 coalesced rAF & ghost Text node reuse)', () => {
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextRafId = 1;
  let rafSpy: ReturnType<typeof vi.spyOn>;
  let cancelRafSpy: ReturnType<typeof vi.spyOn>;

  const flushRaf = () => {
    const batch = rafQueue;
    rafQueue = [];
    for (const item of batch) {
      item.cb(16);
    }
  };

  beforeEach(() => {
    rafQueue = [];
    nextRafId = 1;
    rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafQueue = rafQueue.filter((item) => item.id !== id);
    });
  });

  afterEach(() => {
    rafSpy.mockRestore();
    cancelRafSpy.mockRestore();
  });

  function setupHook(nativeScroll = false) {
    const textarea = document.createElement('textarea');
    const ghost = document.createElement('div');
    const viewport = document.createElement('div');
    const inputContainer = document.createElement('div');
    document.body.append(textarea, ghost, viewport, inputContainer);

    let ghostScrollHeight = 40;
    let viewportScrollHeight = 40;
    let viewportClientHeight = 40;
    let offsetHeightReads = 0;

    Object.defineProperty(ghost, 'scrollHeight', {
      configurable: true,
      get: () => ghostScrollHeight,
    });
    const scrollTarget = nativeScroll ? textarea : viewport;
    Object.defineProperty(scrollTarget, 'scrollHeight', {
      configurable: true,
      get: () => viewportScrollHeight,
    });
    Object.defineProperty(scrollTarget, 'clientHeight', {
      configurable: true,
      get: () => viewportClientHeight,
    });
    Object.defineProperty(inputContainer, 'offsetHeight', {
      configurable: true,
      get: () => {
        offsetHeightReads += 1;
        return 96;
      },
    });

    const setTextareaViewportHeight = vi.fn();
    const setInputContainerHeight = vi.fn();
    const textareaRef = { current: textarea };
    const ghostRef = { current: ghost };
    const textareaScrollViewportRef = { current: scrollTarget };
    const inputContainerRef = { current: inputContainer };
    const panelStatesRef = { current: createDefaultPanelStates() };
    const pastedPillsRef = { current: [] };

    const baseOpts = {
      t: ((key: string) => key) as any,
      isZh: true,
      sessionId: 'sess_typing_fixture',
      inputValue: '',
      onInputChange: vi.fn(),
      composerCaretPos: 0,
      setComposerCaretPos: vi.fn(),
      isStreaming: false,
      queueEnabled: false,
      queueFull: false,
      allowSteer: true,
      canAbort: false,
      hasSendableAttachments: false,
      disabledSend: false,
      sendBlockCode: null,
      missingApiKey: false,
      setMissingApiKeyAttention: vi.fn(),
      configureApiKeyBtnRef: { current: null },
      suppressDraftRestore: true,
      latestPersistedUserText: null,
      pastedPills: [],
      setPastedPills: vi.fn(),
      pastedPillsRef,
      setLongPasteCandidate: vi.fn(),
      panelStatesRef,
      onSetPanelState: vi.fn(),
      onSend: vi.fn(),
      onAbort: vi.fn(),
      textareaRef,
      textareaScrollViewportRef,
      ghostRef,
      inputContainerRef,
      setTextareaViewportHeight,
      setInputContainerHeight,
      hasTextbookToggle: false,
      selectedMcpServerCount: 0,
      togglePanel: vi.fn(),
      hasAdvancedPanel: false,
      hasMcpPanel: false,
      hasSkillPanel: false,
      setIsAttachmentMenuOpen: vi.fn(),
    };

    const hook = renderHook(
      ({ inputValue }: { inputValue: string }) =>
        useComposerSlashAndSend({ ...baseOpts, inputValue }),
      { initialProps: { inputValue: '' } },
    );

    return {
      ...hook,
      textarea,
      ghost,
      viewport,
      inputContainer,
      setTextareaViewportHeight,
      setInputContainerHeight,
      setGhostScrollHeight: (h: number) => { ghostScrollHeight = h; },
      setViewportMetrics: (scrollH: number, clientH: number) => {
        viewportScrollHeight = scrollH;
        viewportClientHeight = clientH;
      },
      getOffsetHeightReads: () => offsetHeightReads,
      cleanupDom: () => {
        textarea.remove();
        ghost.remove();
        viewport.remove();
        inputContainer.remove();
      },
    };
  }

  it('coalesces height measurement and caret scrolling into a single rAF and reuses the ghost Text node', () => {
    const ctx = setupHook();
    try {
      // Initial mount schedules 1 rAF
      expect(rafQueue).toHaveLength(1);
      act(() => { flushRaf(); });

      const firstTextNode = ctx.ghost.firstChild;
      expect(firstTextNode).toBeInstanceOf(Text);
      expect(ctx.setTextareaViewportHeight).toHaveBeenCalledTimes(1);
      expect(ctx.getOffsetHeightReads()).toBe(1);

      // Simulate rapid typing on the same single line: onChange + onSelect + inputValue effect
      ctx.textarea.value = 'a';
      ctx.textarea.selectionEnd = 1;
      act(() => {
        ctx.result.current.adjustTextareaHeight();
        ctx.result.current.scrollCaretIntoView();
        ctx.rerender({ inputValue: 'a' });
        ctx.result.current.scrollCaretIntoView();
      });

      // All calls in the same tick coalesce into a single rAF frame
      expect(rafQueue).toHaveLength(1);
      act(() => { flushRaf(); });

      // Ghost Text node is reused in-place (no childList churn)
      expect(ctx.ghost.childNodes).toHaveLength(1);
      expect(ctx.ghost.firstChild).toBe(firstTextNode);
      expect((firstTextNode as Text).data).toBe('a\u200b');

      // Height did not change (still 40px) -> zero redundant state updates or offsetHeight reflows
      expect(ctx.setTextareaViewportHeight).toHaveBeenCalledTimes(1);
      expect(ctx.getOffsetHeightReads()).toBe(1);

      // Simulate overflowing multiline input: caret scroll runs in the same rAF
      ctx.textarea.value = 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8';
      ctx.textarea.selectionEnd = ctx.textarea.value.length;
      ctx.setGhostScrollHeight(260);
      ctx.setViewportMetrics(260, 200);
      ctx.viewport.scrollTop = 0;

      act(() => {
        ctx.result.current.adjustTextareaHeight();
        ctx.result.current.scrollCaretIntoView();
      });
      expect(rafQueue).toHaveLength(1);
      act(() => { flushRaf(); });

      expect(ctx.ghost.firstChild).toBe(firstTextNode);
      expect(ctx.viewport.scrollTop).toBe(60);
      expect(ctx.setTextareaViewportHeight).toHaveBeenCalledTimes(2);
      expect(ctx.getOffsetHeightReads()).toBe(2);
    } finally {
      ctx.unmount();
      ctx.cleanupDom();
    }
  });

  it('keeps the whole selected line visible in the resized native mobile field', () => {
    const ctx = setupHook(true);
    try {
      act(() => { flushRaf(); });
      ctx.textarea.value = '先核对题意\n再选择分母\n最后再计算';
      ctx.ghost.style.lineHeight = '36px';
      ctx.setGhostScrollHeight(120);
      ctx.setViewportMetrics(120, 60);
      act(() => {
        ctx.result.current.scrollCaretIntoView();
        flushRaf();
      });
      expect(ctx.textarea.scrollTop).toBe(60);

      ctx.textarea.setSelectionRange(11, 11);
      ctx.setGhostScrollHeight(84);
      act(() => {
        ctx.result.current.scrollCaretIntoView();
        flushRaf();
      });
      expect(ctx.textarea.scrollTop).toBe(48);
      expect(ctx.viewport.scrollTop).toBe(0);
    } finally {
      ctx.unmount();
      ctx.cleanupDom();
    }
  });

  it.each([true, false])('follows the moving edge of a multiline selection (native scroll: %s)', (native) => {
    const ctx = setupHook(native);
    try {
      act(() => { flushRaf(); });
      const { textarea, ghost, viewport } = ctx;
      const target = native ? textarea : viewport;
      textarea.value = 'a\nb\nc\nd\ne\nf\ng\nh';
      ghost.style.lineHeight = '26px';
      ghost.style.padding = '4px 0';
      Object.defineProperty(ghost, 'scrollHeight', {
        configurable: true,
        get: () => Math.max(40, (ghost.textContent ?? '').split('\n').length * 26 + 8),
      });
      ctx.setViewportMetrics(216, 78);
      target.scrollTop = 138;
      const reveal = () => act(() => {
        ctx.result.current.scrollCaretIntoView();
        flushRaf();
      });

      textarea.setSelectionRange(4, 13, 'backward');
      reveal();
      expect(target.scrollTop).toBe(52);
      expect(textarea.selectionDirection).toBe('backward');
      expect(textarea.selectionStart).toBe(4);
      expect(textarea.selectionEnd).toBe(13);

      // Resizing the field must not clip the first line at the ghost's minimum height.
      textarea.setSelectionRange(1, 13, 'backward');
      ctx.setViewportMetrics(216, 52);
      reveal();
      expect(target.scrollTop).toBe(0);

      textarea.setSelectionRange(1, 13, 'forward');
      reveal();
      expect(target.scrollTop).toBe(138);
      expect((native ? viewport : textarea).scrollTop).toBe(0);
    } finally {
      ctx.unmount();
      ctx.cleanupDom();
    }
  });

  it('isolates the hidden ghost measurement element with CSS contain: layout style', () => {
    const ghostRef = React.createRef<HTMLDivElement>();
    const { unmount } = render(
      <ComposerTextarea
        textareaRef={React.createRef<HTMLTextAreaElement>()}
        ghostRef={ghostRef}
        viewportRef={React.createRef<HTMLDivElement>()}
        inputValue=""
        placeholder="输入消息"
        isMobile={false}
        isStreaming={false}
        queueEnabled={false}
        showStop={false}
        sendShortcut="enter"
        textareaViewportHeight={40}
        onInputChange={vi.fn()}
        onCaretPosChange={vi.fn()}
        adjustTextareaHeight={vi.fn()}
        scrollCaretIntoView={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onFocusChange={vi.fn()}
        onPaste={vi.fn()}
        skillSlash={{
          open: false,
          query: '',
          suggestions: [],
          selectedIndex: 0,
          setSelectedIndex: vi.fn(),
          moveSelectionUp: vi.fn(),
          moveSelectionDown: vi.fn(),
          applySelection: vi.fn(() => null),
          dismiss: vi.fn(),
        }}
        applySkillSlashSelection={vi.fn(() => false)}
      />,
    );
    try {
      expect(ghostRef.current?.style.contain).toBe('layout style');
    } finally {
      unmount();
    }
  });
});
