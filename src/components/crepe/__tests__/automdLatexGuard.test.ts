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
import { normalizeMarkdown } from '../normalizeMarkdown';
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
  it.each([
    ['lunch prices', 'Lunch $5 and $10'],
    ['alternative prices', 'Price is $5 or $8'],
    ['en-dash price range in Chinese', '区间 $5–$10'],
    ['multiple price ranges in same paragraph', '区间 $5–$10 与 $10-$20 测试'],
    ['adjacent price ranges without spaces', '区间 $5–$10与$10-$20'],
    ['hyphen price range', '$5-$10'],
    ['tilde decimal price range', 'Price $9.99~$19.99'],
    ['a space after the opening dollar', '$ x$'],
    ['a space before the closing dollar', '$x $'],
  ])(
    'leaves %s as plain text while typing',
    async (_label, input) => {
      const editor = await mountLatexCrepe('');
      try {
        typeCharactersLive(editor.view, input, () => {});
        expect(editor.view.state.doc.firstChild?.firstChild?.text).toBe(input);
      } finally {
        await editor.destroy();
      }
    },
  );

  it('preserves $x-y$, $5$, and $$...$$ conversion even after a price range in the same paragraph', async () => {
    const editor = await mountLatexCrepe('');
    try {
      typeCharactersLive(editor.view, '区间 $5–$10，公式 $x-y$ 与 $5$ 以及 $$a+b$$', () => {});
      const mathValues: string[] = [];
      editor.view.state.doc.descendants((node) => {
        if (node.type.name === 'math_inline') {
          mathValues.push(String(node.attrs.value ?? ''));
        }
        return true;
      });
      expect(mathValues).toEqual(['x-y', '5', 'a+b']);
      expect(editor.view.state.doc.firstChild?.textContent).toContain('区间 $5–$10，公式 ');
    } finally {
      await editor.destroy();
    }
  });

  it('keeps a closing dollar literal when the next character is already a digit', async () => {
    const editor = await mountLatexCrepe('');
    try {
      typeCharactersLive(editor.view, '$x10', () => {});
      editor.view.dispatch(editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, 3)));
      typeCharactersLive(editor.view, '$', () => {});
      expect(editor.view.state.doc.firstChild?.firstChild?.text).toBe('$x$10');
    } finally {
      await editor.destroy();
    }
  });

  it.each([
    [' abc 字间 空格', 'Sample abc 字间 空格'],
    [' **bold text**', 'Sample bold text'],
    [' ∅ ∴ ⁂', 'Sample ∅ ∴ ⁂'],
  ])('preserves the identity of a block while typing %s', async (input, expected) => {
    const marker = '<!-- ds:block-id=blk_test -->';
    const f = await mountLatexCrepe(marker + '\n\nSample');
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => frames.push(cb));
    try {
      f.view.dispatch(f.view.state.tr.setSelection(TextSelection.atEnd(f.view.state.doc)));
      typeCharactersLive(f.view, input, () => {
        for (const cb of frames.splice(0)) cb(performance.now());
      });
      expect(f.view.state.doc.textContent).toBe(expected);
      expect(f.view.state.doc.firstChild?.attrs.dsBlockId).toBe('blk_test');
      expect(f.crepe.getMarkdown().trim()).toBe(marker + '\n\nSample' + input);
    } finally {
      raf.mockRestore();
      await f.destroy();
    }
  });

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
      typeCharactersLive(f.view, 'Inline $E=mc^2$ and $$ A^* = B^* $$, $x$, $a + b$, $\\alpha_1$, and $5$', flushRaf);

      const mathInlineValues: string[] = [];
      f.view.state.doc.descendants((node) => {
        if (node.type.name === 'math_inline') {
          mathInlineValues.push(String(node.attrs.value ?? ''));
        }
        return true;
      });
      expect(mathInlineValues).toEqual(['E=mc^2', 'A^* = B^*', 'x', 'a + b', '\\alpha_1', '5']);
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

  it('round-trips multiple price ranges and standalone currencies across save/reload without creating math_inline while keeping real math intact', async () => {
    const first = await mountLatexCrepe('');
    let savedMarkdown = '';
    try {
      typeCharactersLive(first.view, '区间 $5–$10 与 $10-$20 测试', () => {});
      const liveMathNodes: string[] = [];
      first.view.state.doc.descendants((node) => {
        if (node.type.name === 'math_inline') {
          liveMathNodes.push(String(node.attrs.value ?? ''));
        }
        return true;
      });
      expect(liveMathNodes).toEqual([]);
      expect(first.view.state.doc.firstChild?.textContent).toBe('区间 $5–$10 与 $10-$20 测试');

      savedMarkdown = first.crepe.getMarkdown();
      expect(normalizeMarkdown(first.crepe.editor.ctx, savedMarkdown)).toBe(savedMarkdown);
      expect(normalizeMarkdown(first.crepe.editor.ctx, '区间 $5–$10 与 $10-$20 测试')).toBe(savedMarkdown);
    } finally {
      await first.destroy();
    }

    // 1. Re-open serialized markdown in a fresh Crepe instance (full save -> reload round-trip)
    const reopened = await mountLatexCrepe(savedMarkdown);
    try {
      const mathNodes: string[] = [];
      reopened.view.state.doc.descendants((node) => {
        if (node.type.name === 'math_inline') {
          mathNodes.push(String(node.attrs.value ?? ''));
        }
        return true;
      });
      expect(mathNodes).toEqual([]);
      expect(reopened.view.state.doc.firstChild?.textContent).toBe('区间 $5–$10 与 $10-$20 测试');
      expect(reopened.crepe.getMarkdown()).toBe(savedMarkdown);
    } finally {
      await reopened.destroy();
    }

    // 2. Load raw unescaped markdown directly (e.g. Source Mode, .md import, AI edit, or setMarkdown)
    const unescapedLoaded = await mountLatexCrepe('区间 $5–$10 与 $10-$20 测试');
    try {
      const mathNodes: string[] = [];
      unescapedLoaded.view.state.doc.descendants((node) => {
        if (node.type.name === 'math_inline') {
          mathNodes.push(String(node.attrs.value ?? ''));
        }
        return true;
      });
      expect(mathNodes).toEqual([]);
      expect(unescapedLoaded.view.state.doc.firstChild?.textContent).toBe('区间 $5–$10 与 $10-$20 测试');
    } finally {
      await unescapedLoaded.destroy();
    }

    // 3. Verify mixed standalone currencies + multiple price ranges + real inline/block formulas
    const mixedInput = [
      '花费 $5 与 $10，区间 $5–$10 与 $10-$20，公式 $x-y$、$\\lambda_1$、$a=5$ 与 $b=10$ 以及 $5$',
      '',
      '$$',
      'E = mc^2',
      '$$',
    ].join('\n');
    const mixed = await mountLatexCrepe(mixedInput);
    try {
      const mathValues: string[] = [];
      const latexBlocks: string[] = [];
      mixed.view.state.doc.descendants((node) => {
        if (node.type.name === 'math_inline') {
          mathValues.push(String(node.attrs.value ?? ''));
        }
        if (node.type.name === 'code_block' && node.attrs.language === 'LaTeX') {
          latexBlocks.push(node.textContent);
        }
        return true;
      });
      expect(mathValues).toEqual(['x-y', '\\lambda_1', 'a=5', 'b=10', '5']);
      expect(latexBlocks).toEqual(['E = mc^2']);
      expect(mixed.view.state.doc.firstChild?.textContent).toContain('花费 $5 与 $10，区间 $5–$10 与 $10-$20，公式 ');
    } finally {
      await mixed.destroy();
    }

    // 4. Verify paragraphs combining multiple dollar-bearing reference links/images preserve destinations on save
    const dualRefsInput = '[fig$1] / ![alt][fig$1]\n\n[fig$1]: /figure';
    const dualRefsEditor = await mountLatexCrepe(dualRefsInput);
    try {
      const mathNodes: string[] = [];
      const linkHrefs: string[] = [];
      const imageSrcs: string[] = [];
      dualRefsEditor.view.state.doc.descendants((node) => {
        if (node.type.name === 'math_inline') {
          mathNodes.push(String(node.attrs.value ?? ''));
        }
        if (node.type.name === 'image' || node.type.name === 'image-block') {
          imageSrcs.push(String(node.attrs.src ?? ''));
        }
        for (const mark of node.marks) {
          if (mark.type.name === 'link') {
            linkHrefs.push(String(mark.attrs.href ?? ''));
          }
        }
        return true;
      });
      expect(mathNodes).toEqual([]);
      expect(linkHrefs).toEqual(['/figure']);
      expect(imageSrcs).toEqual(['/figure']);
      const serialized = dualRefsEditor.crepe.getMarkdown();
      expect(serialized).toContain('/figure');
      expect(normalizeMarkdown(dualRefsEditor.crepe.editor.ctx, serialized)).toBe(serialized);
    } finally {
      await dualRefsEditor.destroy();
    }

    // 5. Verify distinct `fig$1` (/a) and `fig\$1` (/b) definitions in the same document do not collapse
    const collidingLabelsInput = '[fig$1] / [fig$1] / [fig\\$1]\n\n[fig$1]: /a\n[fig\\$1]: /b';
    const collidingEditor = await mountLatexCrepe(collidingLabelsInput);
    try {
      const hrefs: string[] = [];
      collidingEditor.view.state.doc.descendants((node) => {
        for (const mark of node.marks) {
          if (mark.type.name === 'link') {
            hrefs.push(String(mark.attrs.href ?? ''));
          }
        }
        return true;
      });
      expect(hrefs).toEqual(['/a', '/a', '/b']);
      const serialized = collidingEditor.crepe.getMarkdown();
      expect(serialized).toContain('/a');
      expect(serialized).toContain('/b');
      expect(normalizeMarkdown(collidingEditor.crepe.editor.ctx, serialized)).toBe(serialized);
    } finally {
      await collidingEditor.destroy();
    }

    // 6. Verify duplicate definitions `[fig$1]: /first` followed by `[fig$1]: /second` keep `/first` precedence
    const duplicateDefsInput = '[fig$1] and [fig$1]\n\n[fig$1]: /first\n[fig$1]: /second';
    const duplicateDefsEditor = await mountLatexCrepe(duplicateDefsInput);
    try {
      const hrefs: string[] = [];
      duplicateDefsEditor.view.state.doc.descendants((node) => {
        for (const mark of node.marks) {
          if (mark.type.name === 'link') {
            hrefs.push(String(mark.attrs.href ?? ''));
          }
        }
        return true;
      });
      expect(hrefs).toEqual(['/first', '/first']);
      const serialized = duplicateDefsEditor.crepe.getMarkdown();
      expect(serialized).toContain('/first');
      expect(serialized).not.toContain('/second');
      expect(normalizeMarkdown(duplicateDefsEditor.crepe.editor.ctx, serialized)).toBe(serialized);
    } finally {
      await duplicateDefsEditor.destroy();
    }
  });
});
