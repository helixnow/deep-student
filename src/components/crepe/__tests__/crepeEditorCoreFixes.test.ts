import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { Crepe, CrepeFeature } from '@milkdown/crepe';
import { editorViewCtx, serializerCtx } from '@milkdown/kit/core';
import { undo, undoDepth } from '@milkdown/prose/history';
import { NodeSelection, TextSelection } from '@milkdown/prose/state';
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setupMilkdownTimers } from './milkdownTimers';

setupMilkdownTimers();

import {
  SLASH_MENU_SEARCH_ALIASES,
  attachSlashMenuSearchAliases,
  installSlashMenuImeCaptureGuard,
} from '../CrepeEditor';
import { CrepeBlockMenu } from '../CrepeBlockMenu';
import { useCrepeBlockMenu } from '../hooks/useCrepeBlockMenu';
import {
  createCrepeEditorApi,
  serializeCrepeMarkdownCached,
  type CrepeApiBuilderDeps,
} from '../crepeApiBuilder';
import {
  canonicalDocumentPlugin,
  formatImageBlockAlt,
  parseImageBlockAlt,
} from '../canonicalDocument';
import { openCrepeBlockCommandMenu } from '../blockCommandMenu';
import { normalizeMarkdown } from '../normalizeMarkdown';
import { applyCrepePlugins } from '../plugins';
import { BLOCK_ID_ATTR } from '../plugins/blockIdentity';
import {
  buildInlineCardDecorations,
  inlineCardsPluginKey,
} from '../plugins/inlineCards';
import { bindVisualViewportCaretReveal } from '../scrollSelectionIntoEditorViewport';

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function createHeadlessCrepe(
  markdown: string,
  options?: { inlineCards?: boolean; imageBlock?: boolean; codeMirror?: boolean },
) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const crepe = new Crepe({
    root,
    defaultValue: markdown,
    features: {
      [CrepeFeature.CodeMirror]: options?.codeMirror ?? false,
      [CrepeFeature.Latex]: false,
      [CrepeFeature.Toolbar]: false,
      [CrepeFeature.LinkTooltip]: false,
      [CrepeFeature.ImageBlock]: options?.imageBlock ?? true,
      [CrepeFeature.BlockEdit]: false,
      [CrepeFeature.Placeholder]: false,
    },
  });
  applyCrepePlugins(crepe, {
    automd: false,
    inlineCards: options?.inlineCards ? { noteId: 'core-note' } : false,
  });
  await crepe.create();
  const view = crepe.editor.ctx.get(editorViewCtx);
  const noteIdRef = { current: 'core-note' };
  const deps: CrepeApiBuilderDeps = {
    crepeRef: { current: crepe },
    viewRef: { current: view },
    containerRef: { current: root },
    wrapperRef: { current: root },
    uploadsRef: { current: null },
    noteIdRef,
    readonlyRef: { current: false },
    imePlaceholderLiveRef: { current: false },
    identityOriginalRef: { current: markdown },
    capabilitiesRef: { current: null },
    blockActionsHostRef: { current: null },
    reviewLeasesRef: { current: new Set() },
    userActivityRef: { current: { lastInputAt: 0, composing: false } },
    agentFollowerRef: { current: null },
    agentPulseTimerRef: { current: null },
    closeBlockMenu: () => {},
    openBlockMenuAtSelectionRef: { current: () => {} },
    cleanupBlockDragRef: { current: () => {} },
    runStashedCleanups: () => {},
    clearDebugGlobals: () => {},
  };
  const api = createCrepeEditorApi(deps);
  return {
    crepe,
    view,
    root,
    api,
    noteIdRef,
    destroy: async () => {
      await crepe.destroy();
      root.remove();
    },
  };
}

