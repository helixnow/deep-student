import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { saveTextFileMock, saveBinaryFileMock, notifyMock } = vi.hoisted(() => ({
  saveTextFileMock: vi.fn(async () => ({ canceled: false })),
  saveBinaryFileMock: vi.fn(async () => ({ canceled: false })),
  notifyMock: vi.fn(),
}));

vi.mock('@/utils/fileManager', () => ({
  fileManager: {
    saveTextFile: saveTextFileMock,
    saveBinaryFile: saveBinaryFileMock,
  },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: notifyMock,
}));

vi.mock('react-i18next', async () => {
  const zhMm = (await import('@/locales/zh-CN/mindmap.json')).default as Record<string, unknown>;
  function lookup(root: Record<string, unknown> | undefined, pathStr: string): string | undefined {
    if (!root) return undefined;
    let cur: unknown = root;
    for (const part of pathStr.split('.')) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return typeof cur === 'string' ? cur : undefined;
  }
  const interpolate = (tpl: string, opts?: Record<string, unknown>) =>
    opts
      ? tpl.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (m, k: string) =>
          opts[k] === undefined ? m : String(opts[k]),
        )
      : tpl;
  const t = (key: string, opts?: Record<string, unknown>) => {
    const bare = key.includes(':') ? key.split(':', 2)[1] : key;
    const found = lookup(zhMm, bare);
    if (found) return interpolate(found, opts);
    return interpolate(typeof opts?.defaultValue === 'string' ? opts.defaultValue : key, opts);
  };
  return {
    useTranslation: () => ({ t }),
    initReactI18next: { type: '3rdParty', init: () => {} },
  };
});

import { TooltipProvider } from '@/components/ui/shad/Tooltip';
import { MindMapActiveContext } from '../../MindMapActiveContext';
import {
  createMindMapStore,
  MindMapStoreContext,
  type MindMapStoreApi,
} from '../../store';
import type { MindMapDocument, MindMapNode } from '../../types';
import { useMindMapKeyboard } from '../../hooks/useMindMapKeyboard';
import { ShortcutHelpPanel } from '../toolbar/ShortcutHelpPanel';
import { MindMapStatusBanners } from '../shell/MindMapStatusBanners';
import { MindMapToolbar } from '../shell/MindMapToolbar';
import { StructureSelector } from '../mindmap/StructureSelector';
import { StyleSettings } from '../toolbar/StylePanel';
import { CanvasContextMenu } from '../mindmap/CanvasContextMenu';
import {
  detectFormat,
  getMindMapImportDialogFilters,
  importFromFile,
  importMindMap,
  MINDMAP_SUPPORTED_IMPORT_EXTENSIONS,
} from '../../utils/importers';
import {
  exportMindMap,
  exportToFreemindFile,
  exportToImage,
  exportToMermaidFile,
  exportToSvg,
} from '../../utils/exporters';

function createHierarchyDoc(): MindMapDocument {
  return {
    version: '1.0',
    root: {
      id: 'root',
      text: '操作系统原理',
      note: '期末总复习导图',
      children: [
        {
          id: 'b_proc',
          text: '进程与线程调度',
          priority: 1,
          children: [
            {
              id: 'b_proc_1',
              text: '多级反馈队列 (MLFQ)',
              completed: true,
              children: [
                {
                  id: 'b_proc_1_1',
                  text: '时间片轮转防饥饿',
                  children: [],
                },
              ],
            },
            {
              id: 'b_proc_2',
              text: '上下文切换开销',
              children: [],
            },
          ],
        },
        {
          id: 'b_mem',
          text: '虚拟内存管理',
          children: [
            {
              id: 'b_mem_1',
              text: '页表与 TLB 快表',
              children: [],
            },
          ],
        },
        {
          id: 'b_fs',
          text: '文件系统与日志',
          children: [],
        },
      ],
    },
    associations: [
      {
        id: 'assoc_1',
        source: 'b_proc_2',
        target: 'b_mem_1',
        label: '地址空间刷新',
      },
    ],
    meta: { createdAt: '2026-12-06T00:00:00.000Z' },
  };
}

