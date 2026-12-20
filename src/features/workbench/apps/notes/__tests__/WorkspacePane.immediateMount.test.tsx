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
  default: ({ resourceId }: { resourceId: string }) => (
    <div data-testid="mock-unified-panel" data-resource-id={resourceId}>
      editor:{resourceId}
    </div>
  ),
}));

import { WorkspacePane } from '../components/WorkspacePane';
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
