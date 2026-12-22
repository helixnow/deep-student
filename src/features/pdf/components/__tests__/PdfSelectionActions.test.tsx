/**
 * PDF 划词能力接入的行为契约。
 *
 * `pdfSelectionToolbar.source.test.ts` 只锁「接线接对了」；这里跑真组件，
 * 验证用户实际点下去会发生什么：
 * 1. 文本层关闭时整套能力不挂载（不能在没有选区的阅读器上冒出工具条）
 * 2. 工具条只渲染 PDF 真的接了的能力，不摆灰色假入口
 * 3. 保存为笔记 → 先弹目录选择器，而不是闷头写根目录
 * 4. 解释 / 翻译 → 内联结果面板，且面板打开时工具条让位
 * 5. 制卡 → 复用 selectionCardGeneration，带上下文
 * 6. 添加到聊天 → 优先 onQuoteToChat locator 回调（资源引用 + page）；
 *    无回调或页码不可得时走 PREFILL_CHAT_INPUT 包装（带 sourceName），
 *    任何情况下都不派发裸 CHAT_V2_SET_INPUT
 * 7. documentTitle 契约：宿主必须传人类可读 fileName（EnhancedPdfViewer 的
 *    documentTitle={fileName} 由 pdfSelectionToolbar.source.test.ts 锁定），
 *    这里验证它确实落到笔记来源行与 PREFILL 的 sourceName
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent, waitFor } from '@testing-library/react';

const generateCardsFromSelection = vi.fn();
const saveAsNoteStart = vi.fn();
const { emitAutoExcerptMock } = vi.hoisted(() => ({ emitAutoExcerptMock: vi.fn() }));
vi.mock('@/ui-kernel/bootstrap', () => ({ getAppKernel: () => ({
  dnd: { emitAutoExcerpt: emitAutoExcerptMock, startExcerptDrag: (_event: unknown, input: unknown) => input },
}) }));

let selectionState = {
  selectedText: '',
  selectionRect: null as null | { top: number; left: number; width: number; height: number; bottom: number },
  isVisible: false,
  contextBefore: '',
  contextAfter: '',
  clear: vi.fn(),
};

vi.mock('@/stores/viewStore', () => ({
  useViewStore: (selector: (s: { currentView: string }) => unknown) =>
    selector({ currentView: 'workbench' }),
}));

vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => false }));
const { selectionToChatMock } = vi.hoisted(() => ({ selectionToChatMock: vi.fn() }));
vi.mock('@/features/chat/context/selectionRef', () => ({ selectionToChat: selectionToChatMock }));

vi.mock('@/shared/selection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/selection')>();
  return { ...actual, useTextSelection: () => selectionState };
});

vi.mock('@/shared/notes', async (importOriginal) => ({
  truncateNoteTitle: (await importOriginal<typeof import('@/shared/notes')>()).truncateNoteTitle,
  useSaveAsNoteFlow: () => ({
    start: saveAsNoteStart,
    isSaving: false,
    pickerProps: { open: false, onOpenChange: () => {}, onConfirm: () => {}, title: '选择保存目录', inline: false },
  }),
  SaveAsNoteFolderPicker: () => null,
}));

vi.mock('@/features/chat/components/ExplainPopover', () => ({
  ExplainPopover: ({
    sourceText,
    academicMode,
    onClose,
    onSaveToAnnotation,
  }: {
    sourceText: string;
    academicMode?: boolean;
    onClose: () => void;
    onSaveToAnnotation?: (text: string) => void;
  }) => (
    <div data-testid="explain-popover" data-academic-mode={academicMode ? 'true' : 'false'}>
      <span data-testid="explain-source">{sourceText}</span>
      {onSaveToAnnotation && (
        <button type="button" onClick={() => onSaveToAnnotation('AI 精读笔记')}>
          存入批注
        </button>
      )}
      <button type="button" onClick={onClose}>
        关闭
      </button>
    </div>
  ),
}));

vi.mock('@/features/chat/components/TranslationPopover', () => ({
  TranslationPopover: ({
    sourceText,
    contextBefore,
    onSaveToAnnotation,
  }: {
    sourceText: string;
    contextBefore: string;
    onSaveToAnnotation?: (text: string) => void;
  }) => (
    <div data-testid="translate-popover" data-context-before={contextBefore}>
      <span>{sourceText}</span>
      {onSaveToAnnotation && (
        <button type="button" onClick={() => onSaveToAnnotation('译文批注')}>
          译文存入批注
        </button>
      )}
    </div>
  ),
}));

vi.mock('@/features/chat/services/selectionCardGeneration', () => ({
  generateCardsFromSelection: (...args: unknown[]) => generateCardsFromSelection(...args),
}));

import { PdfSelectionActions } from '../PdfSelectionActions';
import { parseSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { SelectionTargetSessionProvider } from '@/shared/selection/SelectionTargetSessionContext';
import { sharedPdfExcerptGuard } from '../../interop/pdfInteropBridge';

const SELECTED = '费曼路径积分表述';

function renderActions(props: Partial<React.ComponentProps<typeof PdfSelectionActions>> = {}, sessionId?: string) {
  // 阅读器根节点先于选区存在；延后一帧挂载，工具条才量得到定位容器
  const Host: React.FC = () => {
    const containerRef = React.useRef<HTMLDivElement>(null);
    const [mounted, setMounted] = React.useState(false);
    React.useEffect(() => setMounted(true), []);
    return (
      <div ref={containerRef} style={{ position: 'relative' }}>
        {/* 模拟 pdf.js 页面包裹层：resolveSelectionPage 靠 data-page-number 定位 */}
        <div data-page-number="3" className="textLayer">
          <span data-testid="page-text">{SELECTED}</span>
        </div>
        <SelectionTargetSessionProvider value={sessionId}>
        {mounted && (
          <PdfSelectionActions
            containerRef={containerRef}
            enabled
            isMobileLike={false}
            documentTitle="量子力学讲义"
            {...props}
          />
        )}
        </SelectionTargetSessionProvider>
      </div>
    );
  };
  return { ...render(<Host />), Host };
}