function buildGiantDoc(totalNodes: number): MindMapDocument {
  const root: MindMapNode = {
    id: 'root',
    text: '万级节点压测根主题',
    children: [],
  };
  const l1Count = 20;
  let created = 1;
  for (let i = 0; i < l1Count && created < totalNodes; i += 1) {
    const branch: MindMapNode = {
      id: `l1_${i}`,
      text: `一级模块 ${i}`,
      children: [],
    };
    root.children.push(branch);
    created += 1;
  }
  let cursor = 0;
  while (created < totalNodes) {
    const parent = root.children[cursor % root.children.length];
    const sub: MindMapNode = {
      id: `n_${created}`,
      text: `知识点条目 #${created}`,
      children: [],
    };
    parent.children.push(sub);
    created += 1;
    cursor += 1;
  }
  return {
    version: '1.0',
    root,
    meta: { createdAt: '2026-12-06T00:00:00.000Z' },
  };
}

function renderWithMindMapProviders(ui: React.ReactElement, store: MindMapStoreApi) {
  return render(
    <TooltipProvider delayDuration={0}>
      <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
        <MindMapStoreContext.Provider value={store}>{ui}</MindMapStoreContext.Provider>
      </MindMapActiveContext.Provider>
    </TooltipProvider>,
  );
}

const KeyboardProbe: React.FC = () => {
  useMindMapKeyboard();
  return (
    <div>
      <input aria-label="search-probe-input" />
    </div>
  );
};

