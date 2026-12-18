import React, { createRef } from 'react';
import { editorViewCtx } from '@milkdown/kit/core';
import { NodeSelection } from '@milkdown/prose/state';
import type { EditorView as ProseEditorView } from '@milkdown/prose/view';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { addTypedEventListener } from '@/events';
import { setupMilkdownTimers } from './milkdownTimers';

setupMilkdownTimers();

const dstuMocks = vi.hoisted(() => ({
  notes: new Map<string, { id: string; title: string; content: string; path?: string }>(),
}));

vi.mock('@/dstu/adapters/notesDstuAdapter', () => ({
  notesDstuAdapter: {
    listNotes: vi.fn(async () => ({
      ok: true,
      value: Array.from(dstuMocks.notes.values()).map((n) => ({
        id: n.id,
        name: n.title,
        path: n.path ?? `/${n.id}`,
        type: 'note',
      })),
    })),
    getNoteContent: vi.fn(async (noteId: string) => {
      const hit = dstuMocks.notes.get(noteId);
      if (!hit) {
        return { ok: false, error: { code: 'NOT_FOUND', message: 'Note not found' } };
      }
      return { ok: true, value: hit.content };
    }),
    searchNotes: vi.fn(async () => ({ ok: true, value: [] })),
  },
}));

vi.mock('@/dstu', () => ({
  dstu: {
    watch: () => () => {},
    list: vi.fn(async () => ({
      ok: true,
      value: Array.from(dstuMocks.notes.values()).map((n) => ({
        id: n.id,
        name: n.title,
        path: n.path ?? `/${n.id}`,
        type: 'note',
      })),
    })),
    getContent: vi.fn(async (pathOrId: string) => {
      const normalized = pathOrId.replace(/^\/+/, '');
      const hit = dstuMocks.notes.get(normalized) ?? dstuMocks.notes.get(pathOrId);
      if (!hit) {
        return { ok: false, error: { code: 'NOT_FOUND', message: 'Note not found' } };
      }
      return { ok: true, value: hit.content };
    }),
  },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/shared/debug/channels/crepeEditor', () => ({
  emitCrepeDebug: vi.fn(),
  captureDOMSnapshot: vi.fn(),
}));

vi.mock('@/shared/debug/channels/crepeImageUpload', () => ({
  emitImageUploadDebug: vi.fn(),
  captureDOMInfo: vi.fn(),
  captureImageBlockSnapshot: vi.fn(),
}));

vi.mock('@/debug-panel/events/NotesOutlineDebugChannel', () => ({
  emitOutlineDebugLog: vi.fn(),
  emitOutlineDebugSnapshot: vi.fn(),
}));