/** 在页面包裹层内建立真实 DOM 选区，让 resolveSelectionPage 解析出页码 3 */
function selectTextInsidePage() {
  const range = document.createRange();
  range.selectNodeContents(screen.getByTestId('page-text'));
  const domSelection = window.getSelection()!;
  domSelection.removeAllRanges();
  domSelection.addRange(range);
}

const button = (name: string) => screen.getByRole('button', { name, hidden: true });

beforeEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  generateCardsFromSelection.mockReset();
  saveAsNoteStart.mockReset();
  selectionToChatMock.mockReset();
  emitAutoExcerptMock.mockReset();
  sharedPdfExcerptGuard.reset();
  selectionState = {
    selectedText: SELECTED,
    selectionRect: { top: 200, left: 100, width: 120, height: 20, bottom: 220 },
    isVisible: true,
    contextBefore: '前文',
    contextAfter: '后文',
    clear: vi.fn(),
  };
});

describe('PdfSelectionActions mounting', () => {
  it('renders nothing while the text layer is off', () => {
    renderActions({ enabled: false });
    expect(screen.queryByRole('toolbar', { hidden: true })).toBeNull();
  });

  it('renders nothing when there is no active selection', () => {
    selectionState = { ...selectionState, isVisible: false, selectedText: '', selectionRect: null };
    renderActions();
    expect(screen.queryByRole('toolbar', { hidden: true })).toBeNull();
  });

  it('shows only the capabilities the reader actually wired', () => {
    renderActions();
    for (const label of ['复制', '解释', '翻译', '保存为笔记', '制卡', '添加到聊天']) {
      expect(button(label)).toBeEnabled();
    }
  });

  it('mounts exactly one toolbar — learning actions live on a single surface', () => {
    renderActions();
    // 单工具条契约：学习动作只由这一条共享 SelectionToolbar 承载；
    // viewer 内建 ds-highlight-menu 只留高亮选色 + 复制（由 source contract 锁定）
    expect(screen.getAllByRole('toolbar', { hidden: true })).toHaveLength(1);
  });
});