describe('Crepe Editor Core Fixes', () => {
  describe('Task 1: Lossless image-block semantic alt round-trip & setMarkdown asset:// sanitization', () => {
    it('parses and formats semantic alt, resized semantic alt, and legacy numeric ratios losslessly', () => {
      expect(parseImageBlockAlt('架构图')).toEqual({ alt: '架构图', ratio: 1 });
      expect(parseImageBlockAlt('架构图|0.65')).toEqual({ alt: '架构图', ratio: 0.65 });
      expect(parseImageBlockAlt('1.00')).toEqual({ alt: '', ratio: 1 });
      expect(parseImageBlockAlt('0.75')).toEqual({ alt: '', ratio: 0.75 });
      expect(parseImageBlockAlt('')).toEqual({ alt: '', ratio: 1 });

      expect(formatImageBlockAlt('架构图', 1)).toBe('架构图');
      expect(formatImageBlockAlt('架构图', 0.65)).toBe('架构图|0.65');
      expect(formatImageBlockAlt('', 1)).toBe('1.00');
      expect(formatImageBlockAlt('', 0.75)).toBe('0.75');

      // [P2-8] Ratio bounds [0.05, 1] & ambiguous semantic alt lossless round-trip
      expect(parseImageBlockAlt('2026.05')).toEqual({ alt: '2026.05', ratio: 1 });
      expect(parseImageBlockAlt('0.00')).toEqual({ alt: '0.00', ratio: 1 });
      expect(parseImageBlockAlt('实验图|2.50')).toEqual({ alt: '实验图|2.50', ratio: 1 });
      expect(formatImageBlockAlt('2026.05', 1)).toBe('2026.05');

      // Ambiguous semantic alt strings that look like valid ratios append `|1.00` so re-parse stays lossless
      const encodedNumericAlt = formatImageBlockAlt('0.75', 1);
      expect(encodedNumericAlt).toBe('0.75|1.00');
      expect(parseImageBlockAlt(encodedNumericAlt)).toEqual({ alt: '0.75', ratio: 1 });

      const encodedPipedAlt = formatImageBlockAlt('图A|0.50', 1);
      expect(encodedPipedAlt).toBe('图A|0.50|1.00');
      expect(parseImageBlockAlt(encodedPipedAlt)).toEqual({ alt: '图A|0.50', ratio: 1 });
      // Non-ambiguous piped alt ending in `)` needs no extra suffix
      expect(formatImageBlockAlt('P(A|0.50)', 1)).toBe('P(A|0.50)');
      expect(parseImageBlockAlt('P(A|0.50)')).toEqual({ alt: 'P(A|0.50)', ratio: 1 });
    });

    it('preserves standalone image semantic alt and caption across parse, resize, serialize, and normalizeMarkdown', async () => {
      const source = '![卷积神经网络架构图](notes_assets/cnn.png "图 1：特征提取")\n';
      const env = await createHeadlessCrepe(source);
      try {
        const imgNode = env.view.state.doc.firstChild!;
        expect(imgNode.type.name).toBe('image-block');
        expect(imgNode.attrs.alt).toBe('卷积神经网络架构图');
        expect(imgNode.attrs.caption).toBe('图 1：特征提取');
        expect(imgNode.attrs.ratio).toBe(1);

        expect(env.api.getMarkdown()).toBe(source);
        const canonical = normalizeMarkdown(env.crepe.editor.ctx, source);
        expect(canonical).toContain('![卷积神经网络架构图](notes_assets/cnn.png "图 1：特征提取")');
        expect(normalizeMarkdown(env.crepe.editor.ctx, env.api.getMarkdown())).toBe(canonical);

        env.view.dispatch(env.view.state.tr.setNodeAttribute(0, 'ratio', 0.75));
        const resizedMd = env.api.getMarkdown();
        expect(resizedMd.trim()).toBe('![卷积神经网络架构图|0.75](notes_assets/cnn.png "图 1：特征提取")');

        const reopened = await createHeadlessCrepe(resizedMd);
        try {
          const reopenedImg = reopened.view.state.doc.firstChild!;
          expect(reopenedImg.attrs.alt).toBe('卷积神经网络架构图');
          expect(reopenedImg.attrs.ratio).toBe(0.75);
          expect(reopenedImg.attrs.caption).toBe('图 1：特征提取');
          expect(reopened.api.getMarkdown().trim()).toBe(resizedMd.trim());
          expect(normalizeMarkdown(reopened.crepe.editor.ctx, reopened.api.getMarkdown())).toBe(resizedMd);
        } finally {
          await reopened.destroy();
        }
      } finally {
        await env.destroy();
      }
    });

    it('sanitizes legacy asset:// URLs inside setMarkdown consistently with initial editor mount', async () => {
      const env = await createHeadlessCrepe('Initial paragraph\n');
      try {
        const ok = env.api.setMarkdown(
          '![架构图](asset://localhost//Users%2Falice%2Fapp%2Fnotes_assets%2Fdiagram.png "架构说明")\n',
        );
        expect(ok).toBe(true);
        const imgNode = env.view.state.doc.firstChild!;
        expect(imgNode.type.name).toBe('image-block');
        expect(imgNode.attrs.src).toBe('notes_assets/diagram.png');
        expect(imgNode.attrs.alt).toBe('架构图');
        expect(env.api.getMarkdown().trim()).toBe('![架构图](notes_assets/diagram.png "架构说明")');
      } finally {
        await env.destroy();
      }
    });
  });

  describe('Task 2: setMarkdown Undo history isolation', () => {
    it('does not push window expansion or external setMarkdown onto Ctrl+Z undo stack by default', async () => {
      const env = await createHeadlessCrepe('Line 1\n');
      try {
        const endPos = env.view.state.doc.firstChild!.nodeSize - 1;
        env.view.dispatch(env.view.state.tr.insertText(' edited', endPos));
        expect(undoDepth(env.view.state)).toBeGreaterThan(0);

        expect(env.api.setMarkdown('Line 1 edited\n\nLine 2 appended from window\n')).toBe(true);
        expect(env.api.getMarkdown()).toContain('Line 2 appended from window');

        expect(undo(env.view.state, env.view.dispatch)).toBe(true);
        const afterUndo = env.api.getMarkdown();
        expect(afterUndo).toContain('Line 1');
        expect(afterUndo).not.toContain('Line 1 edited');
        expect(afterUndo).toContain('Line 2 appended from window');
      } finally {
        await env.destroy();
      }
    });

    it('allows explicit { addToHistory: true } opt-in when undoable setMarkdown is requested', async () => {
      const env = await createHeadlessCrepe('Before\n');
      try {
        expect(undoDepth(env.view.state)).toBe(0);
        expect(env.api.setMarkdown('After opt-in\n', { addToHistory: true })).toBe(true);
        expect(undoDepth(env.view.state)).toBe(1);
        expect(undo(env.view.state, env.view.dispatch)).toBe(true);
        expect(env.api.getMarkdown().trim()).toBe('Before');
      } finally {
        await env.destroy();
      }
    });
  });

  describe('Task 3: Dead PrismJS removal & CodeMirror dark/light theme wiring', () => {
    it('removes all static prismjs imports from plugins/index.ts and strips debug emojis from owned files', () => {
      const crepeDir = resolve(__dirname, '..');
      const pluginsIndex = readFileSync(resolve(crepeDir, 'plugins/index.ts'), 'utf8');
      expect(pluginsIndex).not.toContain('prismjs');

      const ownedFiles = [
        'CrepeEditor.tsx',
        'crepeApiBuilder.ts',
        'crepeMarkdownSanitizer.ts',
        'canonicalDocument.ts',
        'plugins/index.ts',
        'hooks/useCrepeBlockMenu.ts',
        'blockCommandMenu.ts',
        'scrollSelectionIntoEditorViewport.ts',
        'plugins/blockIdentity/index.ts',
        'plugins/inlineCards/index.ts',
      ];
      const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
      for (const rel of ownedFiles) {
        const content = readFileSync(resolve(crepeDir, rel), 'utf8');
        expect(emojiRegex.test(content), `Unexpected emoji found in ${rel}`).toBe(false);
      }
    });

    it('mounts CodeMirror blocks with dark/light reactive theme without throwing across theme toggles', async () => {
      document.documentElement.classList.add('dark');
      const env = await createHeadlessCrepe('```ts\nconst answer: number = 42;\n```\n', {
        codeMirror: true,
      });
      try {
        document.documentElement.classList.remove('dark');
        await Promise.resolve();
        document.documentElement.classList.add('dark');
        await Promise.resolve();
        expect(env.api.getMarkdown()).toContain('const answer: number = 42;');
      } finally {
        document.documentElement.classList.remove('dark');
        await env.destroy();
      }
    });
  });

  describe('Task 4: Touch focus preservation, CJK IME guards, and Chinese UI English slash search aliases', () => {
    it('keeps .ProseMirror focus when opening blockCommandMenu on coarse pointers (touch devices)', async () => {
      vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
        matches: query === '(pointer: coarse)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));

      const env = await createHeadlessCrepe('Touch paragraph\n');
      try {
        env.view.focus();
        expect(document.activeElement).toBe(env.view.dom);

        expect(openCrepeBlockCommandMenu(env.view, true)).toBe(true);
        await vi.advanceTimersByTimeAsync(20);
        const menu = document.body.querySelector<HTMLElement>('.crepe-block-menu');
        expect(menu).not.toBeNull();
        expect(menu!.hidden).toBe(false);
        expect(document.activeElement).toBe(env.view.dom);

        const composingEsc = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
          isComposing: true,
        });
        document.dispatchEvent(composingEsc);
        expect(document.body.querySelector('.crepe-block-menu')).not.toBeNull();

        const webkit229Esc = new KeyboardEvent('keydown', {
          key: 'Escape',
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        });
        document.dispatchEvent(webkit229Esc);
        expect(document.body.querySelector('.crepe-block-menu')).not.toBeNull();

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(document.body.querySelector('.crepe-block-menu')).toBeNull();
      } finally {
        await env.destroy();
      }
    });

    it('guards desktop CrepeBlockMenu against IME composition keys and avoids coarse-pointer focus theft', async () => {
      vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
        matches: query === '(pointer: coarse)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));

      const env = await createHeadlessCrepe('Hello world\n');
      try {
        env.view.focus();
        expect(document.activeElement).toBe(env.view.dom);

        const containerRef = { current: env.root as HTMLDivElement };
        const crepeRef = { current: env.crepe };
        const viewRef = { current: env.view };
        const noteIdRef = { current: 'ime-menu-note' };
        const readonlyRef = { current: false };
        const identityOriginalRef = { current: 'Hello world\n' };
        const blockActionsHostRef = { current: null };
        const editorInstanceRef = { current: { options: {} } };
        const uiKernelRef = { current: undefined };

        const hook = renderHook(() =>
          useCrepeBlockMenu({
            isReady: true,
            readonly: false,
            noteId: 'ime-menu-note',
            containerRef,
            crepeRef,
            viewRef,
            noteIdRef,
            readonlyRef,
            identityOriginalRef,
            blockActionsHostRef,
            editorInstanceRef,
            uiKernelRef,
            blockMenuEntries: undefined,
          }),
        );

        const renderMenuPortal = () =>
          render(
            React.createElement(CrepeBlockMenu, {
              blockMenu: hook.result.current.blockMenu,
              blockMenuElRef: hook.result.current.blockMenuElRef,
              blockMenuActive: hook.result.current.blockMenuActive,
              blockMenuHighlights: hook.result.current.blockMenuHighlights,
              identityActionBlockedReason: hook.result.current.identityActionBlockedReason,
              onActiveIndexChange: hook.result.current.setBlockMenuActiveIndex,
              onRunContributedRow: hook.result.current.runContributedBlockMenuRow,
            }),
          );

        act(() => {
          hook.result.current.openBlockMenuAtSelection();
        });
        const portal = renderMenuPortal();
        try {
          expect(hook.result.current.blockMenu).not.toBeNull();
          expect(document.querySelector('[role="menu"].crepe-block-menu')).not.toBeNull();
          expect(document.activeElement).toBe(env.view.dom);

          fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
          expect(hook.result.current.blockMenu).not.toBeNull();

          fireEvent.keyDown(window, { key: 'ArrowDown', keyCode: 229 });
          expect(hook.result.current.blockMenu).not.toBeNull();

          fireEvent.keyDown(window, { key: 'Escape' });
          expect(hook.result.current.blockMenu).toBeNull();
        } finally {
          portal.unmount();
          hook.unmount();
        }
      } finally {
        await env.destroy();
      }
    });

    it('shields downstream Crepe slash menu capture listener during IME composition without calling preventDefault', () => {
      const container = document.createElement('div');
      const editorDom = document.createElement('div');
      const slashMenu = document.createElement('div');
      slashMenu.className = 'milkdown-slash-menu';
      slashMenu.dataset.show = 'true';
      container.append(editorDom, slashMenu);
      document.body.appendChild(container);

      let composing = true;
      const cleanupGuard = installSlashMenuImeCaptureGuard({
        container,
        isEditorComposing: () => composing,
      });

      const downstreamSlashListener = vi.fn((e: Event) => {
        e.preventDefault();
      });
      const winTarget: EventTarget = window;
      winTarget.addEventListener('keydown', downstreamSlashListener, { capture: true });

      try {
        const imeEnter = new KeyboardEvent('keydown', {
          key: 'Enter',
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        });
        editorDom.dispatchEvent(imeEnter);
        expect(downstreamSlashListener).not.toHaveBeenCalled();
        expect(imeEnter.defaultPrevented).toBe(false);

        const imeArrow = new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        });
        editorDom.dispatchEvent(imeArrow);
        expect(downstreamSlashListener).not.toHaveBeenCalled();
        expect(imeArrow.defaultPrevented).toBe(false);

        composing = false;
        const normalEnter = new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        });
        editorDom.dispatchEvent(normalEnter);
        expect(downstreamSlashListener).toHaveBeenCalledTimes(1);
        expect(normalEnter.defaultPrevented).toBe(true);
      } finally {
        winTarget.removeEventListener('keydown', downstreamSlashListener, { capture: true });
        cleanupGuard();
        container.remove();
      }
    });

    it('matches English slash queries (/h1, /table, /code, /math, /callout, /toggle) in zh-CN while keeping pure Chinese UI labels', () => {
      const makeBuilder = () => {
        const groups = [
          {
            key: 'text',
            items: [
              { key: 'h1', label: '一级标题', icon: '<svg></svg>' },
              { key: 'quote', label: '引用', icon: '<svg></svg>' },
            ],
          },
          {
            key: 'list',
            items: [
              { key: 'task-list', label: '任务列表', icon: '<svg></svg>' },
            ],
          },
          {
            key: 'advanced',
            items: [
              { key: 'code', label: '代码块', icon: '<svg></svg>' },
              { key: 'table', label: '表格', icon: '<svg></svg>' },
              { key: 'math', label: '数学公式', icon: '<svg></svg>' },
              { key: 'callout', label: '高亮块', icon: '<svg></svg>' },
              { key: 'toggle', label: '折叠块', icon: '<svg></svg>' },
            ],
          },
        ];
        const builder = { build: () => groups.map((g) => ({ ...g, items: g.items.map((it) => ({ ...it })) })) };
        attachSlashMenuSearchAliases(builder);
        return builder;
      };

      const simulateCrepeGetGroups = (query: string) => {
        const builder = makeBuilder();
        let groups = builder.build();
        if (query) {
          groups = groups
            .map((g) => ({
              ...g,
              items: g.items.filter((item) => String(item.label).toLowerCase().includes(query.toLowerCase())),
            }))
            .filter((g) => g.items.length > 0);
        }
        const flat = groups.flatMap((g) => g.items);
        flat.forEach((item, index) => {
          Object.assign(item, { index });
        });
        return flat.map((item) => ({ key: item.key, renderedLabel: item.label }));
      };

      const items = makeBuilder().build().flatMap((group) => group.items);
      expect(items.find((item) => item.key === 'task-list')?.icon).toContain('- [ ] ␣');
      expect(items.find((item) => item.key === 'h1')?.icon).toContain('# ␣');
      expect(simulateCrepeGetGroups('␣')).toEqual([]);
      expect(SLASH_MENU_SEARCH_ALIASES.h1).toContain('h1');
      expect(simulateCrepeGetGroups('h1')).toEqual([{ key: 'h1', renderedLabel: '一级标题' }]);
      expect(simulateCrepeGetGroups('table')).toEqual([{ key: 'table', renderedLabel: '表格' }]);
      expect(simulateCrepeGetGroups('code')).toEqual([{ key: 'code', renderedLabel: '代码块' }]);
      expect(simulateCrepeGetGroups('math')).toEqual([{ key: 'math', renderedLabel: '数学公式' }]);
      expect(simulateCrepeGetGroups('latex')).toEqual([{ key: 'math', renderedLabel: '数学公式' }]);
      expect(simulateCrepeGetGroups('callout')).toEqual([{ key: 'callout', renderedLabel: '高亮块' }]);
      expect(simulateCrepeGetGroups('toggle')).toEqual([{ key: 'toggle', renderedLabel: '折叠块' }]);
      expect(simulateCrepeGetGroups('todo')).toEqual([{ key: 'task-list', renderedLabel: '任务列表' }]);
      expect(simulateCrepeGetGroups('表格')).toEqual([{ key: 'table', renderedLabel: '表格' }]);
    });
  });

  describe('Task 5: Soft keyboard visualViewport resize caret reveal', () => {
    it('smoothly reveals focused caret when visualViewport shrinks (including multi-frame bounce) and ignores unfocused/expand events', () => {
      vi.useFakeTimers();
      const listeners = new Set<() => void>();
      const fakeVv = {
        height: 844,
        offsetTop: 0,
        addEventListener: (_type: 'resize', fn: () => void) => { listeners.add(fn); },
        removeEventListener: (_type: 'resize', fn: () => void) => { listeners.delete(fn); },
      };
      vi.stubGlobal('visualViewport', fakeVv);

      const viewport = document.createElement('div');
      viewport.className = 'scroll-area--native';
      Object.defineProperties(viewport, {
        clientHeight: { configurable: true, value: 800 },
        scrollHeight: { configurable: true, value: 2000 },
      });
      viewport.scrollTop = 100;
      const scrollToSpy = vi.fn(({ top }: { top: number }) => {
        viewport.scrollTop = top;
      });
      (viewport as unknown as { scrollTo: typeof scrollToSpy }).scrollTo = scrollToSpy;
      vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
        x: 0, y: 0, top: 0, bottom: 800, left: 0, right: 390, width: 390, height: 800, toJSON: () => ({}),
      });

      const editor = document.createElement('div');
      viewport.appendChild(editor);
      document.body.appendChild(viewport);

      let focused = true;
      const cleanupBind = bindVisualViewportCaretReveal(
        () => ({
          dom: editor,
          hasFocus: () => focused,
          state: { selection: { head: 10 } },
          coordsAtPos: () => ({ top: 520, bottom: 544, left: 20, right: 22 }),
        }),
        { debounceMs: 60, visualViewport: fakeVv },
      );

      try {
        fakeVv.height = 470;
        listeners.forEach((fn) => fn());
        vi.advanceTimersByTime(20);
        fakeVv.height = 480;
        listeners.forEach((fn) => fn());
        vi.advanceTimersByTime(60);

        expect(scrollToSpy).toHaveBeenCalledTimes(1);
        expect(scrollToSpy).toHaveBeenCalledWith({ top: 176, behavior: 'smooth' });
        expect(viewport.scrollTop).toBe(176);

        fakeVv.height = 844;
        listeners.forEach((fn) => fn());
        vi.advanceTimersByTime(60);
        expect(scrollToSpy).toHaveBeenCalledTimes(1);

        focused = false;
        fakeVv.height = 460;
        listeners.forEach((fn) => fn());
        vi.advanceTimersByTime(60);
        expect(scrollToSpy).toHaveBeenCalledTimes(1);
      } finally {
        cleanupBind();
        viewport.remove();
        vi.unstubAllGlobals();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      }
    });
  });

  describe('Task 6: 20,000-character hot-path pruning & WeakMap block serialization cache', () => {
    it('incrementally updates inlineCards decorations on single-block edits in a 20k+ char note and matches full rebuild', async () => {
      const blocks: string[] = [];
      for (let i = 0; i < 180; i += 1) {
        if (i % 30 === 0) {
          blocks.push(`概念 ${i} 的核心定义是什么 >> 答案 ${i}：${'深入解析内容'.repeat(18)}`);
        } else {
          blocks.push(`第 ${i} 段讲义正文：${'高等数学与线性代数矩阵特征值推导过程'.repeat(8)}`);
        }
      }
      const largeMarkdown = blocks.join('\n\n') + '\n';
      expect(largeMarkdown.length).toBeGreaterThan(20_000);

      const env = await createHeadlessCrepe(largeMarkdown, { inlineCards: true });
      try {
        const initialSet = inlineCardsPluginKey.getState(env.view.state)!;
        expect(initialSet.find().length).toBe(6);

        let targetPos = -1;
        env.view.state.doc.forEach((node, offset, index) => {
          if (index === 5) targetPos = offset + node.nodeSize - 1;
        });
        env.view.dispatch(env.view.state.tr.insertText(' 关键结论 {{特征向量}}', targetPos));

        const incrementalSet = inlineCardsPluginKey.getState(env.view.state)!;
        const fullSet = buildInlineCardDecorations(env.view.state.doc, 'core-note');
        const incrementalPositions = incrementalSet.find().map((d) => d.from).sort((a, b) => a - b);
        const fullPositions = fullSet.find().map((d) => d.from).sort((a, b) => a - b);

        expect(incrementalPositions).toHaveLength(7);
        expect(incrementalPositions).toEqual(fullPositions);
      } finally {
        await env.destroy();
      }
    });

    it('prunes deep text/cell/formula traversal in blockIdentity while keeping WeakMap block serialization byte-identical', async () => {
      const paragraphs: string[] = [
        '<!-- ds:block-id=blk_head -->\n\n# 课堂讲义总纲',
        '<!-- ds:block-id=blk_img -->\n\n![神经网络拓扑](notes_assets/net.png "架构图")',
        '<!-- ds:block-id=blk_tbl -->\n\n| 指标 | 数值 |\n| :--- | :--- |\n| 准确率 | 99.2% |',
      ];
      for (let i = 0; i < 220; i += 1) {
        paragraphs.push(
          `<!-- ds:block-id=blk_p_${i} -->\n\n第 ${i} 节推导：**重点定理**与详细证明步骤，包含长达百字的正文段落以构建超过两万字的真实讲义负载，验证单字输入热路径剪枝与序列化缓存完全无损。`,
        );
      }
      paragraphs.push('<!-- ds:block-id=blk_tail_img -->\n\n![末尾架构图](notes_assets/tail.png "尾图")');
      const largeIdentifiedMarkdown = paragraphs.join('\n\n') + '\n';
      expect(largeIdentifiedMarkdown.length).toBeGreaterThan(20_000);

      const env = await createHeadlessCrepe(largeIdentifiedMarkdown);
      try {
        const ctx = env.crepe.editor.ctx;
        const rawBaseline = env.crepe.getMarkdown();
        const cachedBaseline = serializeCrepeMarkdownCached(env.crepe, env.view);
        expect(cachedBaseline).toBe(rawBaseline);

        const realSerializer = ctx.get(serializerCtx);
        const serializerSpy = vi.fn((node) => realSerializer(node));
        ctx.set(serializerCtx, serializerSpy);

        expect(serializeCrepeMarkdownCached(env.crepe, env.view)).toBe(rawBaseline);
        expect(serializerSpy).toHaveBeenCalledTimes(0);

        let lastParagraphEnd = -1;
        env.view.state.doc.forEach((node, offset, index) => {
          if (index === env.view.state.doc.childCount - 1 && node.isTextblock) {
            lastParagraphEnd = offset + node.nodeSize - 1;
          }
        });
        if (lastParagraphEnd < 0 || env.view.state.doc.lastChild?.content.size === 0) {
          let prevOffset = 0;
          env.view.state.doc.forEach((node, offset, index) => {
            if (index === env.view.state.doc.childCount - 2) {
              prevOffset = offset + node.nodeSize - 1;
            }
          });
          lastParagraphEnd = prevOffset;
        }

        serializerSpy.mockClear();
        env.view.dispatch(env.view.state.tr.insertText('【新增批注】', lastParagraphEnd));

        const cachedAfterEdit = serializeCrepeMarkdownCached(env.crepe, env.view);
        expect(serializerSpy).toHaveBeenCalledTimes(1);

        ctx.set(serializerCtx, realSerializer);
        expect(cachedAfterEdit).toBe(env.crepe.getMarkdown());

        env.view.state.doc.descendants((node, _pos, parent) => {
          if (parent !== env.view.state.doc) {
            expect(node.attrs?.[BLOCK_ID_ATTR]).toBeFalsy();
          }
        });
      } finally {
        await env.destroy();
      }
    });
  });

  it('exports canonicalDocumentPlugin as a valid Milkdown plugin', () => {
    expect(typeof canonicalDocumentPlugin).toBe('function');
  });
});