describe('MindMap Toolbar & Panels Workbench Interaction & IO Convergence', () => {
  beforeEach(() => {
    saveTextFileMock.mockClear();
    saveBinaryFileMock.mockClear();
    notifyMock.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  describe('1. Global canvas shortcuts & ShortcutHelpPanel', () => {
    it('supports Alt+1..5 collapseToDepth, Alt+0 expandAll, Alt+Shift+ArrowUp/Down moveSibling, and Shift+F spotlight with input/IME guards', () => {
      const store = createMindMapStore();
      store.getState().setDocument(createHierarchyDoc());
      store.getState().setFocusedNodeId('b_mem');

      renderWithMindMapProviders(<KeyboardProbe />, store);

      // Alt + 1 (including macOS Option+1 key symbol + Digit1 code) collapses level-1 branches with children
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: '¡',
            code: 'Digit1',
            altKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(store.getState().document.root.children[0].collapsed).toBe(true);
      expect(store.getState().document.root.children[1].collapsed).toBe(true);

      // Alt + 0 expands all collapsed branches
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: '0',
            code: 'Digit0',
            altKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(store.getState().document.root.children[0].collapsed).toBeFalsy();
      expect(store.getState().document.root.children[1].collapsed).toBeFalsy();

      // Alt + 2 collapses depth-2 nodes while keeping depth-1 open
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: '2',
            code: 'Digit2',
            altKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(store.getState().document.root.children[0].collapsed).toBeFalsy();
      expect(store.getState().document.root.children[0].children[0].collapsed).toBe(true);

      // Alt + Shift + ArrowUp moves focused 'b_mem' before 'b_proc'; Alt + Shift + ArrowDown moves it back
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'ArrowUp',
            altKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(store.getState().document.root.children.map((c) => c.id)).toEqual([
        'b_mem',
        'b_proc',
        'b_fs',
      ]);

      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'ArrowDown',
            altKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(store.getState().document.root.children.map((c) => c.id)).toEqual([
        'b_proc',
        'b_mem',
        'b_fs',
      ]);

      // Multi-selection is ignored by single-node Alt+Shift+ArrowUp
      store.getState().setSelection(['b_proc', 'b_mem']);
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'ArrowDown',
            altKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(store.getState().document.root.children.map((c) => c.id)).toEqual([
        'b_proc',
        'b_mem',
        'b_fs',
      ]);
      store.getState().setSelection([]);

      // Shift + F toggles spotlightMode WITHOUT entering Type-to-Edit
      expect(store.getState().spotlightMode).toBe(false);
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'F',
            code: 'KeyF',
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(store.getState().spotlightMode).toBe(true);
      expect(store.getState().editingNodeId).toBeNull();

      // Input focus & IME composition strictly block shortcuts
      const input = screen.getByLabelText('search-probe-input');
      fireEvent.keyDown(input, { key: 'F', code: 'KeyF', shiftKey: true });
      expect(store.getState().spotlightMode).toBe(true);

      act(() => {
        const imeEvent = new KeyboardEvent('keydown', {
          key: 'F',
          code: 'KeyF',
          shiftKey: true,
          isComposing: true,
          bubbles: true,
          cancelable: true,
        });
        document.body.dispatchEvent(imeEvent);
      });
      expect(store.getState().spotlightMode).toBe(true);
    });

    it('renders collapseLevel1To5, spotlightMode, and moveSibling entries in ShortcutHelpPanel', () => {
      const store = createMindMapStore();
      renderWithMindMapProviders(
        <ShortcutHelpPanel view="mindmap" keymap="deep-student" onClose={vi.fn()} />,
        store,
      );

      expect(screen.getByText('折叠到第 1-5 层')).toBeTruthy();
      expect(screen.getByText('切换聚光灯专注模式')).toBeTruthy();
      expect(screen.getByText('在同级兄弟间上移 / 下移')).toBeTruthy();
    });
  });

  describe('2. Giant-map auto-fold banner & Toolbar spotlight + SOTA export entries', () => {
    it('displays autoFoldBanner when autoFoldedInitialCount is non-null and handles expand-all & dismiss', () => {
      const store = createMindMapStore();
      const doc = createHierarchyDoc();
      doc.root.children[0].collapsed = true;
      store.setState({
        document: doc,
        autoFoldedInitialCount: 1811,
      });

      renderWithMindMapProviders(
        <MindMapStatusBanners
          currentView="mindmap"
          keymap="deep-student"
          isImporting={false}
          importError={null}
          importReport={null}
          showImportConfirm={false}
          showVersionHistory={false}
          showShortcutHelp={false}
          onRetryImport={vi.fn()}
          onDismissImportError={vi.fn()}
          onDismissImportReport={vi.fn()}
          onImportAsNew={vi.fn()}
          onConfirmImport={vi.fn()}
          onCancelImportConfirm={vi.fn()}
          onCloseVersionHistory={vi.fn()}
          onCloseShortcutHelp={vi.fn()}
        />,
        store,
      );

      const banner = screen.getByTestId('mm-auto-fold-banner');
      expect(banner.textContent).toContain('检测到 1811 个节点，已智能折叠深层分支以保障流畅度');

      // Clicking "一键展开全部" expands folded nodes and clears autoFoldedInitialCount
      fireEvent.click(screen.getByTestId('mm-auto-fold-expand-all'));
      expect(store.getState().autoFoldedInitialCount).toBeNull();
      expect(store.getState().document.root.children.every((n) => !n.collapsed)).toBe(true);

      // Re-arm notice and verify "知道了" dismisses without expanding folded nodes
      act(() => {
        store.getState().collapseToDepth(1);
        store.setState({ autoFoldedInitialCount: 2048 });
      });
      expect(screen.getByTestId('mm-auto-fold-banner').textContent).toContain('2048');
      fireEvent.click(screen.getByTestId('mm-auto-fold-dismiss'));
      expect(store.getState().autoFoldedInitialCount).toBeNull();
      expect(store.getState().document.root.children[0].collapsed).toBe(true);
    });

    it('toggles spotlightMode from MindMapToolbar and wires Mermaid / FreeMind / Pure Vector SVG export items', async () => {
      const store = createMindMapStore();
      store.getState().setDocument(createHierarchyDoc());
      const onExport = vi.fn();

      renderWithMindMapProviders(
        <MindMapToolbar
          currentView="mindmap"
          activePanel="more"
          onActivePanelChange={vi.fn()}
          showSearch={false}
          onToggleSearch={vi.fn()}
          showMasteryOverlay={false}
          onToggleMasteryOverlay={vi.fn()}
          onSwitchView={vi.fn()}
          onEnterPresentation={vi.fn()}
          onStartAssociation={vi.fn()}
          onOpenVersionHistory={vi.fn()}
          onImport={vi.fn()}
          onExport={onExport}
          onOpenShortcutHelp={vi.fn()}
          onOpenMobileMore={vi.fn()}
        />,
        store,
      );

      const spotlightBtn = screen.getByTestId('mm-spotlight-toggle');
      expect(spotlightBtn.getAttribute('aria-pressed')).toBe('false');

      fireEvent.click(spotlightBtn);
      expect(store.getState().spotlightMode).toBe(true);
      expect(spotlightBtn.getAttribute('aria-pressed')).toBe('true');

      // Open Import/Export submenu in More menu and trigger all 3 SOTA export actions
      fireEvent.mouseEnter(screen.getByTestId('mm-more-sub-io'));

      fireEvent.click(await screen.findByTestId('mm-export-mermaid'));
      fireEvent.mouseEnter(screen.getByTestId('mm-more-sub-io'));
      fireEvent.click(await screen.findByTestId('mm-export-freemind'));
      fireEvent.mouseEnter(screen.getByTestId('mm-more-sub-io'));
      fireEvent.click(await screen.findByTestId('mm-export-pure-svg'));
      fireEvent.mouseEnter(screen.getByTestId('mm-more-sub-io'));
      fireEvent.click(await screen.findByTestId('mm-export-png-options'));

      expect(onExport).toHaveBeenCalledWith('mermaid');
      expect(onExport).toHaveBeenCalledWith('freemind');
      expect(onExport).toHaveBeenCalledWith('pure-svg');
      expect(onExport).toHaveBeenCalledWith('png-options');
    });
  });

  describe('3. Fishbone category & custom geometric SVG icons in StructureSelector', () => {
    it('distinguishes the timeline from right-facing diagrams and labels both directions', () => {
      const store = createMindMapStore();
      store.getState().setDocument(createHierarchyDoc());
      renderWithMindMapProviders(<StructureSelector placement="inline" />, store);

      const right = screen.getByLabelText('思维导图(向右)');
      const left = screen.getByLabelText('思维导图(向左)');
      const timeline = screen.getByLabelText('时间轴(向右)');
      expect(right.textContent).toBe('向右');
      expect(left.textContent).toBe('向左');
      expect(timeline.textContent).toBe('时间轴');
      expect(timeline.querySelector('svg.mm-structure-thumbnail')).toBeTruthy();
      fireEvent.click(timeline);
      expect(store.getState().layoutId).toBe('timeline');
      expect(timeline.getAttribute('aria-pressed')).toBe('true');
    });

    it('renders dedicated fishbone section with right/left custom SVG icons and applies fishbone presets', () => {
      const store = createMindMapStore();
      store.getState().setDocument(createHierarchyDoc());

      renderWithMindMapProviders(<StructureSelector placement="inline" />, store);

      expect(screen.getByText('鱼骨图')).toBeTruthy();
      expect(screen.getByTestId('mm-fishbone-icon-right')).toBeTruthy();
      expect(screen.getByTestId('mm-fishbone-icon-left')).toBeTruthy();

      // Fishbone presets must appear once (under Fishbone, never duplicated under Logic)
      const rightButtons = screen.getAllByLabelText('鱼骨图(向右)');
      const leftButtons = screen.getAllByLabelText('鱼骨图(向左)');
      expect(rightButtons).toHaveLength(1);
      expect(leftButtons).toHaveLength(1);

      fireEvent.click(rightButtons[0]);
      expect(store.getState().layoutId).toBe('fishbone');
      expect(store.getState().layoutDirection).toBe('right');

      fireEvent.click(leftButtons[0]);
      expect(store.getState().layoutId).toBe('fishbone');
      expect(store.getState().layoutDirection).toBe('left');
    });
  });

  describe('4. StyleSettings & CanvasContextMenu spacingTier, taperedEdges, structureClass & preferredSide', () => {
    it('updates spacingTier, taperedEdges, branch structureClass, and balanced L1 preferredSide in StyleSettings', () => {
      const store = createMindMapStore();
      store.getState().setDocument(createHierarchyDoc());
      store.getState().setLayoutId('balanced');
      store.getState().setLayoutDirection('both');
      store.getState().setFocusedNodeId('b_proc');

      renderWithMindMapProviders(<StyleSettings placement="inline" />, store);

      // Global spacing tier
      fireEvent.click(screen.getByTestId('mm-style-spacing-compact'));
      expect(store.getState().spacingTier).toBe('compact');
      fireEvent.click(screen.getByTestId('mm-style-spacing-spacious'));
      expect(store.getState().spacingTier).toBe('spacious');

      // Global tapered edges switch
      const taperedSwitch = screen.getByTestId('mm-style-tapered-edges');
      expect(taperedSwitch.getAttribute('aria-checked')).toBe('true');
      fireEvent.click(taperedSwitch);
      expect(store.getState().taperedEdges).toBe(false);

      // Heterogeneous branch sub-structure on L1 node 'b_proc'
      fireEvent.click(screen.getByTestId('mm-style-structure-fishbone'));
      expect(store.getState().document.root.children[0].structureClass).toBe('fishbone');

      fireEvent.click(screen.getByTestId('mm-style-structure-inherit'));
      expect(store.getState().document.root.children[0].structureClass).toBeUndefined();

      // Preferred side on L1 node under balanced layout
      fireEvent.click(screen.getByTestId('mm-style-side-left'));
      expect(store.getState().document.root.children[0].preferredSide).toBe('left');

      fireEvent.click(screen.getByTestId('mm-style-side-right'));
      expect(store.getState().document.root.children[0].preferredSide).toBe('right');

      fireEvent.click(screen.getByTestId('mm-style-side-auto'));
      expect(store.getState().document.root.children[0].preferredSide).toBeUndefined();

      // Selecting depth-2 node hides preferredSide while keeping branchStructure
      act(() => {
        store.getState().setFocusedNodeId('b_proc_1');
      });
      expect(screen.getByTestId('mm-style-branch-structure')).toBeTruthy();
      expect(screen.queryByTestId('mm-style-preferred-side')).toBeNull();
    });

    it('updates branch structureClass and L1 balanced preferredSide from CanvasContextMenu', () => {
      const store = createMindMapStore();
      store.getState().setDocument(createHierarchyDoc());
      store.getState().setLayoutId('balanced');
      store.getState().setLayoutDirection('both');

      renderWithMindMapProviders(
        <CanvasContextMenu
          isOpen={true}
          position={{ x: 120, y: 120 }}
          nodeId="b_proc"
          onClose={vi.fn()}
        />,
        store,
      );

      const branch = screen.getByRole('menuitem', { name: '分支布局' });
      expect(screen.queryByTestId('mm-ctx-branch-structure')).toBeNull();
      fireEvent.click(branch);
      expect(branch).toHaveAttribute('aria-expanded', 'true');

      fireEvent.click(screen.getByTestId('mm-ctx-structure-timeline'));
      expect(store.getState().document.root.children[0].structureClass).toBe('timeline');

      fireEvent.click(screen.getByTestId('mm-ctx-structure-inherit'));
      expect(store.getState().document.root.children[0].structureClass).toBeUndefined();

      fireEvent.click(screen.getByTestId('mm-ctx-pin-side-left'));
      expect(store.getState().document.root.children[0].preferredSide).toBe('left');

      fireEvent.click(screen.getByTestId('mm-ctx-pin-side-auto'));
      expect(store.getState().document.root.children[0].preferredSide).toBeUndefined();
    });
  });

  describe('5. Mermaid / FreeMind (.mm) / 10,000-node Pure Vector SVG end-to-end IO', () => {
    it('exposes mmd/mermaid/mm import filters and round-trips Mermaid & FreeMind through importers/exporters', async () => {
      expect(MINDMAP_SUPPORTED_IMPORT_EXTENSIONS).toContain('mmd');
      expect(MINDMAP_SUPPORTED_IMPORT_EXTENSIONS).toContain('mermaid');
      expect(MINDMAP_SUPPORTED_IMPORT_EXTENSIONS).toContain('mm');

      const filters = getMindMapImportDialogFilters();
      expect(filters.some((f) => f.extensions.includes('mmd'))).toBe(true);
      expect(filters.some((f) => f.extensions.includes('mm'))).toBe(true);

      const sourceDoc = createHierarchyDoc();

      // Mermaid export -> detectFormat -> importMindMap -> importFromFile (.mmd)
      const mmdResult = exportMindMap(sourceDoc, { format: 'mermaid' });
      expect(mmdResult.extension).toBe('mmd');
      expect(detectFormat(mmdResult.content)).toBe('mermaid');

      const reimportedFromAuto = importMindMap(mmdResult.content, 'auto');
      expect(reimportedFromAuto.root.text).toBe('操作系统原理');
      expect(reimportedFromAuto.root.children[0].children[0].text).toBe('多级反馈队列 (MLFQ)');

      const mmdFile = new File([mmdResult.content], 'os-review.mmd', { type: 'text/plain' });
      const reimportedFromMmdFile = await importFromFile(mmdFile);
      expect(reimportedFromMmdFile.root.children.map((c) => c.text)).toEqual([
        '进程与线程调度',
        '虚拟内存管理',
        '文件系统与日志',
      ]);

      await exportToMermaidFile(sourceDoc, '操作系统');
      expect(saveTextFileMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          defaultFileName: '操作系统.mmd',
        }),
      );

      // FreeMind (.mm) export -> detectFormat -> importMindMap -> importFromFile (.mm)
      const mmResult = exportMindMap(sourceDoc, { format: 'freemind' });
      expect(mmResult.extension).toBe('mm');
      expect(detectFormat(mmResult.content)).toBe('mm');

      const mmFile = new File([mmResult.content], 'os-review.mm', { type: 'application/xml' });
      const reimportedFromMmFile = await importFromFile(mmFile);
      expect(reimportedFromMmFile.root.note).toBe('期末总复习导图');
      expect(reimportedFromMmFile.root.children[0].priority).toBe(1);
      expect(reimportedFromMmFile.root.children[0].children[0].completed).toBe(true);
      expect(reimportedFromMmFile.associations).toHaveLength(1);
      expect(reimportedFromMmFile.associations?.[0].label).toBe('地址空间刷新');

      await exportToFreemindFile(sourceDoc, '操作系统');
      expect(saveTextFileMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          defaultFileName: '操作系统.mm',
        }),
      );
    });

    it('exports 10,000-node mind maps as pure vector SVG rapidly without DOM cloning or virtualization hang', async () => {
      const store = createMindMapStore();
      const doc10k = buildGiantDoc(10_000);
      // Load document and expand all 10,000 nodes so every single node is laid out and serialized
      store.getState().setDocument(doc10k);
      store.getState().expandAll();

      const t0 = performance.now();
      const pureSvg = exportToSvg(store.getState().document, {
        layoutId: 'balanced',
        direction: 'both',
      });
      const elapsedDirectMs = performance.now() - t0;

      expect(pureSvg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
      expect(pureSvg).toContain('万级节点压测根主题');
      expect(pureSvg).toContain('知识点条目 #9999');
      expect(elapsedDirectMs).toBeLessThan(1000);

      // Even through exportToImage({ format: 'svg' }) with no DOM .react-flow container (and >600 nodes),
      // it routes directly through exportToPureVectorSvg and saves cleanly.
      const t1 = performance.now();
      const imgResult = await exportToImage({
        format: 'svg',
        filename: 'giant-10k',
        store,
      });
      const elapsedPipelineMs = performance.now() - t1;

      expect(imgResult.saved).toBe(true);
      expect(elapsedPipelineMs).toBeLessThan(1000);
      expect(saveTextFileMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          defaultFileName: 'giant-10k.svg',
          content: expect.stringContaining('知识点条目 #9999'),
        }),
      );
    });
  });
});
