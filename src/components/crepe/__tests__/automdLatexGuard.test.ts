import { Crepe, CrepeFeature } from '@milkdown/crepe';
import { editorViewCtx } from '@milkdown/kit/core';
import { inlineSyncConfig } from '@milkdown/plugin-automd';
import { NodeSelection, TextSelection } from '@milkdown/prose/state';
import type { EditorView } from '@milkdown/prose/view';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyCrepePlugins, createSafeAutomdShouldSyncNode } from '../plugins';
import {
  collapseNodeSelectionIfNeeded,
  createCrepeEditorApi,
  readCrepeMarkdownSafe,
} from '../crepeApiBuilder';
import { setupMilkdownTimers } from './milkdownTimers';

setupMilkdownTimers();

let origGetClientRects: typeof Range.prototype.getClientRects;
let origGetBoundingClientRect: typeof Range.prototype.getBoundingClientRect;

beforeAll(() => {
  origGetClientRects = Range.prototype.getClientRects;
  origGetBoundingClientRect = Range.prototype.getBoundingClientRect;
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

afterAll(() => {
  Range.prototype.getClientRects = origGetClientRects;
  Range.prototype.getBoundingClientRect = origGetBoundingClientRect;
});

async function mountLatexCrepe(markdown: string) {
  const root = document.createElement('div');
  document.body.append(root);
  const crepe = new Crepe({
    root,
    defaultValue: markdown,
    features: {
      [CrepeFeature.Latex]: true,
      [CrepeFeature.CodeMirror]: true,
      [CrepeFeature.Toolbar]: true,
      [CrepeFeature.BlockEdit]: true,
      [CrepeFeature.LinkTooltip]: true,
    },
    featureConfigs: {
      [CrepeFeature.Latex]: { katexOptions: { throwOnError: false } },
    },
  });
  applyCrepePlugins(crepe, { automd: true });
  await crepe.create();
  const view = crepe.editor.ctx.get(editorViewCtx);
  // Simulate focused editable view so automd's apply() runs its full check
  vi.spyOn(view, 'hasFocus').mockReturnValue(true);
  return {
    crepe,
    view,
    root,
    destroy: async () => {
      await crepe.destroy();
      root.remove();
      await vi.runOnlyPendingTimersAsync();
    },
  };
}

describe('P17: automd + CrepeFeature.Latex guard and safe markdown reading', () => {
  it('skips automd sync for paragraphs with $ / math_inline while preserving bold & formula integrity', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const f = await mountLatexCrepe('**Gauss** 定理 $E = mc^2$ 结论');
    try {
      const cfg = f.crepe.editor.ctx.get(inlineSyncConfig.key);
      expect(typeof cfg.shouldSyncNode).toBe('function');

      // Find math_inline node position and test editing right after it + updating its attribute
      let mathPos = -1;
      f.view.state.doc.descendants((node, pos) => {
        if (node.type.name === 'math_inline' && mathPos < 0) {
          mathPos = pos;
          return false;
        }
        return true;
      });
      expect(mathPos).toBeGreaterThan(0);

      // 1. Insert text adjacent to math_inline and type raw '$'
      const afterMath = mathPos + 1;
      expect(() => {
        f.view.dispatch(f.view.state.tr.insertText(' $\\nabla \\cdot E$', afterMath));
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(performance.now());
        }
      }).not.toThrow();

      // 2. Select math_inline via NodeSelection and update value (LatexInlineTooltip confirm path)
      expect(() => {
        f.view.dispatch(
          f.view.state.tr.setSelection(NodeSelection.create(f.view.state.doc, mathPos)),
        );
        f.view.dispatch(
          f.view.state.tr.setNodeAttribute(mathPos, 'value', '\\Phi = \\frac{Q}{\\varepsilon_0}'),
        );
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(performance.now());
        }
      }).not.toThrow();

      const md = f.crepe.getMarkdown();
      // No automd sentinel placeholder leaks
      expect(md).not.toContain('⁂');
      expect(md).not.toContain('∴');
      expect(md).not.toContain('∅');
      // Strong mark around Gauss is not degraded to italic *Gauss*
      expect(md).toContain('**Gauss**');
      expect(md).not.toMatch(/(?<!\*)\*Gauss\*(?!\*)/);
      // Updated math_inline value is preserved cleanly
      expect(md).toContain('\\Phi = \\frac{Q}{\\varepsilon_0}');
    } finally {
      rafSpy.mockRestore();
      await f.destroy();
    }
  });

  it('still allows automd shouldSyncNode on normal paragraphs without math/wikilink atoms', async () => {
    const f = await mountLatexCrepe('Hello world');
    try {
      const cfg = f.crepe.editor.ctx.get(inlineSyncConfig.key);
      const paragraph = f.view.state.doc.firstChild!;
      const nextDoc = f.view.state.schema.node('paragraph', null, [
        f.view.state.schema.text('Hello **bold**'),
      ]);
      const tr = f.view.state.tr.setSelection(TextSelection.create(f.view.state.doc, 2));
      const allowed = cfg.shouldSyncNode({
        prevNode: paragraph,
        nextNode: nextDoc,
        ctx: f.crepe.editor.ctx,
        tr,
        text: 'Hello **bold**',
      });
      expect(allowed).toBe(true);

      // Returns false when text contains '$'
      const blockedDollar = cfg.shouldSyncNode({
        prevNode: paragraph,
        nextNode: nextDoc,
        ctx: f.crepe.editor.ctx,
        tr,
        text: 'Formula $a+b$',
      });
      expect(blockedDollar).toBe(false);

      // Returns false when an atom node attribute swallows an automd placeholder
      const safeFn = createSafeAutomdShouldSyncNode({
        placeholderConfig: { hole: '∅', punctuation: '⁂', char: '∴' },
        globalNodes: [],
        shouldSyncNode: () => true,
        movePlaceholder: (_p, t) => t,
      });
      const fakeAtomNext = {
        ...nextDoc,
        textContent: 'clean text',
        descendants: (cb: (child: any) => boolean | void) => {
          cb({
            type: { name: 'custom_atom' },
            isAtom: true,
            isText: false,
            attrs: { value: 'x⁂' },
          });
        },
      } as unknown as typeof nextDoc;
      expect(
        safeFn({
          prevNode: paragraph,
          nextNode: fakeAtomNext,
          ctx: f.crepe.editor.ctx,
          tr,
          text: 'plain',
        }),
      ).toBe(false);
    } finally {
      await f.destroy();
    }
  });

  it('collapses active NodeSelection on math_inline before setReadonly(true) and setMarkdown(...)', async () => {
    const f = await mountLatexCrepe('Before $x^2$ After');
    try {
      let mathPos = -1;
      f.view.state.doc.descendants((node, pos) => {
        if (node.type.name === 'math_inline' && mathPos < 0) {
          mathPos = pos;
          return false;
        }
        return true;
      });
      expect(mathPos).toBeGreaterThan(0);

      const crepeRef = { current: f.crepe };
      const viewRef = { current: f.view as EditorView | null };
      const api = createCrepeEditorApi({
        crepeRef,
        viewRef,
        containerRef: { current: f.root },
        wrapperRef: { current: f.root },
        uploadsRef: { current: null },
        noteIdRef: { current: 'note-math' },
        readonlyRef: { current: false },
        imePlaceholderLiveRef: { current: false },
        identityOriginalRef: { current: '' },
        capabilitiesRef: { current: null },
        blockActionsHostRef: { current: null },
        reviewLeasesRef: { current: new Set() },
        userActivityRef: { current: { lastInputAt: 0, composing: false } },
        agentFollowerRef: { current: null },
        agentPulseTimerRef: { current: null },
        closeBlockMenu: vi.fn(),
        openBlockMenuAtSelectionRef: { current: vi.fn() },
        cleanupBlockDragRef: { current: vi.fn() },
        runStashedCleanups: vi.fn(),
        clearDebugGlobals: vi.fn(),
      });

      // Select math_inline via NodeSelection, then switch readonly(true)
      f.view.dispatch(
        f.view.state.tr.setSelection(NodeSelection.create(f.view.state.doc, mathPos)),
      );
      expect(f.view.state.selection).toBeInstanceOf(NodeSelection);

      api.setReadonly(true);
      expect(f.view.state.selection).not.toBeInstanceOf(NodeSelection);
      expect(f.crepe.readonly).toBe(true);

      // Re-select math_inline via NodeSelection, then replace markdown
      api.setReadonly(false);
      f.view.dispatch(
        f.view.state.tr.setSelection(NodeSelection.create(f.view.state.doc, mathPos)),
      );
      expect(f.view.state.selection).toBeInstanceOf(NodeSelection);

      expect(api.setMarkdown('Replaced body')).toBe(true);
      expect(f.view.state.selection).not.toBeInstanceOf(NodeSelection);
      const readAfterReplace = api.getMarkdownSafe?.();
      expect(readAfterReplace?.ok).toBe(true);
      if (readAfterReplace?.ok) {
        expect(readAfterReplace.markdown.trim()).toBe('Replaced body');
      }

      // Directly verify collapseNodeSelectionIfNeeded is a safe no-op on destroyed view
      const destroyedView = { isDestroyed: true } as unknown as EditorView;
      expect(() => collapseNodeSelectionIfNeeded(f.crepe, { current: destroyedView })).not.toThrow();
    } finally {
      await f.destroy();
    }
  });

  it('getMarkdownSafe never swallows serialization errors into empty string', () => {
    const boom = new Error('serializer exploded');
    const fakeCrepe = {
      getMarkdown: vi.fn(() => {
        throw boom;
      }),
      readonly: false,
      setReadonly: vi.fn(),
    } as unknown as Crepe;

    const viewRef = { current: { isDestroyed: false } as unknown as EditorView };
    const api = createCrepeEditorApi({
      crepeRef: { current: fakeCrepe },
      viewRef,
      containerRef: { current: null },
      wrapperRef: { current: null },
      uploadsRef: { current: null },
      noteIdRef: { current: 'note-1' },
      readonlyRef: { current: false },
      imePlaceholderLiveRef: { current: false },
      identityOriginalRef: { current: '' },
      capabilitiesRef: { current: null },
      blockActionsHostRef: { current: null },
      reviewLeasesRef: { current: new Set() },
      userActivityRef: { current: { lastInputAt: 0, composing: false } },
      agentFollowerRef: { current: null },
      agentPulseTimerRef: { current: null },
      closeBlockMenu: vi.fn(),
      openBlockMenuAtSelectionRef: { current: vi.fn() },
      cleanupBlockDragRef: { current: vi.fn() },
      runStashedCleanups: vi.fn(),
      clearDebugGlobals: vi.fn(),
    });

    const safeResult = readCrepeMarkdownSafe(api);
    expect(safeResult).toEqual({ ok: false, error: boom });
    // Backward-compatible getMarkdown() still returns string
    expect(api.getMarkdown()).toBe('');

    // Destroyed view also returns { ok: false }
    viewRef.current = { isDestroyed: true } as unknown as EditorView;
    const destroyedResult = readCrepeMarkdownSafe(api);
    expect(destroyedResult.ok).toBe(false);
  });
});