describe('auto-excerpt selection gestures', () => {
  function selectExcerpt(text = SELECTED) {
    const span = screen.getByTestId('page-text');
    span.textContent = text;
    span.parentElement!.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 800 }) as DOMRect;
    const range = document.createRange();
    range.selectNodeContents(span);
    range.getClientRects = () => [{ left: 40, top: 80, width: 200, height: 20 }] as unknown as DOMRectList;
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return span;
  }

  it('emits only a completed text-layer selection, never toggling on or re-rendering a stale selection', () => {
    const view = renderActions({ interopResourceId: 'pdf_a', autoExcerptActive: true });
    const span = screen.getByTestId('page-text');
    expect(emitAutoExcerptMock).not.toHaveBeenCalled();
    fireEvent.mouseDown(span, { clientX: 40, clientY: 80 });
    selectExcerpt();
    fireEvent.mouseUp(span, { clientX: 240, clientY: 80 });
    expect(emitAutoExcerptMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: SELECTED, anchor: expect.objectContaining({ resourceId: 'pdf_a', page: 3 }),
    }));
    view.rerender(<view.Host />);
    fireEvent.mouseUp(button('复制'));
    expect(emitAutoExcerptMock).toHaveBeenCalledTimes(1);
  });

  it('ignores simple clicks, whitespace double-clicks, one character and programmatic clear', () => {
    renderActions({ interopResourceId: 'pdf_a', autoExcerptActive: true });
    const span = selectExcerpt();
    fireEvent.mouseDown(span);
    fireEvent.mouseUp(span);
    for (const text of [' ', '字']) {
      fireEvent.mouseDown(span);
      selectExcerpt(text);
      fireEvent.mouseUp(span, { detail: 2, clientX: 50 });
    }
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    expect(emitAutoExcerptMock).not.toHaveBeenCalled();
  });

  it('unmounting an unrelated selection toolbar does not cancel another viewer drag', () => {
    const view = renderActions({ interopResourceId: 'pdf_a' });
    sharedPdfExcerptGuard.beginDrag();
    view.unmount();
    expect(sharedPdfExcerptGuard.isDragging()).toBe(true);
    sharedPdfExcerptGuard.endDrag();
  });
});

describe('save as note', () => {
  it('opens the folder picker flow with the document title as provenance', () => {
    renderActions();
    fireEvent.click(button('保存为笔记'));

    expect(saveAsNoteStart).toHaveBeenCalledWith({
      content: `> 量子力学讲义\n\n${SELECTED}`,
    });
  });

  it('omits the quote line when the document has no title', () => {
    renderActions({ documentTitle: undefined });
    fireEvent.click(button('保存为笔记'));
    expect(saveAsNoteStart).toHaveBeenCalledWith({ content: SELECTED });
  });

  it('consumes resolveFallbackLocator for EPUB chapter provenance and origin locator', () => {
    renderActions({
      selectionKind: 'epub',
      selectionSourceId: 'file_epub_1',
      documentTitle: '量子力学导论',
      resolveFallbackLocator: () => 'chapter:4',
    });
    fireEvent.click(button('保存为笔记'));

    expect(saveAsNoteStart).toHaveBeenCalledWith(expect.objectContaining({
      title: SELECTED,
      content: expect.stringContaining('第 4 章'),
      origin: expect.objectContaining({
        kind: 'resource',
        resourceId: 'file_epub_1',
        locator: 'chapter:4',
        title: '量子力学导论',
      }),
    }));
  });
});

