import React, { useLayoutEffect } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, render } from '@testing-library/react';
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

  it('synchronously renders the active tab even on initial SSR/render pass before useEffect runs', () => {
    const tabs: WorkspaceTab[] = [
      { key: 'note:n1', type: 'note', id: 'n1', title: 'First Note' },
      { key: 'note:n2', type: 'note', id: 'n2', title: 'Second Note' },
    ];

    const html = renderToStaticMarkup(
      <WorkspacePane
        paneId="main"
        tabs={tabs}
        activeKey="note:n2"
        windowId="wb-notes-1"
        workspaceActive={false}
        onActivate={vi.fn()}
        onTitleChange={vi.fn()}
        onSaveStateChange={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="mock-unified-panel"');
    expect(html).toContain('data-resource-id="n2"');
    expect(html).not.toContain('data-nes-empty-pane');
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
