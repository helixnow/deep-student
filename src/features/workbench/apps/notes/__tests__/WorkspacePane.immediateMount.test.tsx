import React, { useLayoutEffect } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string, fallback?: string) => fallback ?? k }),
  };
});

vi.mock('@/features/learning-hub/apps/UnifiedAppPanel', () => ({
  default: function Panel({ resourceId }: { resourceId: string }) {
    const visible = useNotesChromeSlotVisible();
    return (
      <div data-testid="mock-unified-panel" data-resource-id={resourceId} data-chrome={visible}>
        editor:{resourceId}
      </div>
    );
  },
}));

vi.mock('@/features/mindmap/MindMapContentView', () => ({
  MindMapContentView: React.forwardRef(function MapEditor(
    { storeInstanceId, isActive }: { storeInstanceId: string; isActive: boolean }, ref,
  ) {
    const handle = React.useMemo(() => ({ discardDraft: vi.fn(), switchView: vi.fn() }), []);
    React.useImperativeHandle(ref, () => handle, [handle]);
    return <div data-testid={storeInstanceId} data-active={isActive} />;
  }),
}));

import { createMindMapStore, registerMindMapStore } from '@/features/mindmap/store/mindmapStore';
import { useNotesChromeSlotVisible } from '@/features/notes/notesChromeSlot';
import { WorkspacePane, type WorkspacePaneProps } from '../components/WorkspacePane';
import type { WorkspaceTab } from '../workspaceTreeModel';

