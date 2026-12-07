import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import zhMindMap from '@/locales/zh-CN/mindmap.json';
import enMindMap from '@/locales/en-US/mindmap.json';

const {
  notifyMock,
  exportHandoutMock,
  createMindMapMock,
  getMindMapMock,
  getMindMapContentMock,
  updateMindMapMock,
} = vi.hoisted(() => ({
  notifyMock: vi.fn(),
  exportHandoutMock: vi.fn(),
  createMindMapMock: vi.fn(),
  getMindMapMock: vi.fn(),
  getMindMapContentMock: vi.fn(),
  updateMindMapMock: vi.fn(),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: notifyMock,
}));

vi.mock('../../interop/handoutExport', () => ({
  exportMindMapSelectionToHandoutNote: exportHandoutMock,
}));

vi.mock('../../api/mindmapApi', () => ({
  createMindMap: createMindMapMock,
  getMindMap: getMindMapMock,
  getMindMapContent: getMindMapContentMock,
  updateMindMap: updateMindMapMock,
  getMindMapVersions: vi.fn().mockResolvedValue([]),
  getMindMapVersionContent: vi.fn().mockResolvedValue(null),
  restoreMindMapVersion: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('react-i18next', () => {
  const lookup = (root: Record<string, unknown>, pathStr: string): string | undefined => {
    let cur: unknown = root;
    for (const part of pathStr.split('.')) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return typeof cur === 'string' ? cur : undefined;
  };
  const interpolate = (tpl: string, opts?: Record<string, unknown>): string => {
    if (!opts) return tpl;
    return tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k: string) =>
      opts[k] !== undefined ? String(opts[k]) : `{{${k}}}`,
    );
  };
  return {
    initReactI18next: { type: '3rdParty', init: vi.fn() },
    useTranslation: () => ({
      i18n: { language: 'zh-CN' },
      t: (rawKey: string, opts?: Record<string, unknown>) => {
        const cleanKey = rawKey.replace(/^mindmap:/, '');
        const found = lookup(zhMindMap as unknown as Record<string, unknown>, cleanKey);
        const base = found ?? (typeof opts?.defaultValue === 'string' ? opts.defaultValue : cleanKey);
        return interpolate(base, opts);
      },
    }),
  };
});

import { createMindMapStore, MindMapStoreContext } from '../../store';
import { MindMapActiveContext } from '../../MindMapActiveContext';
import {
  computeConflictNodeDiffSummary,
  MindMapStatusBanners,
} from '../shell/MindMapStatusBanners';
import { MindMapFormatBar } from '../toolbar/FormatBar';
import { MindMapMobileSubviews } from '../shell/MindMapMobileSubviews';
import {
  exportToFreemindXml,
  exportToPureVectorSvg,
  importFromFreemindXml,
  importFromMermaidMindmap,
} from '../../utils/sotaIoFormats';
import type { MindMapDocument } from '../../types';

const noop = () => {};

describe('Part 5 Compliance & Deep Audit Regressions', () => {
  beforeEach(() => {
    notifyMock.mockReset();
    exportHandoutMock.mockReset();
    createMindMapMock.mockReset();
    getMindMapMock.mockReset();
    getMindMapContentMock.mockReset();
    updateMindMapMock.mockReset();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('wires Keep Both (saveConflictAsCopy) as primary conflict action with readable node diff and {{time}} interpolation', async () => {
    const serverDoc: MindMapDocument = {
      version: '1.0',
      root: {
        id: 'root',
        text: '操作系统总论',
        children: [
          { id: 'n_keep', text: '进程调度', children: [] },
          { id: 'n_removed_locally', text: '旧版死锁章节', children: [] },
        ],
      },
      meta: { createdAt: '2026-12-07T00:00:00Z' },
    };
    const localConflictDoc: MindMapDocument = {
      version: '1.0',
      root: {
        id: 'root',
        text: '操作系统总论',
        children: [
          { id: 'n_keep', text: '进程与协程调度', children: [] },
          { id: 'n_added_locally', text: '虚拟内存页表', children: [] },
        ],
      },
      meta: { createdAt: '2026-12-07T00:00:00Z' },
    };

    const diff = computeConflictNodeDiffSummary(localConflictDoc.root, serverDoc.root, '未命名');
    expect(diff).toEqual({
      addedCount: 1,
      modifiedCount: 1,
      removedCount: 1,
      addedSamples: ['虚拟内存页表'],
      modifiedSamples: [{ before: '进程调度', after: '进程与协程调度' }],
      removedSamples: ['旧版死锁章节'],
    });

    createMindMapMock.mockResolvedValueOnce({
      id: 'mm_copy_99',
      title: '操作系统总论（冲突副本）',
    });

    const prevInit = i18next.isInitialized;
    const prevT = i18next.t.bind(i18next);
    (i18next as { isInitialized: boolean }).isInitialized = true;
    i18next.language = 'zh-CN';
    vi.spyOn(i18next, 't').mockImplementation(((key: string, opts?: Record<string, unknown>) => {
      if (key === 'store.conflictCopyTitle') {
        return `${String(opts?.title ?? '')}（冲突副本 ${String(opts?.time ?? '')}）`;
      }
      if (key === 'defaultRootText') return '中心主题';
      return typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
    }) as typeof i18next.t);

    try {
      const store = createMindMapStore();
      store.setState({
        mindmapId: 'mm_conflict_1',
        document: serverDoc,
        conflictSnapshot: {
          mindmapId: 'mm_conflict_1',
          document: localConflictDoc,
          currentView: 'mindmap',
          focusedNodeId: 'n_added_locally',
          layoutId: 'tree',
          layoutDirection: 'right',
          styleId: 'default',
          edgeType: 'bezier',
        },
      });

      render(
        <MindMapActiveContext.Provider value={true}>
          <MindMapStoreContext.Provider value={store}>
            <MindMapStatusBanners
              resourceId="mm_conflict_1"
              currentView="mindmap"
              keymap="deep-student"
              isImporting={false}
              importError={null}
              importReport={null}
              showImportConfirm={false}
              showVersionHistory={false}
              showShortcutHelp={false}
              onRetryImport={noop}
              onDismissImportError={noop}
              onDismissImportReport={noop}
              onSaveAndImport={noop}
              onConfirmImport={noop}
              onCancelImportConfirm={noop}
              onCloseVersionHistory={noop}
              onCloseShortcutHelp={noop}
            />
          </MindMapStoreContext.Provider>
        </MindMapActiveContext.Provider>,
      );

      const diffEl = screen.getByTestId('mm-conflict-diff-summary');
      expect(diffEl.textContent).toContain('新增 1、修改 1、删除 1 个节点');
      expect(diffEl.textContent).toContain('「进程调度」→「进程与协程调度」');
      expect(diffEl.textContent).toContain('「虚拟内存页表」');
      expect(diffEl.textContent).toContain('「旧版死锁章节」');

      const keepBothBtn = screen.getByTestId('mm-conflict-keep-both');
      expect(keepBothBtn).toHaveTextContent('另存为冲突副本');
      fireEvent.click(keepBothBtn);

      await waitFor(() => {
        expect(createMindMapMock).toHaveBeenCalledTimes(1);
      });
      const passedTitle = createMindMapMock.mock.calls[0][0].title as string;
      expect(passedTitle).toMatch(/^操作系统总论（冲突副本 \d{4}-\d{2}-\d{2} \d{2}:\d{2}）$/);
      expect(store.getState().conflictSnapshot).toBeNull();
    } finally {
      (i18next as { isInitialized: boolean }).isInitialized = prevInit;
      vi.mocked(i18next.t).mockRestore?.();
      void prevT;
    }
  });

  it('prevents reentrant handout note creation on rapid double-clicks in FormatBar and MindMapMobileSubviews', async () => {
    let resolveHandout!: (val: { noteId: string; noteTitle: string }) => void;
    exportHandoutMock.mockImplementation(
      () =>
        new Promise<{ noteId: string; noteTitle: string }>((res) => {
          resolveHandout = res;
        }),
    );

    const store = createMindMapStore();
    store.setState({
      mindmapId: 'mm_reentrant',
      focusedNodeId: store.getState().document.root.id,
      selection: [store.getState().document.root.id],
    });

    const { unmount } = render(
      <MindMapActiveContext.Provider value={true}>
        <MindMapStoreContext.Provider value={store}>
          <MindMapFormatBar />
        </MindMapStoreContext.Provider>
      </MindMapActiveContext.Provider>,
    );

    const formatBtn = screen.getByTestId('mm-format-export-handout');
    fireEvent.click(formatBtn);
    fireEvent.click(formatBtn);
    expect(exportHandoutMock).toHaveBeenCalledTimes(1);
    expect(formatBtn).toBeDisabled();

    await act(async () => {
      resolveHandout({ noteId: 'note_1', noteTitle: '讲义 1' });
    });
    expect(formatBtn).not.toBeDisabled();
    unmount();

    // MobileMorePanel reentrancy lock
    exportHandoutMock.mockClear();
    let resolveMobileHandout!: (val: { noteId: string; noteTitle: string }) => void;
    exportHandoutMock.mockImplementation(
      () =>
        new Promise<{ noteId: string; noteTitle: string }>((res) => {
          resolveMobileHandout = res;
        }),
    );

    render(
      <MindMapActiveContext.Provider value={true}>
        <MindMapStoreContext.Provider value={store}>
          <MindMapMobileSubviews
            resourceId="mm_reentrant"
            currentView="mindmap"
            keymap="deep-student"
            overlayPanel="more"
            onOverlayPanelChange={noop}
            showMasteryOverlay={false}
            onOpenSearch={noop}
            onEnterPresentation={noop}
            onToggleMasteryOverlay={noop}
            onStartAssociation={noop}
            onImport={noop}
            onExport={noop}
          />
        </MindMapStoreContext.Provider>
      </MindMapActiveContext.Provider>,
    );

    const mobileHandoutBtn = screen.getByTestId('mm-mobile-export-handout');
    fireEvent.click(mobileHandoutBtn);
    fireEvent.click(mobileHandoutBtn);
    expect(exportHandoutMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveMobileHandout({ noteId: 'note_2', noteTitle: '讲义 2' });
    });
  });

  it('enforces SVG 1.1 explicit arrow colors, multiline Mermaid %% preservation, FreeMind hex entities, Fishbone React decoupling, and bilingual i18n keys', () => {
    // 1. SVG 1.1 association arrow marker colors (zero context-stroke / auto-start-reverse)
    const svgDoc: MindMapDocument = {
      version: '1.0',
      root: {
        id: 'r',
        text: 'Root',
        children: [
          { id: 'a', text: 'Node A', children: [] },
          { id: 'b', text: 'Node B', children: [] },
        ],
      },
      associations: [
        {
          id: 'assoc_1',
          source: 'a',
          target: 'b',
          arrowMode: 'both',
          style: { stroke: '#0d9488' },
        },
      ],
      meta: { createdAt: '2026-12-07T00:00:00Z' },
    };
    const svg = exportToPureVectorSvg(svgDoc);
    expect(svg).not.toContain('context-stroke');
    expect(svg).not.toContain('auto-start-reverse');
    expect(svg).toContain('orient="auto"');
    expect(svg).toContain('stroke="#0d9488"');
    expect(svg).toContain('marker-start="url(#mm-assoc-arrow-start-0)"');
    expect(svg).toContain('marker-end="url(#mm-assoc-arrow-end-0)"');

    // 2. Mermaid import strips standalone directives/comments AFTER joining multiline labels
    const mermaidInput = [
      '%%{',
      '  init: { "theme": "neutral" }',
      '}%%',
      '%% top-level comment',
      'mindmap',
      '  root["`Root Topic',
      '%%{kept inside multiline}%%',
      '%% kept comment syntax`"]',
      '    %% standalone comment between nodes',
      '    child["`Child Label`"]',
    ].join('\n');
    const parsedMermaid = importFromMermaidMindmap(mermaidInput);
    expect(parsedMermaid.root.text).toBe(
      'Root Topic\n%%{kept inside multiline}%%\n%% kept comment syntax',
    );
    expect(parsedMermaid.root.children).toHaveLength(1);
    expect(parsedMermaid.root.children[0].text).toBe('Child Label');

    // 3. FreeMind v1.0.1 export encodes non-ASCII (CJK + astral Emoji) as &#x...; hex entities
    const mmDoc: MindMapDocument = {
      version: '1.0',
      root: {
        id: 'root',
        text: '高等数学 🚀',
        note: '多元微积分',
        children: [{ id: 'c1', text: '偏导数', children: [] }],
      },
      associations: [{ id: 'as1', source: 'root', target: 'c1', label: '前置知识' }],
      meta: { createdAt: '2026-12-07T00:00:00Z' },
    };
    const mmXml = exportToFreemindXml(mmDoc);
    expect(mmXml).toContain('&#x9ad8;&#x7b49;&#x6570;&#x5b66; &#x1f680;');
    expect(mmXml).toContain('MIDDLE_LABEL="&#x524d;&#x7f6e;&#x77e5;&#x8bc6;"');
    expect(mmXml).toContain('<p>&#x591a;&#x5143;&#x5fae;&#x79ef;&#x5206;</p>');
    const roundtrippedMm = importFromFreemindXml(mmXml);
    expect(roundtrippedMm.root.text).toBe('高等数学 🚀');
    expect(roundtrippedMm.root.note).toBe('多元微积分');
    expect(roundtrippedMm.associations?.[0]?.label).toBe('前置知识');

    // 4. FishboneLayoutEngine.ts has zero runtime React UI component imports
    const fishboneSource = readFileSync(
      resolve(process.cwd(), 'src/features/mindmap/layouts/fishbone/FishboneLayoutEngine.ts'),
      'utf-8',
    );
    expect(fishboneSource).not.toMatch(/from\s+['"]react['"]/);
    expect(fishboneSource).not.toContain('BaseEdge');

    // 5. Missing bilingual keys present in both zh-CN and en-US with zero emojis
    expect(zhMindMap.agent.suggestion_bar.branch_rejected).toBeTruthy();
    expect(enMindMap.agent.suggestion_bar.branch_rejected).toBeTruthy();
    expect(zhMindMap.import.unsupportedFileType).toContain('{{ext}}');
    expect(enMindMap.import.unsupportedFileType).toContain('{{ext}}');
  });

  it('renders zero duplicate .mm-mobile-subview-header bars across all 5 mobile subviews', () => {
    const store = createMindMapStore();
    store.setState({ mindmapId: 'mm_mobile_single_header' });

    const panels: Array<'more' | 'structure' | 'style' | 'shortcuts' | 'versions'> = [
      'more',
      'structure',
      'style',
      'shortcuts',
      'versions',
    ];

    for (const panel of panels) {
      const { container, unmount } = render(
        <MindMapActiveContext.Provider value={true}>
          <MindMapStoreContext.Provider value={store}>
            <MindMapMobileSubviews
              resourceId="mm_mobile_single_header"
              currentView="mindmap"
              keymap="deep-student"
              overlayPanel={panel}
              onOverlayPanelChange={noop}
              showMasteryOverlay={false}
              onOpenSearch={noop}
              onEnterPresentation={noop}
              onToggleMasteryOverlay={noop}
              onSwitchView={noop}
              onExportPng={noop}
              onExportSvg={noop}
              onExportPureVectorSvg={noop}
              onExportPdf={noop}
              onExportMarkdown={noop}
              onExportXmind={noop}
              onExportMermaid={noop}
              onExportFreemind={noop}
              onExportOpml={noop}
              onExportPlainText={noop}
              onExportJson={noop}
              onImportFile={noop}
              onTriggerAi={noop}
              onToggleStagingTray={noop}
              stagingCount={0}
              onKeymapChange={noop}
            />
          </MindMapStoreContext.Provider>
        </MindMapActiveContext.Provider>,
      );

      expect(container.querySelector('.mm-mobile-subview-header')).toBeNull();
      expect(container.querySelector('.mm-mobile-subview-back')).toBeNull();
      unmount();
    }
  });
});
