import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MindMapDocument } from '@/features/mindmap/types';
import type { MindMapMasterySummary } from '@/features/mindmap/interop/mindmapCardProjection';

const { useMobileScreenMock, stableT } = vi.hoisted(() => ({
  useMobileScreenMock: vi.fn(() => true),
  stableT: (key: string, opts?: Record<string, unknown>) => {
    let text = typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
    if (opts) {
      for (const [k, v] of Object.entries(opts)) {
        if (k === 'defaultValue') continue;
        text = text.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v));
      }
    }
    return text;
  },
}));

function createSampleDocument(): MindMapDocument {
  return {
    version: '1.0',
    root: {
      id: 'root',
      text: '数据结构总览',
      children: [{ id: 'n1', text: '二叉树', children: [] }],
    },
    meta: { createdAt: '2026-12-07T00:00:00.000Z' },
  };
}

vi.mock('@/features/chat/context/selectionRef', () => ({
  selectionToChat: vi.fn(async () => ({ success: true })),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/dstu', () => ({
  dstu: { watch: () => () => {} },
}));

vi.mock('@/features/mindmap/interop/mindmapCardProjection', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/features/mindmap/interop/mindmapCardProjection')>();
  return {
    ...actual,
    loadMindMapMasterySummary: vi.fn(async (): Promise<MindMapMasterySummary> => ({})),
  };
});

vi.mock('@/app/navigation/androidBackCoordinator', () => ({
  BACK_PRIORITY: { overlay: 100, view: 50 },
  registerBackHandler: vi.fn(() => () => {}),
}));

vi.mock('framer-motion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('framer-motion')>();
  return {
    ...actual,
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  };
});

vi.mock('@/features/mindmap/components/toolbar/InlineCollapse', () => ({
  InlineCollapse: ({
    children,
    className,
    role,
  }: {
    children: React.ReactNode;
    className?: string;
    role?: string;
  }) => (
    <div className={className} role={role}>
      {children}
    </div>
  ),
}));

vi.mock('@/features/mindmap/views/MindMapView', () => ({
  MindMapView: React.forwardRef(function MockMindMapView(_props, _ref) {
    return <div data-testid="mock-mindmap-view" />;
  }),
}));

vi.mock('@/features/mindmap/views/OutlineView', () => ({
  OutlineView: React.forwardRef(function MockOutlineView(_props, _ref) {
    return <div data-testid="mock-outline-view" />;
  }),
}));

vi.mock('@/features/mindmap/components/agent/MindmapAgentSuggestionBar', () => ({
  MindmapAgentSuggestionBar: () => null,
}));

vi.mock('@/features/mindmap/components/shared/ReciteStatusBar', () => ({
  ReciteStatusBar: () => null,
}));

vi.mock('@/features/mindmap/components/toolbar/FormatBar', () => ({
  MindMapFormatBar: () => <div data-testid="mock-format-bar" />,
}));

vi.mock('@/features/mindmap/components/mindmap/StructureSelector', () => ({
  StructureSelector: ({ trigger }: { trigger?: React.ReactNode }) => <div>{trigger}</div>,
}));

vi.mock('@/features/mindmap/components/toolbar/StylePanel', () => ({
  StyleSettings: ({ trigger }: { trigger?: React.ReactNode }) => <div>{trigger}</div>,
}));

vi.mock('@/features/mindmap/hooks/useMindMapExcerptBridge', () => ({
  useMindMapExcerptBridge: () => {},
}));

vi.mock('@/features/mindmap/hooks/useMindMapHandoutSync', () => ({
  useMindMapHandoutSync: () => {},
}));

vi.mock('@/features/mindmap/hooks/useMindMapClipboard', () => ({
  useMindMapClipboard: () => {},
}));

vi.mock('@/features/mindmap/hooks/useCoarsePointer', () => ({
  useCoarsePointer: () => false,
  useMobileScreen: () => useMobileScreenMock(),
}));

vi.mock('@/features/mindmap/api/mindmapApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/mindmap/api/mindmapApi')>();
  return {
    ...actual,
    getMindMap: vi.fn(async (id: string) => ({
      id,
      name: '数据结构总览',
      path: `/mindmaps/${id}.json`,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z',
      isFavorite: false,
    })),
    getMindMapContent: vi.fn(async () => JSON.stringify(createSampleDocument())),
    updateMindMap: vi.fn(async () => ({})),
    listMindMapVersions: vi.fn(async () => []),
  };
});

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: stableT }),
}));

import {
  MobileSubviewChromeProvider,
  useMobileSubviewChromeHost,
} from '@/components/layout/MobileSubviewChromeContext';
import { MindMapContentView } from '@/features/mindmap/MindMapContentView';

afterEach(() => {
  cleanup();
});

describe('Mobile UnifiedMobileHeader convergence, fullscreen versions subview & SVG export dedup', () => {
  it('converges hosted mobile topbar into UnifiedMobileHeader, opens fullscreen mobile versions subview, and deduplicates SVG export entries', async () => {
    useMobileScreenMock.mockReturnValue(true);

    const MobileHostHarness = () => {
      const { activeSubviewChrome, subviewChromeHost } = useMobileSubviewChromeHost();
      return (
        <MobileSubviewChromeProvider value={subviewChromeHost}>
          <div data-testid="mock-unified-mobile-header">
            <span data-testid="mock-unified-mobile-title">{activeSubviewChrome?.title ?? ''}</span>
            <button
              type="button"
              data-testid="mock-unified-mobile-back"
              onClick={() => activeSubviewChrome?.onBack?.()}
            >
              Back
            </button>
            <div data-testid="mock-unified-mobile-right">{activeSubviewChrome?.rightActions}</div>
          </div>
          <MindMapContentView resourceId="mm-mobile-shell-1" isActive />
        </MobileSubviewChromeProvider>
      );
    };

    const { container } = render(<MobileHostHarness />);
    await waitFor(() => {
      expect(screen.getByTestId('mock-mindmap-view')).toBeInTheDocument();
    });

    const mmContainer = container.querySelector('.mindmap-container')!;
    expect(mmContainer).toHaveAttribute('data-mobile-shell-header', 'true');
    expect(screen.getByTestId('mm-mobile-header-view-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('mm-mobile-header-more')).toBeInTheDocument();

    // 顶栏视图切换按钮可在导图与大纲间直接切换
    fireEvent.click(screen.getByTestId('mm-mobile-header-view-toggle'));
    expect(screen.getByTestId('mock-outline-view')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('mm-mobile-header-view-toggle'));
    expect(screen.getByTestId('mock-mindmap-view')).toBeInTheDocument();

    // 打开移动端更多子屏：确认只有一个统一的 SVG 导出入口，且点击版本历史进入全屏移动子屏
    fireEvent.click(screen.getByTestId('mm-mobile-header-more'));
    expect(screen.getByTestId('mm-mobile-export-pure-svg')).toBeInTheDocument();
    expect(screen.queryByText('mindmap:export.svgVector')).toBeNull();

    fireEvent.click(screen.getByText('mindmap:versions.title'));
    expect(screen.getByTestId('mm-mobile-versions-subview')).toBeInTheDocument();
    expect(mmContainer.className).toContain('has-mobile-subview');
    expect(screen.getByTestId('mock-unified-mobile-title').textContent).toBe(
      'mindmap:versions.title',
    );

    // 点击统一顶栏返回键退出版本历史子屏
    fireEvent.click(screen.getByTestId('mock-unified-mobile-back'));
    expect(screen.queryByTestId('mm-mobile-versions-subview')).toBeNull();
  });
});