describe('explain / translate results', () => {
  it('opens the explain panel inline and yields the toolbar to it', async () => {
    renderActions();
    act(() => {
      fireEvent.click(button('解释'));
    });

    expect((await screen.findByTestId('explain-source')).textContent).toBe(SELECTED);
    expect(screen.queryByRole('toolbar', { hidden: true })).toBeNull();
  });

  it('brings the toolbar back when the reader selects a different passage', async () => {
    const view = renderActions();
    act(() => {
      fireEvent.click(button('翻译'));
    });
    await screen.findByTestId('translate-popover');
    expect(screen.queryByRole('toolbar', { hidden: true })).toBeNull();

    // 同一组件实例重渲染（面板状态保留），选区换成另一段
    selectionState = { ...selectionState, selectedText: '另一段原文' };
    view.rerender(<view.Host />);
    expect(screen.getByTestId('translate-popover')).toBeTruthy();
    expect(screen.getAllByRole('toolbar', { hidden: true })).toHaveLength(1);
  });

  it('passes the surrounding context to the translation popover', async () => {
    renderActions();
    act(() => {
      fireEvent.click(button('翻译'));
    });

    const popover = await screen.findByTestId('translate-popover');
    expect(popover.textContent).toBe(SELECTED);
    expect(popover.getAttribute('data-context-before')).toBe('前文');
  });

  it('closes the panel from the popover close button (no second close on the panel)', () => {
    renderActions();
    act(() => {
      fireEvent.click(button('解释'));
    });
    act(() => {
      expect(screen.getAllByRole('button', { name: '关闭', hidden: true })).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: '关闭', hidden: true }));
    });

    expect(screen.queryByTestId('explain-popover')).toBeNull();
  });

  it('shows results in an inline region, never a modal dialog', () => {
    renderActions();
    act(() => {
      fireEvent.click(button('翻译'));
    });
    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
    expect(screen.getByRole('region', { hidden: true })).toBeTruthy();
  });
});

