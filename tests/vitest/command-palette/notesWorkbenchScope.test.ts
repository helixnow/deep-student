import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';

import {
  notesCommands,
  NOTES_WORKSPACE_COMMAND_EVENT,
  type NotesWorkspaceCommandDetail,
} from '@/command-palette/modules/notes.commands';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import type { DependencyResolver } from '@/command-palette/registry/types';
import {
  registerWorkspaceHost,
  resetWorkspaceRegistryForTests,
} from '@/features/workbench/apps/notes/workspaceRegistry';

function createDeps(
  view: ReturnType<DependencyResolver['getCurrentView']>,
  focusedWorkbenchAppTypeId: string | null = null,
): DependencyResolver {
  return {
    navigate: () => undefined,
    getCurrentView: () => view,
    getFocusedWorkbenchAppTypeId: () => focusedWorkbenchAppTypeId,
    t: ((key: string) => key) as unknown as TFunction,
    showNotification: () => undefined,
    toggleTheme: () => undefined,
    isDarkMode: () => false,
    switchLanguage: () => undefined,
    getCurrentLanguage: () => 'zh-CN',
    openCommandPalette: () => undefined,
    closeCommandPalette: () => undefined,
  };
}

function listenForNewNote() {
  const workspaceListener = vi.fn();
  const legacyListener = vi.fn();
  const stop = registerEventEntries([
    { target: 'window', type: NOTES_WORKSPACE_COMMAND_EVENT, listener: workspaceListener },
    { target: 'window', type: 'NOTES_CREATE_NEW', listener: legacyListener },
  ]);
  return { workspaceListener, legacyListener, stop };
}

describe('notes command workbench scope', () => {
  const newNote = notesCommands.find((command) => command.id === 'notes.new');

  afterEach(() => resetWorkspaceRegistryForTests());

  it('exposes only active Notes commands in the Workbench and removes AI continue', () => {
    expect(newNote?.visibleInViews).toContain('workbench');
    expect(newNote?.isEnabled?.(createDeps('workbench', 'notes'))).toBe(true);
    expect(newNote?.isEnabled?.(createDeps('workbench', 'files'))).toBe(false);
    expect(newNote?.isEnabled?.(createDeps('chat-v2'))).toBe(false);
    expect(notesCommands.some((command) => command.id === 'notes.ai-continue')).toBe(false);
  });

  it('uses the workspace bridge instead of the legacy new-note event in the Workbench', () => {
    if (!newNote) throw new Error('notes.new command must be registered');

    const { workspaceListener, legacyListener, stop } = listenForNewNote();

    try {
      newNote.execute(createDeps('workbench', 'notes'));

      expect(legacyListener).not.toHaveBeenCalled();
      expect(workspaceListener).toHaveBeenCalledTimes(1);
      const event = workspaceListener.mock.calls[0][0] as CustomEvent<NotesWorkspaceCommandDetail>;
      expect(event.detail).toEqual({ action: 'create-note' });
    } finally {
      stop();
    }
  });

  it('keeps the legacy event path for Learning Hub', () => {
    if (!newNote) throw new Error('notes.new command must be registered');

    const { workspaceListener, legacyListener, stop } = listenForNewNote();

    try {
      newNote.execute(createDeps('learning-hub'));

      expect(workspaceListener).not.toHaveBeenCalled();
      expect(legacyListener).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it.each([
    ['notes.new-folder', 'create-folder', 'NOTES_CREATE_FOLDER', 'learningHub:create-folder'],
    ['notes.search', 'search-content', 'NOTES_FOCUS_SEARCH', 'learningHub:focus-search'],
    ['notes.save', 'force-save', 'NOTES_FORCE_SAVE', null],
    ['notes.insert-math', 'insert-math', 'NOTES_INSERT_MATH', null],
    ['notes.insert-table', 'insert-table', 'NOTES_INSERT_TABLE', null],
    ['notes.insert-codeblock', 'insert-codeblock', 'NOTES_INSERT_CODEBLOCK', null],
    ['notes.insert-link', 'insert-link', 'NOTES_INSERT_LINK', null],
    ['notes.insert-image', 'insert-image', 'NOTES_INSERT_IMAGE', null],
  ])('routes %s once per supported view', (id, action, legacy, files) => {
    const command = notesCommands.find(item => item.id === id)!;
    const received: Array<[string, unknown]> = [];
    const types = [NOTES_WORKSPACE_COMMAND_EVENT, legacy, 'learningHub:create-folder', 'learningHub:focus-search'];
    const stop = registerEventEntries(types.map(type => ({
      target: 'window',
      type,
      listener: (event: Event) => received.push([event.type, (event as CustomEvent).detail]),
    })));
    try {
      command.execute(createDeps('workbench', 'notes'));
      expect(received.splice(0)).toEqual([[NOTES_WORKSPACE_COMMAND_EVENT, { action }]]);
      command.execute(createDeps('learning-hub'));
      expect(received.splice(0)).toEqual([[legacy, null]]);
      command.execute(createDeps('workbench', 'files'));
      expect(received.splice(0)).toEqual(files ? [[files, null]] : []);
      command.execute(createDeps('workbench', 'chat'));
      expect(received).toEqual([]);
    } finally {
      stop();
    }
  });

  it('does not present Markdown-editor commands as runnable for a mind map tab', () => {
    const editorCommandIds = [
      'notes.save',
      'notes.toggle-outline',
      'notes.insert-math',
      'notes.insert-table',
      'notes.insert-codeblock',
      'notes.insert-link',
      'notes.insert-image',
    ];
    registerWorkspaceHost('notes-window', {
      openResource: vi.fn(),
      getActiveResource: () => ({ type: 'mindmap', id: 'mindmap_1' }),
    });
    const workbenchNotes = createDeps('workbench', 'notes');

    for (const id of editorCommandIds) {
      expect(notesCommands.find((command) => command.id === id)?.isEnabled?.(workbenchNotes), id).toBe(false);
    }
    expect(notesCommands.find((command) => command.id === 'notes.toggle-sidebar')?.isEnabled?.(workbenchNotes)).toBe(true);
    expect(notesCommands.find((command) => command.id === 'notes.export-current')?.isEnabled?.(workbenchNotes)).toBe(true);
  });
});
