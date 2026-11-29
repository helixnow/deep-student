import { describe, expect, it } from 'vitest';
import { shouldReloadWorkspacePaneTab } from '../NotesWorkspaceApp';
import type { WorkspaceTab } from '../workspaceTreeModel';

const sampleTab: WorkspaceTab = {
  key: 'note:n1',
  type: 'note',
  id: 'n1',
  title: 'New Note',
};

describe('P17: shouldReloadWorkspacePaneTab guard against newly created / just-opened pane remount', () => {
  it('does NOT reload pane when previousUpdatedAt is undefined (newly created or just-opened note)', () => {
    expect(
      shouldReloadWorkspacePaneTab({
        tab: sampleTab,
        hasResource: true,
        saveState: 'saved',
        syncHydrationPending: false,
        hadLoadedBefore: true,
        previousUpdatedAt: undefined,
        nextUpdatedAt: 1_700_000_000_000,
      }),
    ).toBe(false);
  });

  it('reloads clean pane only when a known note has a strictly newer updatedAt', () => {
    expect(
      shouldReloadWorkspacePaneTab({
        tab: sampleTab,
        hasResource: true,
        saveState: 'saved',
        syncHydrationPending: false,
        hadLoadedBefore: true,
        previousUpdatedAt: 1000,
        nextUpdatedAt: 1000,
      }),
    ).toBe(false);

    expect(
      shouldReloadWorkspacePaneTab({
        tab: sampleTab,
        hasResource: true,
        saveState: 'saved',
        syncHydrationPending: false,
        hadLoadedBefore: true,
        previousUpdatedAt: 1000,
        nextUpdatedAt: 2000,
      }),
    ).toBe(true);
  });

  it('never reloads a dirty or saving pane even when timestamp advances or sync hydration is pending', () => {
    expect(
      shouldReloadWorkspacePaneTab({
        tab: sampleTab,
        hasResource: true,
        saveState: 'dirty',
        syncHydrationPending: true,
        hadLoadedBefore: true,
        previousUpdatedAt: 1000,
        nextUpdatedAt: 2000,
      }),
    ).toBe(false);
  });

  it('reloads a clean pane when explicit syncHydrationPending is true', () => {
    expect(
      shouldReloadWorkspacePaneTab({
        tab: sampleTab,
        hasResource: true,
        saveState: 'saved',
        syncHydrationPending: true,
        hadLoadedBefore: true,
        previousUpdatedAt: undefined,
        nextUpdatedAt: 2000,
      }),
    ).toBe(true);
  });
});