describe('cards and chat handoff', () => {
  it('routes card generation through the shared selection pipeline', async () => {
    renderActions();
    fireEvent.click(button('制卡'));

    await waitFor(() => expect(generateCardsFromSelection).toHaveBeenCalledTimes(1));
    const input = generateCardsFromSelection.mock.calls[0][0];
    expect(input.selectedText).toBe(SELECTED);
    expect(input.contextBefore).toBe('前文');
    expect(input.contextAfter).toBe('后文');
  });

  it('keeps equal quotes on the same page distinct and saves the same region to the note', async () => {
    const view = renderActions({ selectionSourceId: 'file_lecture', interopResourceId: 'file_lecture' }, 'session_from_reader');
    const page = screen.getByTestId('page-text').parentElement!;
    page.getBoundingClientRect = () => new DOMRect(0, 0, 500, 1000);
    for (const y of [100, 600]) {
      selectTextInsidePage();
      const range = window.getSelection()!.getRangeAt(0);
      range.getClientRects = () => [new DOMRect(50, y, 150, 50)] as unknown as DOMRectList;
      selectionState = { ...selectionState, isVisible: true, selectionRect: { top: y, left: 50, width: 150, height: 50, bottom: y + 50 } };
      view.rerender(<view.Host />);
      fireEvent.click(button('添加到聊天'));
      if (y === 100) {
        await waitFor(() => expect(selectionToChatMock).toHaveBeenCalledTimes(1));
        window.getSelection()!.removeAllRanges();
        selectionState = { ...selectionState, isVisible: false };
        view.rerender(<view.Host />);
      }
    }
    fireEvent.click(button('保存为笔记'));
    await waitFor(() => expect(selectionToChatMock).toHaveBeenCalledTimes(2));
    const calls = selectionToChatMock.mock.calls.map(([call]) => call);
    for (const [index, call] of calls.entries()) {
      expect(call).toMatchObject({
        text: SELECTED, targetSessionId: 'session_from_reader', source: { locator: 'page:3' },
      });
      expect(parseSemanticAnchor(call.source.anchorUri)).toMatchObject({
        kind: 'pdf', resourceId: 'file_lecture', page: 3, quote: SELECTED,
        rect: { x: 0.1, y: index === 0 ? 0.1 : 0.6, w: 0.3, h: 0.05 },
      });
    }
    expect(saveAsNoteStart.mock.calls[0][0].origin.anchorUri).toBe(calls[1].source.anchorUri);
    expect(saveAsNoteStart.mock.calls[0][0].content).toContain(`> ${SELECTED}\n> — [量子力学讲义 · p.3](${calls[1].source.anchorUri})`);
  });

  it('sends the selection snapshot with its page locator (not the whole document) when the resource is known', async () => {
    const onQuoteToChat = vi.fn();
    renderActions({ onQuoteToChat, selectionSourceId: 'file_lecture' });
    selectTextInsidePage();

    const prefills: CustomEvent[] = [];
    const prefillListener = (e: Event) => prefills.push(e as CustomEvent);
    window.addEventListener('PREFILL_CHAT_INPUT', prefillListener);
    // 只有一个「添加到聊天」入口，不再与「引用到聊天」并存
    expect(screen.queryByRole('button', { name: '引用到聊天' })).toBeNull();
    fireEvent.click(button('添加到聊天'));
    window.removeEventListener('PREFILL_CHAT_INPUT', prefillListener);

    await waitFor(() => expect(selectionToChatMock).toHaveBeenCalledWith({
      text: SELECTED,
      source: { kind: 'pdf', sourceId: 'file_lecture', locator: 'page:3', title: '量子力学讲义' },
    }));
    // 不再走整文档引用（会丢失选区），也不走纯文本 PREFILL
    expect(onQuoteToChat).not.toHaveBeenCalled();
    expect(prefills).toHaveLength(0);
  });

  it('falls back to the PREFILL_CHAT_INPUT wrapper when no locator callback is wired', () => {
    renderActions();
    const events: CustomEvent[] = [];
    const listener = (e: Event) => events.push(e as CustomEvent);
    window.addEventListener('PREFILL_CHAT_INPUT', listener);
    fireEvent.click(button('添加到聊天'));
    window.removeEventListener('PREFILL_CHAT_INPUT', listener);

    expect(events).toHaveLength(1);
    expect(events[0].detail).toEqual({
      content: SELECTED,
      autoSend: false,
      sourceName: '量子力学讲义',
    });
  });

  it('falls back to PREFILL when the callback exists but the page cannot be resolved', () => {
    const onQuoteToChat = vi.fn();
    renderActions({ onQuoteToChat });
    // 不建 DOM 选区：resolveSelectionPage 拿不到页码，locator 语义不成立

    const events: CustomEvent[] = [];
    const listener = (e: Event) => events.push(e as CustomEvent);
    window.addEventListener('PREFILL_CHAT_INPUT', listener);
    fireEvent.click(button('添加到聊天'));
    window.removeEventListener('PREFILL_CHAT_INPUT', listener);

    expect(onQuoteToChat).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    // 降级不丢来源标注（documentTitle → sourceName），也不伪造页码
    expect(events[0].detail).toEqual({
      content: SELECTED,
      autoSend: false,
      sourceName: '量子力学讲义',
    });
  });

  it('never dispatches the raw CHAT_V2_SET_INPUT channel from the reader', () => {
    renderActions();
    const rawInputs: CustomEvent[] = [];
    const prefills: CustomEvent[] = [];
    const rawListener = (e: Event) => rawInputs.push(e as CustomEvent);
    const prefillListener = (e: Event) => prefills.push(e as CustomEvent);
    window.addEventListener('CHAT_V2_SET_INPUT', rawListener);
    window.addEventListener('PREFILL_CHAT_INPUT', prefillListener);
    fireEvent.click(button('添加到聊天'));
    window.removeEventListener('CHAT_V2_SET_INPUT', rawListener);
    window.removeEventListener('PREFILL_CHAT_INPUT', prefillListener);

    // PREFILL 确实发出 → 点击走完了派发路径，「无裸通道」断言不是空转
    expect(prefills).toHaveLength(1);
    expect(rawInputs).toHaveLength(0);
  });
});