describe('WorkspacePane immediate active tab mount & render-paused CSS', () => {
  afterEach(() => cleanup());

  it('keeps all five launch actions and shows the recent file name only once', () => {
    const launch = [vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    const onOpenRecent = vi.fn();
    const recent = { type: 'note' as const, id: 'n1', name: '光合作用', path: '/n1', sourceId: 'n1', createdAt: 1, updatedAt: 2 };
    const panel = render(<WorkspacePane
      paneId="main" tabs={[]} activeKey={null} workspaceActive windowId="mock"
      onActivate={vi.fn()} onTitleChange={vi.fn()} onSaveStateChange={vi.fn()}
      onCreateNote={launch[0]} onCreateMindmap={launch[1]} onOpenSearch={launch[2]}
      onImport={launch[3]} onAskAgent={launch[4]}
      recentResources={[recent]} onOpenRecent={onOpenRecent}
    />);
    const actions = panel.getByRole('group');
    const buttons = actions.querySelectorAll('button');
    expect(buttons).toHaveLength(5);
    buttons.forEach((button, index) => {
      fireEvent.click(button);
      expect(launch[index]).toHaveBeenCalledOnce();
    });
    expect(actions.querySelectorAll('kbd')).toHaveLength(2);
    fireEvent.click(panel.getByRole('button', { name: recent.name }));
    expect(onOpenRecent).toHaveBeenCalledWith(recent);
  });

  it('synchronously mounts active .notes-document-host on cold render and synchronously renders UnifiedAppPanel once lazy chunk resolves (before useEffect)', async () => {
    const tabs: WorkspaceTab[] = [
      { key: 'note:n1', type: 'note', id: 'n1', title: 'First Note' },
      { key: 'note:n2', type: 'note', id: 'n2', title: 'Second Note' },
    ];

    const paneElement = (
      <WorkspacePane
        paneId="main"
        tabs={tabs}
        activeKey="note:n2"
        windowId="wb-notes-1"
        workspaceActive={false}
        onActivate={vi.fn()}
        onTitleChange={vi.fn()}
        onSaveStateChange={vi.fn()}
      />
    );

    // Cold render before React.lazy resolves: active document host & Suspense fallback mount synchronously, never empty pane
    const coldHtml = renderToStaticMarkup(paneElement);
    expect(coldHtml).toContain('class="notes-document-host"');
    expect(coldHtml).toContain('data-resource-id="n2"');
    expect(coldHtml).toContain('class="notes-mindmap-loading"');
    expect(coldHtml).not.toContain('data-nes-empty-pane');

    // Resolve lazy UnifiedAppPanel chunk on microtask queue
    const view = render(paneElement);
    const panel = await view.findByTestId('mock-unified-panel');
    expect(panel.getAttribute('data-resource-id')).toBe('n2');
    view.unmount();

    // Warm SSR/initial render pass (no useEffect executed): active tab renders UnifiedAppPanel synchronously
    const warmHtml = renderToStaticMarkup(paneElement);
    expect(warmHtml).toContain('data-testid="mock-unified-panel"');
    expect(warmHtml).toContain('data-resource-id="n2"');
    expect(warmHtml).not.toContain('data-resource-id="n1"');
    expect(warmHtml).not.toContain('data-nes-empty-pane');
  });

  it('renders newly activated tab during commit (before useEffect updates mountedKeys) when transitioning from null activeKey', () => {
    const tabs: WorkspaceTab[] = [
      { key: 'note:n1', type: 'note', id: 'n1', title: 'First Note' },
      { key: 'note:n2', type: 'note', id: 'n2', title: 'Second Note' },
    ];
    let panelPresentDuringLayoutEffect = false;

    const Probe: React.FC<{ activeKey: string | null }> = ({ activeKey }) => {
      const hostRef = React.useRef<HTMLDivElement>(null);
      useLayoutEffect(() => {
        if (activeKey === 'note:n2') {
          // Runs before WorkspacePane's passive useEffect updates mountedKeys
          panelPresentDuringLayoutEffect = Boolean(
            hostRef.current?.querySelector('[data-testid="mock-unified-panel"][data-resource-id="n2"]'),
          );
        }
      }, [activeKey]);
      return (
        <div ref={hostRef}>
          <WorkspacePane
            paneId="main"
            tabs={tabs}
            activeKey={activeKey}
            windowId="wb-notes-1"
            workspaceActive={false}
            onActivate={vi.fn()}
            onTitleChange={vi.fn()}
            onSaveStateChange={vi.fn()}
          />
        </div>
      );
    };

    const { rerender } = render(<Probe activeKey={null} />);
    rerender(<Probe activeKey="note:n2" />);
    expect(panelPresentDuringLayoutEffect).toBe(true);
  });

  it('releases only the closed split handle when another window shows the same map', async () => {
    const tab: WorkspaceTab = { key: 'mindmap:mm_1', type: 'mindmap', id: 'mm_1', title: 'Map' };
    const mirror = { ...tab, key: tab.key + '#split' };
    const one: WorkspacePaneProps['mindmapHandles'] = new Map();
    const two: WorkspacePaneProps['mindmapHandles'] = new Map();
    const pane = (windowId: string, resource: WorkspaceTab) => (
      <WorkspacePane paneId={resource === mirror ? 'right' : 'main'} tabs={[resource]} activeKey={resource.key}
        windowId={windowId} workspaceActive={resource === mirror} mindmapHandles={windowId === 'one' ? one : two}
        onActivate={vi.fn()} onTitleChange={vi.fn()} onSaveStateChange={vi.fn()} />
    );
    const view = render(<>{pane('one', tab)}{pane('two', tab)}{pane('one', mirror)}</>);
    expect(await view.findByTestId('one:' + mirror.key)).toHaveAttribute('data-active', 'true');
    expect(view.getByTestId('two:' + tab.key)).toHaveAttribute('data-active', 'false');
    const original = one.get(tab.key);
    const remote = two.get(tab.key);
    expect(original).toBeDefined();
    expect(remote).toBeDefined();
    expect(one.get(mirror.key)).toBeDefined();
    view.rerender(<>{pane('one', tab)}{pane('two', tab)}</>);
    expect(one.has(mirror.key)).toBe(false);
    expect(one.get(tab.key)).toBe(original);
    expect(two.get(tab.key)).toBe(remote);
  });

  it('keeps pending maps per window and mirror, evicting clean tabs beyond the two most recent', async () => {
    const map: WorkspaceTab = { key: 'mindmap:mm_1', type: 'mindmap', id: 'mm_1', title: 'Map' };
    const mirror = { ...map, key: map.key + '#split' };
    const notes: WorkspaceTab[] = ['a', 'b'].map((id) => ({ key: 'note:' + id, type: 'note', id, title: id }));
    const handles: WorkspacePaneProps['mindmapHandles'] = new Map();
    const pane = (activeKey: string) => (
      <WorkspacePane paneId="main" tabs={[map, mirror, ...notes]} activeKey={activeKey}
        windowId="one" workspaceActive={false} mindmapHandles={handles}
        onActivate={vi.fn()} onTitleChange={vi.fn()} onSaveStateChange={vi.fn()} />
    );
    const register = (instance: string, isDirty: boolean, isSaving: boolean) => {
      const store = createMindMapStore();
      store.setState({ mindmapId: map.id, isDirty, isSaving });
      return { store, release: registerMindMapStore(map.id, store, instance) };
    };
    const main = register('one:' + map.key, true, false);
    const split = register('one:' + mirror.key, false, true);
    const decoy = register('two:' + mirror.key, false, false);
    try {
      const view = render(pane(map.key));
      expect(await view.findByTestId('one:' + map.key)).toHaveAttribute('data-active', 'false');
      view.rerender(pane(mirror.key));
      view.rerender(pane('note:a'));
      await view.findByTestId('mock-unified-panel');
      view.rerender(pane('note:b'));
      expect(handles.size).toBe(2);
      expect(view.getAllByTestId('mock-unified-panel').map((el) => el.dataset.chrome)).toEqual(['false', 'true']);
      split.store.setState({ isSaving: false });
      view.rerender(pane('note:a'));
      expect([...handles.keys()]).toEqual([map.key]);
      main.store.setState({ isDirty: false });
      view.rerender(pane('note:b'));
      expect(handles.size).toBe(0);
      expect(view.container.querySelectorAll('.notes-document-host')).toHaveLength(2);
    } finally {
      main.release();
      split.release();
      decoy.release();
    }
  });

  it('disables crossfade animation on .notes-document-host under data-wb-render-paused instead of pausing at opacity 0', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'src/features/workbench/apps/notes/NotesWorkspaceApp.css'),
      'utf-8',
    );
    expect(css).toMatch(
      /\.notes-workspace\[data-wb-render-paused\]\s+\.notes-document-host\s*\{\s*animation:\s*none\s*!important;\s*transition:\s*none\s*!important;\s*\}/,
    );
    expect(css).not.toMatch(
      /\.notes-workspace\[data-wb-render-paused\]\s+\.notes-document-host[^{]*\{[^}]*animation-play-state:\s*paused/,
    );
  });
});
