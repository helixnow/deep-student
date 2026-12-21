/**
 * 聊天导图引用回归（mm_ 当前版本 / mv_ 版本快照）：
 * - mm_ 引用走 getMindMap + getMindMapContent，并订阅 dstu 更新
 * - mv_ 引用走 getMindMapVersion + getMindMapVersionContent（不可变，不订阅）
 * - 「打开」按钮：mm_ 直接导航到自身；mv_ 导航到父导图
 */
import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { useViewStore } from '@/stores/viewStore';
import type { DstuWatchEvent } from '@/dstu/types';

vi.mock('react-i18next', () => {
  // t 必须是稳定引用：MindMapEmbed 的加载 effect 以 t 为依赖，
  // 每次渲染返回新函数会造成无限 reload 循环
  const t = (key: string, params?: Record<string, unknown>) =>
    params ? `${key} ${Object.values(params).join(' ')}` : key;
  const translation = { t };
  return {
    useTranslation: () => translation,
    // 传导链会加载 src/i18n.ts（真实 init），提供最小 3rdParty 插件面
    initReactI18next: { type: '3rdParty', init: () => undefined },
  };
});

// 只做加载态/按钮回归，不渲染真实画布（jsdom 无布局能力）；
// 同时 mock 掉节点/边组件与注册表，避免拉起整棵画布组件依赖图（heap 压力）
vi.mock('@xyflow/react', () => ({
  ReactFlow: (props: Record<string, unknown>) => (
    <div
      data-testid="embed-flow"
      data-prevent-scrolling={String(props.preventScrolling)}
      data-pan-on-drag={String(props.panOnDrag)}
      data-zoom-on-scroll={String(props.zoomOnScroll)}
      data-zoom-on-pinch={String(props.zoomOnPinch)}
      data-fit-min-zoom={(props.fitViewOptions as { minZoom?: number })?.minZoom}
    />
  ),
  ReactFlowProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useReactFlow: () => ({ fitView: vi.fn(), zoomIn: vi.fn(), zoomOut: vi.fn(), setCenter: vi.fn(), getZoom: () => 1 }),
  useViewportStore: (selector: (s: { transform: [number, number, number] }) => unknown) =>
    selector({ transform: [0, 0, 1] }),
  useNodesInitialized: () => true,
}));
vi.mock('@/features/mindmap/components/mindmap/nodes', () => ({ nodeTypes: {} }));
vi.mock('@/features/mindmap/components/mindmap/edges', () => ({ edgeTypes: {} }));
vi.mock('@/features/mindmap/init', () => ({ ensureInitialized: () => undefined }));
vi.mock('@/features/mindmap/registry', () => ({
  LayoutRegistry: { get: () => null },
  StyleRegistry: { get: () => null, getDefault: () => null },
}));

const { apiMocks, watchMock } = vi.hoisted(() => ({
  apiMocks: {
    getMindMap: vi.fn(),
    getMindMapContent: vi.fn(),
    getMindMapVersion: vi.fn(),
    getMindMapVersionContent: vi.fn(),
  },
  watchMock: vi.fn((_path: string, _listener: (event: DstuWatchEvent) => void) => () => undefined),
}));

vi.mock('@/features/mindmap/api', () => apiMocks);
vi.mock('@/dstu', () => ({ dstu: { watch: watchMock } }));
vi.mock('@/features/mindmap/hooks/useCoarsePointer', () => ({
  useCoarsePointer: () => true,
}));

import { MindMapEmbed } from '@/features/mindmap/components/mindmap/MindMapEmbed';
import { MindmapCitationCard } from '@/features/chat/components/MindmapCitationCard';
import { MindmapEmbedBlock } from '@/features/generative-ui/components/MindmapEmbedBlock';
import { MindmapEmbedHostContext } from '@/shared/mindmap/embedHost';
import { MOBILE_MINDMAP_HOST_ID, mobileMindmapHost, useMobileMindmapTargetLifetime } from '@/features/chat/components/mobileMindmapHost';
import { addTypedEventListener } from '@/events/registry';
import { createMindMapStore, registerMindMapStore } from '@/features/mindmap/store';
import { registerMindMapViewController } from '@/features/mindmap/viewController';
import { __resetMindmapNodeTargetsForTests } from '@/features/mindmap/nodeTargetBridge';