describe('academic paper reading upgrades (reflow, lenses, pin-to-annotation, shortcuts)', () => {
  it('reflows cross-line hyphenated PDF text before explain/translate and keeps toolbar hidden while open', async () => {
    selectionState = {
      ...selectionState,
      selectedText: 'Trans-\nformer architec-\nture',
    };
    renderActions();
    act(() => {
      fireEvent.click(button('解释'));
    });

    const popover = await screen.findByTestId('explain-popover');
    expect(popover.getAttribute('data-academic-mode')).toBe('true');
    expect(screen.getByTestId('explain-source').textContent).toBe('Transformer architecture');
    // 即使原始选区含跨行断词，归一化比对后工具条仍正确让位
    expect(screen.queryByRole('toolbar', { hidden: true })).toBeNull();
  });

  it('pins AI explanation or translation back into the PDF highlight note with resolved page', async () => {
    const onPinToAnnotation = vi.fn();
    renderActions({ onPinToAnnotation });
    selectTextInsidePage();

    act(() => {
      fireEvent.click(button('解释'));
    });
    const pinBtn = await screen.findByRole('button', { name: '存入批注', hidden: true });
    fireEvent.click(pinBtn);

    expect(onPinToAnnotation).toHaveBeenCalledWith({
      sourceText: SELECTED,
      noteText: 'AI 精读笔记',
      page: 3,
    });
  });

  it('opens translation / explain panel when triggered via T / E single-key shortcut event', async () => {
    const view = renderActions();
    const containerEl = view.container.firstElementChild as HTMLElement;

    act(() => {
      containerEl.dispatchEvent(
        new CustomEvent('pdf-selection-trigger-action', {
          detail: { action: 'translate', text: 'Self-\nattention mechanism' },
        }),
      );
    });

    const popover = await screen.findByTestId('translate-popover');
    expect(popover.textContent).toContain('Self-attention mechanism');
  });

  it('keeps study actions visible without a desktop drag handle in the phone layout', () => {
    const view = renderActions({ isMobileLike: true, interopResourceId: 'res_pdf_1' });
    selectTextInsidePage();
    view.rerender(<view.Host />);
    const toolbar = view.container.querySelector('[data-selection-toolbar]')!;
    expect(toolbar).toHaveClass('ds-pdf__selection-grid');
    expect(toolbar.querySelector('[draggable="true"]')).toBeNull();
    expect(toolbar.querySelectorAll('button').length).toBeGreaterThanOrEqual(8);
  });

  it('keeps a quick card draft while the region picker temporarily owns the reader', async () => {
    const props = { headerSlot: <span>colors</span>, suspended: false };
    const view = renderActions(props);
    selectTextInsidePage();
    expect(button('添加到聊天')).toBeEnabled();
    expect(screen.queryByRole('button', { name: '快速闪卡' })).toBeNull();
    fireEvent.click(button('更多'));
    fireEvent.click(await screen.findByRole('menuitem', { name: '快速闪卡' }));
    const front = await screen.findByTestId('pdf-quick-card-front');
    fireEvent.change(front, { target: { value: '未保存的编辑' } });
    selectionState = { ...selectionState, isVisible: false };
    props.suspended = true;
    view.rerender(<view.Host />);
    expect(front).not.toBeVisible();
    props.suspended = false;
    view.rerender(<view.Host />);
    expect(front).toBeVisible();
    expect(front).toHaveValue('未保存的编辑');
  });

  it('merges highlight headerSlot and draggable excerpt chip into a single SelectionToolbar popover', () => {
    selectionState = { ...selectionState, isVisible: false };
    const view = renderActions({
      interopResourceId: 'res_pdf_1',
      headerSlot: <span data-testid="mock-highlight-strip">highlight-colors</span>,
    });
    selectTextInsidePage();
    selectionState = { ...selectionState, isVisible: true };
    view.rerender(<view.Host />);

    const toolbars = view.container.querySelectorAll('[data-selection-toolbar]');
    expect(toolbars).toHaveLength(1);
    const singleToolbar = toolbars[0] as HTMLElement;
    expect(singleToolbar.querySelector('[data-testid="mock-highlight-strip"]')).not.toBeNull();
    const dragChip = singleToolbar.querySelector('[data-testid="pdf-excerpt-drag-chip"]') as HTMLElement | null;
    expect(dragChip).not.toBeNull();
    expect(dragChip?.getAttribute('draggable')).toBe('true');

    // Drag handle mousedown must NOT be preventDefault()'d so HTML5 drag-to-mindmap still initiates
    const mouseDownEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    dragChip!.dispatchEvent(mouseDownEvent);
    expect(mouseDownEvent.defaultPrevented).toBe(false);
  });
});