describe('Crepe selection and navigation with real node views', () => {
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  const listAndHeading = '- [ ] first\n- second\n\n<!-- ds:block-id=target -->\n## End\n\nlast\n';

  it('leaves selection with the caller on the first frame of simultaneous mounts and keeps task toggles undoable', async () => {
    const [a, b] = await Promise.all([createHeadlessCrepe(listAndHeading), createHeadlessCrepe(listAndHeading)]);
    try {
      const selection = TextSelection.create(a.view.state.doc, 6, 3);
      a.view.dispatch(a.view.state.tr.setSelection(selection));
      expect(b.api.focusBlock?.('target')).toBe(true);
      await frame();
      expect(a.view.state.selection.eq(selection)).toBe(true);
      expect(b.view.state.selection.$head.parent.textContent).toBe('End');
      expect(undoDepth(b.view.state)).toBe(0);
      const checkbox = a.root.querySelector('.milkdown-list-item-block .label-wrapper')!;
      fireEvent.pointerDown(checkbox);
      expect(a.view.state.doc.firstChild?.firstChild?.attrs.checked).toBe(true);
      expect(undo(a.view.state, a.view.dispatch)).toBe(true);
      expect(a.view.state.doc.firstChild?.firstChild?.attrs.checked).toBe(false);
      expect(b.view.state.selection.$head.parent.textContent).toBe('End');
    } finally {
      await a.destroy();
      await b.destroy();
    }
  });

  it('keeps typed characters in order across the first frame', async () => {
    const env = await createHeadlessCrepe(listAndHeading);
    try {
      env.view.dispatch(env.view.state.tr.insertText('甲'));
      await frame();
      env.view.dispatch(env.view.state.tr.insertText('乙'));
      expect(env.view.state.doc.firstChild?.firstChild?.textContent).toBe('甲乙first');
    } finally { await env.destroy(); }
  });

  it('scrolls the actual repeated or normalized heading, including newly appended lists', async () => {
    const { root, api, view, destroy } = await createHeadlessCrepe('Prefix\n');
    try {
      expect(api.setMarkdown('Prefix\n\n' + listAndHeading + '\n## End\n\n## ＡＢ：第一章\n')).toBe(true);
      const headings = Array.from(root.querySelectorAll('h2'));
      for (const el of headings) el.scrollIntoView = vi.fn();
      api.scrollToHeading('End', 2, undefined, undefined, 1);
      await frame();
      expect(view.nodeDOM(view.state.selection.from - 1)).toBe(headings[1]);
      expect(headings[1].scrollIntoView).toHaveBeenCalledOnce();
      expect(headings[0].scrollIntoView).not.toHaveBeenCalled();
      api.scrollToHeading('ab:第一章', 0, undefined, text => text.normalize('NFKC').toLowerCase() === 'ab:第一章');
      await frame();
      expect(headings[2].scrollIntoView).toHaveBeenCalledOnce();
      expect(headings[2]).toHaveClass('crepe-heading-locate-flash');
    } finally { await destroy(); }
  });

  it.each(['note', 'selection'])('abandons a pending scroll when the %s changes', async (reason) => {
    const { root, api, view, noteIdRef, destroy } = await createHeadlessCrepe('start\n\n## End\n');
    try {
      const heading = root.querySelector('h2')!;
      heading.scrollIntoView = vi.fn();
      api.scrollToHeading('End', 2);
      if (reason === 'note') noteIdRef.current = 'different';
      else view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
      await frame();
      expect(heading.scrollIntoView).not.toHaveBeenCalled();
    } finally { await destroy(); }
  });

  it.each(['note', 'toggle'])('reveals a heading in a closed %s without persisting a fold change', async type => {
    const { root, api, view, destroy } = await createHeadlessCrepe('start\n\n> [!' + type + ']- Fold\n> ## End\n>\n> body\n\nlast');
    try {
      const markdown = api.getMarkdown();
      root.querySelector('h2')!.scrollIntoView = vi.fn();
      api.scrollToHeading('End', 0);
      await frame();
      expect(view.state.selection.$head.parent.textContent).toBe('End');
      const arrow = root.querySelector<HTMLButtonElement>('.crepe-callout__fold, .milkdown-toggle__arrow')!;
      expect(arrow).toHaveAttribute('aria-expanded', 'true');
      arrow.click();
      expect(arrow).toHaveAttribute('aria-expanded', 'false');
      expect(api.getMarkdown()).toBe(markdown);
      expect(undoDepth(view.state)).toBe(0);
    } finally { await destroy(); }
  });

  it('restores backward selections and leaf blocks without stealing keyboard focus', async () => {
    const { api, view, destroy } = await createHeadlessCrepe('first\n\n<!-- ds:block-id=divider -->\n---\n\nlast\n');
    const input = document.body.appendChild(document.createElement('input'));
    try {
      const backward = TextSelection.create(view.state.doc, 6, 1);
      view.dispatch(view.state.tr.setSelection(backward));
      const text = api.captureSelection!();
      expect(api.focusBlock?.('divider')).toBe(true);
      expect(view.state.selection).toBeInstanceOf(NodeSelection);
      const block = api.captureSelection!();
      input.focus();
      api.restoreSelection!(text);
      expect(view.state.selection.eq(backward)).toBe(true);
      api.restoreSelection!(block);
      expect(view.state.selection).toBeInstanceOf(NodeSelection);
      expect(input).toHaveFocus();
    } finally { input.remove(); await destroy(); }
  });
});