vi.mock('@/debug-panel/debugMasterSwitch', () => ({
  debugMasterSwitch: { isEnabled: () => false },
  debugLog: { log: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

import { CrepeEditor } from '../CrepeEditor';
import { createOfficialDiffAdapter } from '../officialDiffAdapter';
import {
  clearTransclusionCache,
  MATH_LIVE_PREVIEW_PLUGIN_KEY,
  officialEditorExtensionEntries,
  TABLE_ENHANCEMENTS_PLUGIN_KEY,
  transclusionPluginKey,
} from '../plugins';
import { clearTableEnhancementsWidthCache } from '../plugins/tableEnhancements';
import { invalidateNoteContentCache } from '../plugins/wikilink/noteContent';
import type { CrepeEditorApi, CrepeSetMarkdownOptions } from '../types';

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(640);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(420);
});

beforeEach(() => {
  dstuMocks.notes.clear();
  clearTransclusionCache();
  invalidateNoteContentCache();
  clearTableEnhancementsWidthCache();
});

afterEach(() => {
  cleanup();
  clearTransclusionCache();
  invalidateNoteContentCache();
  clearTableEnhancementsWidthCache();
});

afterAll(() => {
  vi.restoreAllMocks();
});

async function mountRealCrepeEditor(props: {
  noteId?: string;
  defaultValue: string;
  readonly?: boolean;
}) {
  const apiRef = createRef<CrepeEditorApi>();
  let readyApi: CrepeEditorApi | null = null;

  const rendered = render(
    <CrepeEditor
      ref={apiRef}
      noteId={props.noteId ?? 'note-host'}
      defaultValue={props.defaultValue}
      readonly={props.readonly}
      onReady={(api) => {
        readyApi = api;
      }}
    />,
  );

  await waitFor(
    () => {
      expect(readyApi).not.toBeNull();
    },
    { timeout: 15_000 },
  );

  const crepe = readyApi!.getCrepe()!;
  const view = crepe.editor.ctx.get(editorViewCtx) as ProseEditorView;

  return {
    ...rendered,
    api: readyApi!,
    crepe,
    view,
  };
}

describe('Study Editor Plugins End-to-End Assembly (<CrepeEditor>)', () => {
  it('mounts transclusion, mathLivePreview, and tableEnhancements plugins onto live CrepeEditor instances', async () => {
    const { view, unmount } = await mountRealCrepeEditor({
      noteId: 'note-probe',
      defaultValue: '# 总装探针\n\n正文段落。\n',
    });

    const pluginKeys = view.state.plugins.map((p) => (p as unknown as { key?: string }).key ?? '');
    const transclusionRawKey = (transclusionPluginKey as unknown as { key: string }).key;
    const mathRawKey = (MATH_LIVE_PREVIEW_PLUGIN_KEY as unknown as { key: string }).key;
    const tableRawKey = (TABLE_ENHANCEMENTS_PLUGIN_KEY as unknown as { key: string }).key;

    expect(pluginKeys).toContain(transclusionRawKey);
    expect(pluginKeys).toContain(mathRawKey);
    expect(pluginKeys).toContain(tableRawKey);

    // Ensure study enhancement plugins are positioned ahead of Milkdown's trailing baseKeymap
    const tableIdx = pluginKeys.indexOf(tableRawKey);
    const trackerIdx = pluginKeys.findIndex((k) => k.startsWith('MILKDOWN_STATE_TRACKER'));
    expect(tableIdx).toBeGreaterThanOrEqual(0);
    if (trackerIdx >= 0) {
      expect(tableIdx).toBeLessThan(trackerIdx);
    }

    unmount();
  }, 30_000);

  it('automatically renders ![[目标笔记#章节]] in-place transclusion cards, guards self-cycles, and jumps to source on click', async () => {
    dstuMocks.notes.set('note-target', {
      id: 'note-target',
      title: '目标笔记',
      content: [
        '# 目标笔记总览',
        '',
        '导言段落不应出现在章节嵌入中。',
        '',
        '## 章节',
        '',
        '拉格朗日乘数法用于在等式约束下求解多元函数极值。',
        '',
        '嵌套透视引用 ![[次级笔记#附录]] 应被展平为静态标签。',
        '',
        '## 后续章节',
        '',
        '后续章节正文不应泄漏。',
      ].join('\n'),
    });
    dstuMocks.notes.set('note-current', {
      id: 'note-current',
      title: '当前笔记',
      content: '# 当前笔记\n\n自身内容。',
    });

    const sourceMd = [
      '# 数学分析笔记',
      '',
      '![[目标笔记#章节]]',
      '',
      '![[当前笔记]]',
      '',
    ].join('\n');

    const openDetails: Array<Record<string, unknown>> = [];
    const disposeOpenListener = addTypedEventListener<Record<string, unknown>>(
      'DSTU_OPEN_NOTE',
      (detail) => {
        openDetails.push(detail);
      },
    );

    try {
      const { container, api, rerender, unmount } = await mountRealCrepeEditor({
        noteId: 'note-current',
        defaultValue: sourceMd,
      });

      await waitFor(() => {
        const readyCard = container.querySelector<HTMLElement>(
          '[data-testid="crepe-transclusion-card"][data-embed-target="目标笔记"][data-embed-state="ready"]',
        );
        expect(readyCard).not.toBeNull();
      });

      const targetCard = container.querySelector<HTMLElement>(
        '[data-testid="crepe-transclusion-card"][data-embed-target="目标笔记"]',
      )!;
      expect(targetCard.getAttribute('data-embed-heading')).toBe('章节');
      expect(targetCard.querySelector('.crepe-transclusion-pill-text')?.textContent).toBe('目标笔记 · #章节');
      expect(targetCard.textContent).toContain('拉格朗日乘数法用于在等式约束下求解多元函数极值。');
      expect(targetCard.textContent).toContain('[次级笔记#附录]');
      expect(targetCard.textContent).not.toContain('后续章节正文不应泄漏');
      expect(targetCard.textContent).not.toContain('导言段落不应出现在章节嵌入中');

      // Self-referential whole-note embed (even when referenced by title) is blocked cleanly
      await waitFor(() => {
        const selfCard = container.querySelector<HTMLElement>(
          '[data-testid="crepe-transclusion-card"][data-embed-target="当前笔记"][data-embed-state="cycle"]',
        );
        expect(selfCard).not.toBeNull();
      });

      // Underlying Markdown stays 100% lossless
      const serialized = api.getMarkdown();
      expect(serialized).toContain('![[目标笔记#章节]]');
      expect(serialized).toContain('![[当前笔记]]');

      // Clicking "Jump to source" dispatches standard DSTU_OPEN_NOTE event
      const jumpBtn = targetCard.querySelector<HTMLButtonElement>('[data-testid="crepe-transclusion-jump"]');
      expect(jumpBtn).not.toBeNull();
      fireEvent.click(jumpBtn!);

      expect(openDetails).toHaveLength(1);
      expect(openDetails[0]).toMatchObject({
        noteId: 'note-target',
        source: 'wikilink',
        target: '目标笔记',
        heading: '章节',
      });

      // Toggling readonly mode keeps transclusion card intact without MilkdownError
      rerender(
        <CrepeEditor
          noteId="note-current"
          defaultValue={sourceMd}
          readonly
        />,
      );
      expect(
        container.querySelector('[data-testid="crepe-transclusion-card"][data-embed-target="目标笔记"]'),
      ).not.toBeNull();

      unmount();
    } finally {
      disposeOpenListener();
    }
  }, 30_000);

  it('round-trips GFM tables containing $P(A | B)$ losslessly without cell splitting and supports column resize', async () => {
    const initialTableMd = [
      '| 概念 | 条件概率公式 | 备注说明 |',
      '| :--- | :--- | :--- |',
      '| 贝叶斯定理 | $P(A | B) = \\frac{P(A \\cap B)}{P(B)}$ | 后验概率推导 |',
      '',
      '表格外绝对值保持原样：$|x| + |y| \\ge |x + y|$。',
      '',
    ].join('\n');

    const { container, api, view, unmount } = await mountRealCrepeEditor({
      noteId: 'note-bayes',
      defaultValue: initialTableMd,
    });

    // Verify table was NOT split into 4 columns by raw `|` inside `$P(A | B)$`
    const contentTable =
      container.querySelector<HTMLTableElement>('.milkdown-table-block table.children') ??
      container.querySelector<HTMLTableElement>('.ProseMirror table:not(.drag-preview table)');
    expect(contentTable).not.toBeNull();
    const rows = Array.from(contentTable!.querySelectorAll('tr'));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.children).toHaveLength(3);
    expect(rows[1]!.children).toHaveLength(3);

    // Verify math_inline node inside table cell was normalized to `\vert` while prose math outside kept `|`
    const mathValues: string[] = [];
    view.state.doc.descendants((node) => {
      if (node.type.name === 'math_inline') {
        mathValues.push(String(node.attrs.value ?? ''));
      }
      return true;
    });
    expect(mathValues[0]).toBe('P(A \\vert B) = \\frac{P(A \\cap B)}{P(B)}');
    expect(mathValues[1]).toBe('|x| + |y| \\ge |x + y|');

    // Verify column resize handles mount outside tbody and keep GFM export lossless after drag
    await waitFor(() => {
      expect(container.querySelectorAll('.ds-table-col-resizer').length).toBe(3);
    });
    const grip0 = container.querySelector<HTMLElement>('.ds-table-col-resizer[data-col-index="0"]')!;
    const initialCellWidth = contentTable!.querySelector('th')?.offsetWidth ?? 140;
    fireEvent.mouseDown(grip0, { button: 0, clientX: 140 });
    fireEvent.mouseMove(window, { clientX: 230 });
    fireEvent.mouseUp(window, { clientX: 230 });

    expect(contentTable!.dataset.dsHasColWidths).toBe('true');
    expect(contentTable!.style.getPropertyValue('--ds-table-col-0-width')).toBe(
      `${initialCellWidth + 90}px`,
    );

    const exported = api.getMarkdown();
    expect(exported).toContain('$P(A \\vert B) = \\frac{P(A \\cap B)}{P(B)}$');
    expect(exported).toContain('$|x| + |y| \\ge |x + y|$');
    expect(exported).not.toContain('colwidth');

    // Programmatic setMarkdown with another unescaped pipe formula inside GFM table also round-trips losslessly
    const secondTableMd = [
      '| 定理 | 表达式 |',
      '| --- | --- |',
      '| 全概率 | $P(B | A_i)$ |',
      '',
    ].join('\n');
    act(() => {
      expect(api.setMarkdown(secondTableMd)).toBe(true);
    });

    const updatedExport = api.getMarkdown();
    expect(updatedExport).toContain('$P(B \\vert A_i)$');
    const updatedTable =
      container.querySelector<HTMLTableElement>('.milkdown-table-block table.children') ??
      container.querySelector<HTMLTableElement>('.ProseMirror table');
    const updatedRows = updatedTable ? Array.from(updatedTable.querySelectorAll('tr')) : [];
    expect(updatedRows[1]?.children).toHaveLength(2);

    unmount();
  }, 30_000);

  it('mounts inline math live preview with IME Enter guard and leaves zero DOM or observer residue on destroy', async () => {
    const disconnectSpy = vi.spyOn(MutationObserver.prototype, 'disconnect');

    const { container, view, unmount } = await mountRealCrepeEditor({
      noteId: 'note-inline-math',
      defaultValue: '量子态内积 $\\langle \\psi \\vert \\phi \\rangle$ 归一化。\n',
    });

    const wrapper = container.querySelector<HTMLElement>('.crepe-editor-wrapper')!;
    const milkdownRoot = container.querySelector<HTMLElement>('.milkdown') ?? wrapper;
    expect(wrapper).not.toBeNull();

    // Select the math_inline node so Crepe opens (or prepares) its inline LaTeX tooltip
    let mathPos = -1;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'math_inline') {
        mathPos = pos;
        return false;
      }
      return true;
    });
    expect(mathPos).toBeGreaterThanOrEqual(0);

    act(() => {
      view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, mathPos)));
    });

    // Ensure `.milkdown-latex-inline-edit` is visible (`data-show="true"`) in JSDOM
    let popup = milkdownRoot.querySelector<HTMLElement>('.milkdown-latex-inline-edit');
    if (!popup) {
      popup = document.createElement('div');
      popup.className = 'milkdown-latex-inline-edit';
      const innerEditor = document.createElement('div');
      innerEditor.className = 'ProseMirror';
      innerEditor.textContent = '\\frac{1}{\\sqrt{2}}';
      popup.appendChild(innerEditor);
      milkdownRoot.appendChild(popup);
    }
    popup.setAttribute('data-show', 'true');

    await waitFor(() => {
      const preview = popup!.querySelector<HTMLElement>('.crepe-math-live-preview');
      expect(preview).not.toBeNull();
      expect(preview!.querySelector('.katex')).not.toBeNull();
    });

    // Verify IME Enter guard blocks premature submission while composing inside `.milkdown-latex-inline-edit`
    const innerInput =
      popup.querySelector<HTMLElement>('.ProseMirror, input, textarea') ?? popup;
    let bubbleReachedParent = false;
    const bubbleProbe = () => {
      bubbleReachedParent = true;
    };
    popup.addEventListener('keydown', bubbleProbe);

    innerInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    const imeEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    innerInput.dispatchEvent(imeEnter);
    expect(bubbleReachedParent).toBe(false);
    expect(imeEnter.defaultPrevented).toBe(false);

    innerInput.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    popup.removeEventListener('keydown', bubbleProbe);

    const disconnectsBeforeUnmount = disconnectSpy.mock.calls.length;

    // Unmount and assert synchronous zero-residue cleanup
    unmount();

    expect(disconnectSpy.mock.calls.length).toBeGreaterThan(disconnectsBeforeUnmount);
    expect(document.querySelector('.crepe-math-live-preview')).toBeNull();
    expect(document.querySelector('[data-has-live-preview]')).toBeNull();

    disconnectSpy.mockRestore();
  }, 30_000);

  it('inherits host wikilink config for ^blockId transclusion and keeps purpose="diff" review isolated', async () => {
    dstuMocks.notes.set('note-lemma', {
      id: 'note-lemma',
      title: '引理卡片库',
      content: [
        '# 引理集',
        '',
        '<!-- ds:block-id=blk_cauchy_01 -->',
        '柯西-施瓦茨不等式：内积的绝对值不超过范数乘积。',
      ].join('\n'),
    });

    const hostGetNotes = vi.fn(() => [
      { id: 'note-lemma', title: '引理卡片库', path: '/math/note-lemma' },
    ]);
    const hostResolve = vi.fn((target: string) =>
      target === '引理卡片库'
        ? { resolved: true, noteId: 'note-lemma' }
        : { resolved: false, noteId: null },
    );

    const ready = vi.fn();
    const { container, unmount } = render(
      <CrepeEditor
        noteId="note-host-wikilink"
        defaultValue={'![[引理卡片库#^blk_cauchy_01]]\n'}
        plugins={{
          wikilink: {
            getNotes: hostGetNotes,
            resolve: hostResolve,
          },
        }}
        onReady={ready}
      />,
    );

    await waitFor(() => expect(ready).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    await waitFor(() => {
      const card = container.querySelector<HTMLElement>(
        '[data-testid="crepe-transclusion-card"][data-embed-block-id="blk_cauchy_01"][data-embed-state="ready"]',
      );
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain('柯西-施瓦茨不等式：内积的绝对值不超过范数乘积。');
    });

    expect(hostResolve).toHaveBeenCalledWith('引理卡片库');
    unmount();

    // Verify Official Diff review projection (`purpose = 'diff'`) stays completely isolated and error-free
    const diffRoot = document.createElement('div');
    document.body.appendChild(diffRoot);
    const diffErrors: unknown[] = [];
    const adapter = await createOfficialDiffAdapter({
      root: diffRoot,
      baseline: '# 定理\n\n旧表述。\n',
      target: '# 定理\n\n新表述。\n',
      extensions: officialEditorExtensionEntries,
      onDecision: async () => undefined,
      onError: (err) => diffErrors.push(err),
    });

    try {
      expect(diffErrors).toHaveLength(0);
      expect(adapter.pending().length).toBeGreaterThan(0);
      await adapter.acceptAll();
      expect(adapter.crepe.getMarkdown()).toContain('新表述。');
    } finally {
      await adapter.destroy();
      diffRoot.remove();
    }
  }, 30_000);

  it('preserves multi-column currency GFM tables without swallowing | and aligns normalizeMarkdown + createOfficialDiffAdapter ([P0-1], [P0-2], [P1-3])', async () => {
    const complexMd = [
      '# 预算与条件概率讲义',
      '',
      '![拓扑图](asset://localhost//Users%2Falice%2Fnotes_assets%2Ftopo.png)',
      '',
      '$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$',
      '',
      '| 品名 | 单价 | 总价 |',
      '| --- | --- | --- |',
      '| 教材 | $25 | $50 |',
      '',
      '> [!note] 条件概率速查',
      '> | 定理 | 公式 |',
      '> | --- | --- |',
      '> | 贝叶斯 | $P(A | B) = \\frac{P(AB)}{P(B)}$ |',
      '',
      '收尾锚点段落。',
      '',
    ].join('\n');

    const errorSpy = vi.spyOn(console, 'error');
    const { container, api, view, unmount } = await mountRealCrepeEditor({
      noteId: 'note-currency-and-diff',
      defaultValue: complexMd,
    });

    try {
      // 1. Verify 3-column currency table was NOT collapsed into 2 columns or polluted with `\vert`
      const tables = Array.from(
        container.querySelectorAll<HTMLTableElement>(
          '.milkdown-table-block table.children, .ProseMirror table:not(.drag-preview table)',
        ),
      );
      expect(tables.length).toBeGreaterThanOrEqual(2);
      const currencyRows = Array.from(tables[0]!.querySelectorAll('tr'));
      expect(currencyRows[0]?.children).toHaveLength(3);
      expect(currencyRows[1]?.children).toHaveLength(3);
      expect(currencyRows[1]?.children[1]?.textContent?.trim()).toBe('$25');
      expect(currencyRows[1]?.children[2]?.textContent?.trim()).toBe('$50');

      // 2. Verify Callout nested table preserved 2 columns and normalized `$P(A | B)$` -> `P(A \vert B)`
      const mathValues: string[] = [];
      view.state.doc.descendants((node) => {
        if (node.type.name === 'math_inline') {
          mathValues.push(String(node.attrs.value ?? ''));
        }
        return true;
      });
      expect(mathValues).toEqual(['P(A \\vert B) = \\frac{P(AB)}{P(B)}']);

      const editorExport = api.getMarkdown();
      expect(editorExport).not.toContain('25 \\vert');
      expect(editorExport).toContain('notes_assets/topo.png');

      // 3. `api.normalizeMarkdown` shares the exact same preprocessing pipeline without throwing
      const normalized = api.normalizeMarkdown!(complexMd);
      expect(normalized).toContain('notes_assets/topo.png');
      expect(normalized).toContain('$P(A \\vert B) = \\frac{P(AB)}{P(B)}$');
      expect(normalized).not.toContain('25 \\vert');

      // 4. `createOfficialDiffAdapter` parses the exact same canonical AST (0 pending diffs against normalized output)
      const diffRoot = document.createElement('div');
      document.body.appendChild(diffRoot);
      const diffErrors: unknown[] = [];
      const adapter = await createOfficialDiffAdapter({
        root: diffRoot,
        baseline: editorExport,
        target: complexMd,
        extensions: officialEditorExtensionEntries,
        onDecision: async () => undefined,
        onError: (err) => diffErrors.push(err),
      });
      try {
        expect(diffErrors).toHaveLength(0);
        expect(adapter.pending()).toHaveLength(0);
      } finally {
        await adapter.destroy();
        diffRoot.remove();
      }

      // 5. Ensure zero diagnostic self-cycle console.error pollution
      const diagErrors = errorSpy.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes('DIAG-SELF-CYCLE')),
      );
      expect(diagErrors).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
      unmount();
    }
  }, 30_000);

  it('exposes CrepeSetMarkdownOptions (addToHistory / emitChange) and avoids false dirty state on IME Escape cancel ([P1-4])', async () => {
    const onDocumentChange = vi.fn();
    const onChange = vi.fn();
    const apiRef = createRef<CrepeEditorApi>();
    let readyApi: CrepeEditorApi | null = null;

    const { unmount } = render(
      <CrepeEditor
        ref={apiRef}
        noteId="note-ime-dirty-guard"
        defaultValue=""
        onDocumentChange={onDocumentChange}
        onChange={onChange}
        onReady={(api) => {
          readyApi = api;
        }}
      />,
    );

    try {
      await waitFor(() => expect(readyApi).not.toBeNull(), { timeout: 15_000 });
      const api = readyApi!;
      const view = api.getCrepe()!.editor.ctx.get(editorViewCtx) as ProseEditorView;
      const pmDom = view.dom as HTMLElement;

      onDocumentChange.mockClear();
      onChange.mockClear();

      // 1. Empty paragraph CJK IME composition started (inserts ZWS placeholder) then canceled with Escape:
      //    must NOT mark the untouched note dirty!
      act(() => {
        pmDom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        pmDom.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true }),
        );
        pmDom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
      });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(350);
      });

      expect(onDocumentChange).toHaveBeenCalledTimes(0);
      expect(onChange).toHaveBeenCalledTimes(0);
      expect(api.getMarkdown()).toBe('');

      // 2. Programmatic silent `setMarkdown` with `{ addToHistory: false, emitChange: false }`
      const silentOpts: CrepeSetMarkdownOptions = { addToHistory: false, emitChange: false };
      act(() => {
        expect(api.setMarkdown('# 外部同步基线\n\n初始正文。\n', silentOpts)).toBe(true);
      });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(350);
      });

      expect(api.getMarkdown()).toContain('# 外部同步基线');
      expect(onDocumentChange).toHaveBeenCalledTimes(0);
      expect(onChange).toHaveBeenCalledTimes(0);

      // 3. Real IME committed text ("新增中文") immediately triggers `onDocumentChange` and debounced `onChange`
      act(() => {
        pmDom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        view.dispatch(view.state.tr.insertText('新增中文'));
        pmDom.dispatchEvent(
          new CompositionEvent('compositionend', { bubbles: true, data: '新增中文' }),
        );
      });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(350);
      });

      expect(onDocumentChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange.mock.calls[0]?.[0]).toContain('新增中文');

      // Some mobile keyboards blur the editor with a final word in the
      // document and never deliver a corresponding compositionend event.
      onDocumentChange.mockClear();
      onChange.mockClear();
      act(() => {
        pmDom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        view.dispatch(view.state.tr.insertText('NADPH'));
        pmDom.dispatchEvent(new FocusEvent('blur'));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      expect(onDocumentChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange.mock.calls[0]?.[0]).toContain('NADPH');
    } finally {
      unmount();
    }
  }, 30_000);
});