function typeCharactersLive(
  view: EditorView,
  text: string,
  flushRaf: () => void,
): void {
  for (const ch of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp('handleTextInput', (fn) => fn(view, from, to, ch));
    if (!handled) {
      view.dispatch(view.state.tr.insertText(ch, from, to));
    }
    flushRaf();
  }
}

describe('V20-05 B.1 & B.2: character-by-character live typing of bold, italic, and LaTeX', () => {
  it('types **bold text** as <strong> (never <em>) while keeping *italic text* as <em>', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const flushRaf = () => {
      while (rafCallbacks.length > 0) {
        const batch = rafCallbacks.splice(0, rafCallbacks.length);
        for (const cb of batch) cb(performance.now());
      }
    };

    const f = await mountLatexCrepe('');
    try {
      f.view.dispatch(
        f.view.state.tr.setSelection(TextSelection.atEnd(f.view.state.doc)),
      );
      typeCharactersLive(f.view, '**bold text** and *italic text*', flushRaf);

      const strongElements = f.root.querySelectorAll('strong');
      const emElements = f.root.querySelectorAll('em');
      expect(Array.from(strongElements).map((el) => el.textContent)).toEqual(['bold text']);
      expect(Array.from(emElements).map((el) => el.textContent)).toEqual(['italic text']);
      expect(f.crepe.getMarkdown().trim()).toBe('**bold text** and *italic text*');
    } finally {
      rafSpy.mockRestore();
      await f.destroy();
    }
  });

  it('types $E=mc^2$ and standalone $$A = Q\\Lambda Q^T$$ without empty or \\ufffc math_inline', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const flushRaf = () => {
      while (rafCallbacks.length > 0) {
        const batch = rafCallbacks.splice(0, rafCallbacks.length);
        for (const cb of batch) cb(performance.now());
      }
    };

    const f = await mountLatexCrepe('');
    try {
      // 1. Standalone display formula $$A = Q\Lambda Q^T$$ (plus asterisks inside math)
      f.view.dispatch(
        f.view.state.tr.setSelection(TextSelection.atEnd(f.view.state.doc)),
      );
      typeCharactersLive(f.view, '$$A = Q\\Lambda Q^T$$', flushRaf);

      const mathInlineValuesAfterBlock: string[] = [];
      const latexBlocks: string[] = [];
      f.view.state.doc.descendants((node) => {
        if (node.type.name === 'math_inline') {
          mathInlineValuesAfterBlock.push(String(node.attrs.value ?? ''));
        }
        if (node.type.name === 'code_block' && node.attrs.language === 'LaTeX') {
          latexBlocks.push(node.textContent);
        }
        return true;
      });
      expect(mathInlineValuesAfterBlock).toEqual([]);
      expect(latexBlocks).toEqual(['A = Q\\Lambda Q^T']);

      // 2. Cursor is already placed in trailing paragraph; now type inline $E=mc^2$ and inline $$A^* = B^*$$
      typeCharactersLive(f.view, 'Inline $E=mc^2$ and $$A^* = B^*$$ ok', flushRaf);

      const mathInlineValues: string[] = [];
      f.view.state.doc.descendants((node) => {
        if (node.type.name === 'math_inline') {
          mathInlineValues.push(String(node.attrs.value ?? ''));
        }
        return true;
      });
      expect(mathInlineValues).toEqual(['E=mc^2', 'A^* = B^*']);
      for (const val of mathInlineValues) {
        expect(val).not.toBe('');
        expect(val).not.toContain('\ufffc');
      }

      const md = f.crepe.getMarkdown();
      expect(md).toContain('A = Q\\Lambda Q^T');
      expect(md).toContain('$E=mc^2$');
      expect(md).toContain('$A^* = B^*$');
      expect(md).not.toContain('\ufffc');
    } finally {
      rafSpy.mockRestore();
      await f.destroy();
    }
  });
});