function documentJson(rootText: string): string {
  return JSON.stringify({
    version: '1.0',
    root: { id: 'root', text: rootText, children: [{ id: 'c1', text: 'child', children: [] }] },
    meta: { createdAt: '2026-01-01T00:00:00.000Z' },
  });
}

beforeEach(() => {
  apiMocks.getMindMap.mockReset().mockResolvedValue({
    id: 'mm_123',
    resourceId: 'res_1',
    title: '章节导图',
    isFavorite: false,
    defaultView: 'mindmap',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  apiMocks.getMindMapContent.mockReset().mockResolvedValue(documentJson('章节导图'));
  apiMocks.getMindMapVersion.mockReset().mockResolvedValue({
    versionId: 'mv_abc',
    mindmapId: 'mm_parent',
    resourceId: 'res_2',
    title: '历史版本',
    source: 'chat_update',
    createdAt: '2026-01-02T00:00:00.000Z',
  });
  apiMocks.getMindMapVersionContent.mockReset().mockResolvedValue(documentJson('历史版本'));
  watchMock.mockClear();
});

afterEach(() => {
  __resetMindmapNodeTargetsForTests();
  vi.clearAllMocks();
});

describe('MindMapEmbed mm_ reference (current version)', () => {
  it('loads via getMindMap/getMindMapContent, subscribes updates, and opens itself', async () => {
    render(<MindMapEmbed mindmapId="mm_123" />);

    await screen.findByTestId('embed-flow');
    expect(apiMocks.getMindMap).toHaveBeenCalledWith('mm_123');
    expect(apiMocks.getMindMapContent).toHaveBeenCalledWith('mm_123');
    expect(apiMocks.getMindMapVersion).not.toHaveBeenCalled();
    // 当前版本引用：订阅 dstu 更新（编辑器改动时静默刷新聊天卡片）
    expect(watchMock).toHaveBeenCalled();
    expect(screen.getByText('章节导图')).toBeInTheDocument();

    const navSpy = vi.fn();
    window.addEventListener('NAVIGATE_TO_VIEW', navSpy);
    fireEvent.click(screen.getByRole('button', { name: 'embed.openInNewWindow' }));
    window.removeEventListener('NAVIGATE_TO_VIEW', navSpy);

    expect(navSpy).toHaveBeenCalledTimes(1);
    expect((navSpy.mock.calls[0][0] as CustomEvent).detail).toEqual({
      view: 'learning-hub',
      openResource: '/mm_123',
    });
  });
});

describe('MindMapEmbed mv_ reference (version snapshot)', () => {
  it('loads via version APIs, skips the live watch, and opens the parent mind map', async () => {
    render(<MindMapEmbed versionId="mv_abc" />);

    await screen.findByTestId('embed-flow');
    expect(apiMocks.getMindMapVersion).toHaveBeenCalledWith('mv_abc');
    expect(apiMocks.getMindMapVersionContent).toHaveBeenCalledWith('mv_abc');
    expect(apiMocks.getMindMap).not.toHaveBeenCalled();
    // 版本快照不可变：不订阅 dstu 更新
    expect(watchMock).not.toHaveBeenCalled();

    const navSpy = vi.fn();
    window.addEventListener('NAVIGATE_TO_VIEW', navSpy);
    fireEvent.click(screen.getByRole('button', { name: 'embed.openInNewWindow' }));
    window.removeEventListener('NAVIGATE_TO_VIEW', navSpy);

    // mv_ 引用「打开」必须落到父导图（历史回归：曾经直接跳过）
    expect(navSpy).toHaveBeenCalledTimes(1);
    expect((navSpy.mock.calls[0][0] as CustomEvent).detail).toEqual({
      view: 'learning-hub',
      openResource: '/mm_parent',
    });
  });

  it('renders empty version content as a default root instead of an error', async () => {
    apiMocks.getMindMapVersionContent.mockResolvedValue(null);
    render(<MindMapEmbed versionId="mv_abc" />);

    await screen.findByTestId('embed-flow');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Mobile chat mind map actions', () => {
  function renderMobileCitation(props: React.ComponentProps<typeof MindmapCitationCard>) {
    const preview = vi.fn();
    onTestFinished(addTypedEventListener('CHAT_OPEN_ATTACHMENT_PREVIEW', preview));
    render(
      <MindmapEmbedHostContext.Provider value={mobileMindmapHost}>
        <MindmapCitationCard {...props} />
      </MindmapEmbedHostContext.Provider>,
    );
    return preview;
  }

  function mountEditor(id: string, host = MOBILE_MINDMAP_HOST_ID) {
    const editor = createMindMapStore();
    const switchView = vi.fn(editor.getState().setCurrentView);
    const offController = registerMindMapViewController(editor, { switchView });
    const unregister = registerMindMapStore(id, editor, `${host}:${id}`);
    onTestFinished(() => {
      unregister();
      offController();
      editor.getState().destroy();
    });
    return { editor, switchView };
  }

  it('uses the local editor for embedded actions and honors an explicit opener first', async () => {
    const host = { id: 'local-editor', open: vi.fn() };
    const explicit = vi.fn();
    const preview = vi.fn();
    onTestFinished(addTypedEventListener('CHAT_OPEN_ATTACHMENT_PREVIEW', preview));
    const card = (onOpen?: typeof explicit) => (
      <MindmapEmbedHostContext.Provider value={host}>
        <MindMapEmbed mindmapId="mm_123" displayTitle="章节" focusNodeHint="c1" onOpen={onOpen} />
      </MindmapEmbedHostContext.Provider>
    );
    const { rerender } = render(card());
    fireEvent.click(await screen.findByRole('button', { name: 'toolbar.outline' }));
    expect(host.open).toHaveBeenCalledExactlyOnceWith({ id: 'mm_123', title: '章节', nodeHint: 'c1', view: 'outline' });
    rerender(card(explicit));
    fireEvent.click(screen.getByRole('button', { name: 'embed.openInNewWindow' }));
    expect(explicit).toHaveBeenCalledExactlyOnceWith('mm_123');
    expect(host.open).toHaveBeenCalledOnce();
    expect(preview).not.toHaveBeenCalled();
  });

  it('opens the map outside the canvas without duplicating controls or hijacking gestures', async () => {
    const { editor, switchView } = mountEditor('mm_123');
    editor.setState({ mindmapId: 'mm_123', currentView: 'outline' });
    const preview = renderMobileCitation({ mindmapId: 'mm_123', displayTitle: '章节导图' });
    const flow = await screen.findByTestId('embed-flow');
    expect(flow).toHaveAttribute('data-prevent-scrolling', 'false');
    expect(flow).toHaveAttribute('data-pan-on-drag', 'false');
    expect(flow).toHaveAttribute('data-zoom-on-scroll', 'false');
    const open = screen.getByRole('button', { name: 'embed.openMap' });
    const outline = screen.getByRole('button', { name: 'toolbar.outline' });
    for (const action of [open, outline]) {
      expect(action).toHaveClass('min-h-[var(--touch-target-size)]', 'min-w-[var(--touch-target-size)]');
      expect(action.closest('.mindmap-container')).toBeNull();
    }
    expect(screen.queryByRole('button', { name: 'actions.open' })).toBeNull();
    expect(apiMocks.getMindMap).toHaveBeenCalledTimes(1);
    fireEvent.click(flow);
    fireEvent.click(screen.getByRole('button', { name: 'embed.zoomIn' }));
    expect(preview).not.toHaveBeenCalled();
    fireEvent.click(open);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview.mock.calls[0][0]).toEqual({ id: 'mm_123', type: 'mindmap', title: '章节导图' });
    await vi.dynamicImportSettled();
    expect(switchView).toHaveBeenCalledExactlyOnceWith('mindmap');
  });

  it('supports pinch and full-map fit in touch previews without duplicating zoom buttons', async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
    onTestFinished(() => {
      if (original) Object.defineProperty(navigator, 'maxTouchPoints', original);
      else Reflect.deleteProperty(navigator, 'maxTouchPoints');
    });
    renderMobileCitation({ mindmapId: 'mm_123', displayTitle: '章节导图' });
    const flow = await screen.findByTestId('embed-flow');
    expect(flow).toHaveAttribute('data-zoom-on-pinch', 'true');
    expect(flow).toHaveAttribute('data-pan-on-drag', 'true');
    expect(flow).toHaveAttribute('data-prevent-scrolling', 'false');
    expect(flow).toHaveAttribute('data-fit-min-zoom', '0.1');
    expect(screen.queryByRole('button', { name: 'embed.zoomIn' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'embed.zoomOut' })).toBeNull();
    expect(screen.getByRole('button', { name: 'embed.fitView' })).toBeVisible();
  });

  it('opens the snapshot parent in outline after the chat editor loads, preserving the node hint', async () => {
    apiMocks.getMindMap.mockResolvedValue({ id: 'mm_parent' });
    const background = mountEditor('mm_parent', 'learning-hub');
    background.editor.setState({ mindmapId: 'mm_parent' });
    const preview = renderMobileCitation({ versionId: 'mv_abc', nodeHint: 'child' });
    const outline = await screen.findByRole('button', { name: 'toolbar.outline' });
    expect(apiMocks.getMindMap).toHaveBeenCalledWith('mm_parent');
    expect(apiMocks.getMindMapContent).not.toHaveBeenCalled();
    expect(screen.getByText('历史版本')).toBeInTheDocument();
    fireEvent.click(outline);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview.mock.calls[0][0].id).toBe('mm_parent');
    await vi.dynamicImportSettled();
    const { editor, switchView } = mountEditor('mm_parent');
    expect(switchView).not.toHaveBeenCalled();
    editor.setState({ mindmapId: 'mm_parent', document: JSON.parse(documentJson('当前导图')) });
    expect(switchView).toHaveBeenCalledExactlyOnceWith('outline');
    expect(editor.getState().focusedNodeId).toBe('c1');
    expect(background.switchView).not.toHaveBeenCalled();
  });

  it('routes structured chat artifacts through the same host and drops stale actions on replacement', async () => {
    const preview = vi.fn();
    onTestFinished(addTypedEventListener('CHAT_OPEN_ATTACHMENT_PREVIEW', preview));
    const artifact = (versionId?: string) => (
      <MindmapEmbedHostContext.Provider value={mobileMindmapHost}>
        <MindmapEmbedBlock mindmapId={versionId ? undefined : 'mm_123'} versionId={versionId} height={280} />
      </MindmapEmbedHostContext.Provider>
    );
    const { rerender } = render(artifact());
    fireEvent.click(await screen.findByRole('button', { name: 'embed.openMap' }));
    expect(preview.mock.calls[0][0].id).toBe('mm_123');
    apiMocks.getMindMap.mockResolvedValue({ id: 'mm_parent' });
    rerender(artifact('mv_abc'));
    expect(screen.queryByRole('button', { name: 'toolbar.outline' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'toolbar.outline' }));
    expect(preview.mock.calls[1][0].id).toBe('mm_parent');
    const { editor, switchView } = mountEditor('mm_parent');
    editor.setState({ mindmapId: 'mm_parent' });
    await vi.dynamicImportSettled();
    expect(switchView).toHaveBeenCalledExactlyOnceWith('outline');
  });

  it.each([
    ['session-a', undefined],
    ['session-b', 'mm_123'],
    ['session-a', 'mm_other'],
  ])('cancels delayed opens on panel or session change (%s, %s)', async (session, openId) => {
    const { rerender } = renderHook(
      ({ session, openId }: { session: string; openId?: string }) => useMobileMindmapTargetLifetime(session, openId),
      { initialProps: { session: 'session-a', openId: 'mm_123' as string | undefined } },
    );
    renderMobileCitation({ mindmapId: 'mm_123', nodeHint: 'child' });
    fireEvent.click(await screen.findByRole('button', { name: 'toolbar.outline' }));
    await vi.dynamicImportSettled();
    rerender({ session, openId });
    const { editor, switchView } = mountEditor('mm_123');
    editor.setState({ mindmapId: 'mm_123', document: JSON.parse(documentJson('当前导图')) });
    expect(switchView).not.toHaveBeenCalled();
    expect(editor.getState().focusedNodeId).not.toBe('c1');
  });

  it.each(['space', 'view'])('revokes the mobile outline across a %s round trip and accepts a new click', async kind => {
    renderHook(() => useMobileMindmapTargetLifetime('session-a', 'mm_123'));
    renderMobileCitation({ mindmapId: 'mm_123', nodeHint: 'child' });
    const open = await screen.findByRole('button', { name: 'toolbar.outline' });
    fireEvent.click(open);
    await vi.dynamicImportSettled();
    if (kind === 'space') {
      const { activeSpaceId, setActiveSpace } = useStudySpaceStore.getState();
      setActiveSpace('space_b');
      setActiveSpace(activeSpaceId);
    } else {
      const { currentView, setCurrentView } = useViewStore.getState();
      setCurrentView('learning-hub');
      setCurrentView(currentView);
    }
    const { editor, switchView } = mountEditor('mm_123');
    editor.setState({ mindmapId: 'mm_123', document: JSON.parse(documentJson('当前导图')) });
    expect(switchView).not.toHaveBeenCalled();
    expect(editor.getState().focusedNodeId).not.toBe('c1');
    fireEvent.click(open);
    await vi.dynamicImportSettled();
    expect(switchView).toHaveBeenCalledExactlyOnceWith('outline');
    expect(editor.getState().focusedNodeId).toBe('c1');
  });

  it('keeps an orphaned snapshot readable without offering edit actions', async () => {
    apiMocks.getMindMap.mockResolvedValue(null);
    renderMobileCitation({ versionId: 'mv_abc' });
    await screen.findByTestId('embed-flow');
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(apiMocks.getMindMap).toHaveBeenCalledWith('mm_parent');
    expect(screen.queryByText('embed.openMap')).toBeNull();
    expect(screen.queryByText('toolbar.outline')).toBeNull();
  });

  it.each(['deleted', 'purged'] as const)('withdraws live map actions on a path-only %s event', async type => {
    const preview = renderMobileCitation({ mindmapId: 'mm_123' });
    const open = await screen.findByRole('button', { name: 'embed.openMap' });
    const change = watchMock.mock.calls[0][1];
    act(() => change({ type, path: '/mindmaps/mm_1234' }));
    expect(open).toBeEnabled();
    act(() => change({ type, path: '/mindmaps/mm_123' }));
    expect(screen.getByRole('alert')).toHaveTextContent('embed.notFound');
    expect(screen.queryByTestId('embed-flow')).toBeNull();
    expect(preview).not.toHaveBeenCalled();
    act(() => change({ type: 'restored', path: '/_trash/mm_123' }));
    fireEvent.click(await screen.findByRole('button', { name: 'toolbar.outline' }));
    expect(preview).toHaveBeenCalledOnce();
    expect(preview.mock.calls[0][0].id).toBe('mm_123');
  });

  it('ignores a late parent check after deletion, then rechecks only the parent on restore', async () => {
    let release!: (parent: { id: string }) => void;
    apiMocks.getMindMap.mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
      .mockResolvedValue({ id: 'mm_parent' });
    const preview = renderMobileCitation({ versionId: 'mv_abc' });
    await screen.findByTestId('embed-flow');
    const change = watchMock.mock.calls[0][1];
    act(() => change({ type: 'deleted', path: '/mindmaps/mm_parent' }));
    await act(async () => { release({ id: 'mm_parent' }); });
    expect(screen.queryByText('toolbar.outline')).toBeNull();
    expect(screen.getByText('历史版本')).toBeInTheDocument();
    act(() => change({ type: 'restored', path: '/_trash/mm_parent' }));
    fireEvent.click(await screen.findByRole('button', { name: 'toolbar.outline' }));
    expect(preview.mock.calls[0][0].id).toBe('mm_parent');
    expect(apiMocks.getMindMapVersionContent).toHaveBeenCalledOnce();
    expect(apiMocks.getMindMapContent).not.toHaveBeenCalled();
  });

  it('keeps desktop chat and explicitly read-only embeds unchanged', async () => {
    const { rerender } = render(<MindmapCitationCard versionId="mv_abc" />);
    await screen.findByRole('button', { name: 'actions.open' });
    expect(screen.queryByText('toolbar.outline')).toBeNull();
    rerender(<MindMapEmbed versionId="mv_abc" showOpenButton={false} showViewActions onOpen={vi.fn()} />);
    await screen.findByTestId('embed-flow');
    expect(screen.queryByText('embed.openMap')).toBeNull();
    expect(screen.queryByText('toolbar.outline')).toBeNull();
    expect(apiMocks.getMindMap).not.toHaveBeenCalled();
  });
});

describe('MindMapEmbed failure handling', () => {
  it('shows the retry-able error card when the mm_ resource is missing', async () => {
    apiMocks.getMindMap.mockResolvedValue(null);
    apiMocks.getMindMapContent.mockResolvedValue(null);
    render(<MindMapEmbed mindmapId="mm_gone" />);

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByText('embed.notFound')).toBeInTheDocument();

    // 重试按钮触发重新拉取
    apiMocks.getMindMap.mockResolvedValue({
      id: 'mm_gone',
      resourceId: 'res_3',
      title: '恢复的导图',
      isFavorite: false,
      defaultView: 'mindmap',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    apiMocks.getMindMapContent.mockResolvedValue(documentJson('恢复的导图'));
    fireEvent.click(screen.getByRole('button', { name: /shellV2\.embed\.retry/ }));
    await screen.findByTestId('embed-flow');
  });
});
