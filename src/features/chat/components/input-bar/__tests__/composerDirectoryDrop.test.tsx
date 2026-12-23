import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from 'zustand';
import { createInstance } from 'i18next';
import { InputBarUI } from '../InputBarUI';
import { sessionManager } from '../../../core/session/sessionManager';
import { ATTACHMENT_MAX_COUNT } from '../../../core/constants';
import { VFS_MAX_INJECTION_ITEMS } from '../../../context/vfsRefTypes';
import enDrag from '@/locales/en-US/drag_drop.json';
import zhDrag from '@/locales/zh-CN/drag_drop.json';
import enChat from '@/locales/en-US/chatV2.json';
import zhChat from '@/locales/zh-CN/chatV2.json';
import enAnalysis from '@/locales/en-US/analysis.json';
import zhAnalysis from '@/locales/zh-CN/analysis.json';

type Drop = { payload: { type: 'drop'; paths: string[]; entries: { path: string; kind: 'directory' | 'file' }[] } };
const bridge = vi.hoisted(() => ({
  invoke: vi.fn(), notify: vi.fn(), listeners: new Set<(event: Drop) => void>(), mobile: false,
}));
const i18n = createInstance();

// Keep the actual idle/ready effect and drag listeners, without adding
// half a second of startup delay to every independent scenario.
vi.mock('../inputBarConfig', async original => {
  const actual = await original<typeof import('../inputBarConfig')>();
  return { ...actual, INPUT_BAR_CONFIG: { ...actual.INPUT_BAR_CONFIG, delays: { idle: 0, heavyUI: 0 } } };
});
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke, convertFileSrc: (path: string) => path }));
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (fn: (event: Drop) => void) => {
      bridge.listeners.add(fn);
      return () => bridge.listeners.delete(fn);
    },
  }),
}));
vi.mock('react-i18next', async original => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: i18n.t, i18n }),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: bridge.notify }));
vi.mock('@/components/layout/MobileLayoutContext', () => ({
  useMobileLayoutSafe: () => ({ isMobile: bridge.mobile, isFullscreenContent: false }),
}));
vi.mock('@/hooks/usePdfProcessingProgress', () => ({ usePdfProcessingProgress: vi.fn() }));
vi.mock('@/features/chat/hooks/useAvailableModels', () => ({ isCurrentChatModelMultimodal: async () => false }));
vi.mock('../../../resources', async original => {
  const actual = await original<typeof import('../../../resources')>();
  return { ...actual, resourceStoreApi: actual.tauriResourceStoreApi };
});

const first = 'composer-folder-a';
const second = 'composer-folder-b';
const state = (id = first) => sessionManager.peek(id)!.getState();
const calls = (name: string) => bridge.invoke.mock.calls.filter(([command]) => command === name).map(([, args]) => args);
const results = () => bridge.notify.mock.calls.filter(([type]) => type !== 'info');
const item = (entityId: string, disposition = 'imported', relativePath = entityId + '.md') => ({
  entityId, disposition, relativePath, kind: 'file',
});
const directory = (relativePath: string) => ({ kind: 'directory', relativePath, disposition: 'reused' });
type Entry = ReturnType<typeof item> | ReturnType<typeof directory>;
function receipt(entries: Entry[], offset = 0, totalEntries = entries.length) {
  const count = (type: string) => entries.filter(e => e.disposition === type).length;
  const hasMore = offset + entries.length < totalEntries;
  return {
    success: count('failed') === 0, rootFolderId: 'fld_a', mode: 'import',
    entries, offset, totalEntries, hasMore, nextOffset: hasMore ? offset + entries.length : null,
    summary: {
      total: entries.length, imported: count('imported'), reused: count('reused'),
      skipped: count('skipped'), failed: count('failed'), rejected: count('rejected'),
    },
  };
}

let host: (command: string, args: Record<string, unknown>) => unknown;
let nextId = 0;
function resetHost() {
  nextId = 0;
  host = () => undefined;
  bridge.invoke.mockImplementation(async (command, args) => {
    const intercepted = host(command, args);
    if (intercepted !== undefined) return intercepted;
    if (command === 'vfs_ensure_inbox_folder') return { id: 'fld_inbox' };
    if (command === 'vfs_import_directory') return receipt([item('note_1')]);
    if (command === 'vfs_get_resource_refs') {
      const refs = args.params.sourceIds.map((sourceId: string) => ({
        sourceId, type: 'note', name: 'same', resourceHash: 'hash_' + sourceId,
      }));
      return { refs, totalCount: refs.length, truncated: false };
    }
    if (command === 'vfs_create_or_reuse') {
      if (args.params.type === 'folder') throw new Error('Invalid resource type: folder');
      const id = args.params.sourceId;
      return { resourceId: 'res_' + id, hash: 'hash_' + id };
    }
    if (command === 'get_file_size') return 1;
    if (command === 'read_file_bytes') return new TextEncoder().encode(args.path.includes('left') ? 'a' : 'b').buffer;
    if (command === 'vfs_upload_attachment') return { sourceId: 'file_' + args.params.base64Content, resourceHash: 'hash' };
    if (command === 'staged_upload_begin') return 'upload_' + ++nextId;
    if (command === 'staged_upload_append') return args.byteLength;
    return null;
  });
}

function Composer({ id }: { id: string }) {
  const store = sessionManager.peek(id)!;
  const s = useStore(store);
  return (
    <InputBarUI
      sessionId={id}
      inputValue="Draft"
      canSend
      isStreaming={false}
      canAbort={false}
      attachments={s.attachments}
      pendingContextRefs={s.pendingContextRefs}
      panelStates={s.panelStates}
      onInputChange={s.setInputValue}
      onSend={vi.fn()}
      onAbort={vi.fn()}
      onSetPanelState={s.setPanelState}
      onAddAttachment={s.addAttachment}
      onUpdateAttachment={s.updateAttachment}
      onRemoveAttachment={s.removeAttachment}
      onClearAttachments={s.clearAttachments}
      onRemoveContextRef={s.removeContextRef}
      onClearContextRefs={ids => ids.forEach(s.removeContextRef)}
      onContextRefCreated={({ attachmentId, contextRef }) => {
        const live = store.getState();
        if (live.attachments.some(a => a.id === attachmentId)) live.addContextRef(contextRef);
      }}
    />
  );
}

async function open() {
  const view = render(<Composer id={first} />);
  await waitFor(() => expect(bridge.listeners.size).toBe(1));
  return view;
}

async function drop(paths: string[] = ['/homework']) {
  const entries = paths.map(path => ({ path, kind: /\.(txt|mp4)$/.test(path) ? 'file' as const : 'directory' as const }));
  await act(async () => {
    for (const listener of bridge.listeners) listener({ payload: { type: 'drop', paths, entries } });
  });
}

function webDrop(names: string[], root = 'homework', child?: string) {
  const children = names.map(name => ({
    name, isFile: true, file: (ok: (file: File) => void) => ok(new File([name], name, { type: 'text/markdown' })),
  }));
  const directoryEntry = (name: string, entries: unknown[]) => {
    const pages = [entries, []];
    return { isDirectory: true, name, createReader: () => ({ readEntries: (ok: (page: unknown) => void) => ok(pages.shift()) }) };
  };
  const folder = directoryEntry(root, child ? [directoryEntry(child, children)] : children);
  fireEvent.drop(screen.getByTestId('input-bar-v2-root'), {
    dataTransfer: { types: ['Files'], files: [new File([], root)], items: [{ kind: 'file', webkitGetAsEntry: () => folder }] },
  });
}

describe('composer directory drops', () => {
  beforeAll(async () => {
    await i18n.init({
      lng: 'en-US', interpolation: { escapeValue: false },
      resources: {
        'en-US': { drag_drop: enDrag, chatV2: enChat, analysis: enAnalysis },
        'zh-CN': { drag_drop: zhDrag, chatV2: zhChat, analysis: zhAnalysis },
      },
    });
  });

  beforeEach(async () => {
    bridge.mobile = false;
    bridge.notify.mockClear();
    bridge.invoke.mockReset();
    resetHost();
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(600);
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(120);
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => 'blob:folder-test';
      static revokeObjectURL = vi.fn();
    });
    await i18n.changeLanguage('en-US');
    sessionManager.getOrCreate(first);
    sessionManager.getOrCreate(second);
    return () => { width.mockRestore(); height.mockRestore(); };
  });
  afterEach(async () => {
    cleanup();
    await sessionManager.destroy(first);
    await sessionManager.destroy(second);
    vi.unstubAllGlobals();
  });

  it.each(['remove', 'clear', 'queued', 'retained', 'folder removed'] as const)(
    'protects processing while another session still holds the folder on %s', async action => {
      const sourceId = 'file_shared';
      host = cmd => {
        if (cmd === 'vfs_import_directory') return receipt([item(sourceId, 'imported', 'scan.pdf')]);
        if (cmd === 'vfs_get_resource_refs') return {
          refs: [{ sourceId, type: 'file', name: 'scan.pdf', resourceHash: 'hash' }], totalCount: 1, truncated: false,
        };
      };
      await open();
      await drop();
      await waitFor(() => expect(state().pendingContextRefs).toHaveLength(1));
      if (action === 'queued') act(() => state().enqueueMessage('pdf', [], state().pendingContextRefs));
      if (action === 'retained') act(() => state().retainUnsentDraft('pdf', [], state().pendingContextRefs));
      if (action === 'folder removed') act(() => state().clearContextRefs());
      act(() => state(second).addAttachment({
        id: 'loose', name: 'scan.pdf', type: 'document', mimeType: 'application/pdf',
        size: 20, sourceId, resourceId: 'res_scan', status: 'processing',
      }));
      act(() => action === 'remove' ? state(second).removeAttachment('loose') : state(second).clearAttachments());
      expect(calls('vfs_cancel_pdf_processing')).toEqual(action === 'folder removed' ? [{ fileId: sourceId }] : []);
    },
  );

  it.each(['folder', 'loose'] as const)('retains a %s source while a queued draft is closed or being edited', async kind => {
    const sourceId = 'file_queued_' + kind;
    const file = {
      id: 'loose', name: 'scan.pdf', type: 'document' as const, mimeType: 'application/pdf', size: 20,
      sourceId, resourceId: 'res_1234567890', status: 'processing' as const,
    };
    host = cmd => {
      if (cmd === 'vfs_import_directory') return receipt([item(sourceId, 'imported', file.name)]);
      if (cmd === 'vfs_get_resource_refs') return {
        refs: [{ sourceId, type: 'file', name: file.name, resourceHash: 'hash' }], totalCount: 1, truncated: false,
      };
      if (cmd === 'vfs_create_or_reuse') return { resourceId: file.resourceId, hash: 'a'.repeat(64) };
    };
    const view = await open();
    if (kind === 'folder') {
      await drop();
      await waitFor(() => expect(state().pendingContextRefs).toHaveLength(1));
    } else act(() => state().addAttachment(file));
    const refs = state().pendingContextRefs;
    act(() => state().enqueueMessage('pdf', state().attachments, refs));
    view.unmount();
    await sessionManager.destroy(first);
    const removeFromSecond = () => {
      state(second).addAttachment(file);
      state(second).removeAttachment(file.id);
    };
    removeFromSecond();
    expect(calls('vfs_cancel_pdf_processing')).toEqual([]);
    sessionManager.getOrCreate(first);
    const [draft] = state().unsentDrafts;
    expect(draft.contextRefs).toEqual(refs);
    state().recallToDraft(draft.id);
    removeFromSecond();
    state().enqueueMessage('edited', state().attachments, state().pendingContextRefs);
    removeFromSecond();
    expect(calls('vfs_cancel_pdf_processing')).toEqual([]);
    state().removeQueued(state().queuedMessages[0].id);
    await sessionManager.destroy(first);
    removeFromSecond();
    expect(calls('vfs_cancel_pdf_processing')).toEqual([{ fileId: sourceId }]);
  });

  it('follows short pages, keeps same-named files, and never reads a merged folder or submits an item twice', async () => {
    host = (cmd, args) => {
      if (cmd !== 'vfs_import_directory') return;
      return args.offset
        ? receipt([directory('b'), item('note_2', 'reused', 'b/same.md'), item('note_3'), item('', 'failed', 'b/bad.txt')], 2, 6)
        : receipt([directory('a'), item('note_1', 'imported', 'a/same.md')], 0, 6);
    };
    await open();
    await drop(['/homework', '/homework', '/left/same.txt', '/left/same.txt', '/right/same.txt']);
    await waitFor(() => expect(results()).toHaveLength(1));
    expect(calls('vfs_import_directory').map(a => a.offset)).toEqual([0, 2]);
    expect(calls('vfs_import_directory')).toEqual([0, 2].map(offset => expect.objectContaining({
      offset, limit: 500, droppedDirectoryPath: '/homework', targetFolderId: 'fld_inbox', sessionId: first,
    })));
    expect(calls('vfs_get_resource_refs')[0].params.sourceIds).toEqual(['note_1', 'note_2', 'note_3']);
    const snapshot = calls('vfs_create_or_reuse').find(a => a.params.sourceId === 'fld_a').params;
    expect(snapshot.type).toBe('retrieval');
    expect(JSON.parse(snapshot.data)).toMatchObject({ folderId: 'fld_a', totalCount: 3, truncated: false });
    await waitFor(() => expect(state().pendingContextRefs).toHaveLength(3));
    expect(calls('vfs_upload_attachment')).toHaveLength(2);
    expect(state().attachments.map(a => a.name)).toEqual(['same.txt', 'same.txt']);
    expect(results()[0][0]).toBe('warning');
    expect(results()[0][1]).toMatch(/2 new.*1 reused.*1 skipped.*3 linked/);
    expect(results()[0][1]).toContain('b/bad.txt');
    fireEvent.click(screen.getByRole('button', { name: /Remove.*homework/i }));
    expect(state().pendingContextRefs.map(r => r.typeId)).toEqual(['file', 'file']);
  });

  it.each(['rejected', 'empty', 'lost-receipt', 'no-refs', 'offline', 'create'] as const)(
    'keeps a removable error without a false link on %s', async reason => {
      host = (cmd) => {
        if (cmd === 'vfs_import_directory') {
          if (reason === 'rejected') return receipt([directory('nested'), item('', 'rejected', 'nested/bad.bin')]);
          if (reason === 'empty') return receipt([]);
          if (reason === 'lost-receipt') return { ...receipt([item('note_1')]), rootFolderId: null };
        }
        if (cmd === 'vfs_get_resource_refs' && reason === 'no-refs') return { refs: [], totalCount: 0, truncated: false };
        if (cmd === 'vfs_get_resource_refs' && reason === 'offline') throw new Error('offline');
        if (cmd === 'vfs_create_or_reuse' && reason === 'create') throw new Error('write failed');
      };
      await open();
      await drop();
      await waitFor(() => expect(results()).toHaveLength(1));
      expect(results()[0][0]).toBe('error');
      expect(state().pendingContextRefs).toEqual([]);
      expect(state().attachments).toMatchObject([{ status: 'error', name: 'homework' }]);
      if (reason !== 'create') expect(calls('vfs_create_or_reuse')).toHaveLength(0);
      if (reason === 'offline' || reason === 'create' || reason === 'no-refs') expect(results()[0][1]).toMatch(/not linked/i);
      fireEvent.click(screen.getByRole('button', { name: /Remove.*homework/i }));
      expect(state().attachments).toEqual([]);
    },
  );

  it('keeps the valid siblings of an unreadable browser file, never resubmitting consumed uploads', async () => {
    host = (cmd, args) => {
      if (cmd === 'staged_upload_begin' && args.name === 'bad.md') throw new Error('offline');
      if (cmd === 'vfs_import_directory') return receipt([item('note_a'), item('note_b')]);
    };
    await open();
    webDrop(['a.md', 'bad.md', 'b.md']);
    await waitFor(() => expect(results()).toHaveLength(1));
    expect(calls('vfs_import_directory')).toMatchObject([{
      stagedEntries: [{ relativePath: 'a.md', stagedUploadId: 'upload_1' }, { relativePath: 'b.md', stagedUploadId: 'upload_2' }],
    }]);
    expect(calls('staged_upload_abort')).toHaveLength(0);
    expect(results()[0][0]).toBe('warning');
    expect(results()[0][1]).toMatch(/2 new.*1 skipped.*2 linked.*\nbad\.md/);
  });

  it('reports the injection limit separately from library totals', async () => {
    const total = VFS_MAX_INJECTION_ITEMS + 2;
    host = cmd => cmd === 'vfs_import_directory'
      ? receipt(Array.from({ length: total }, (_, i) => item('note_' + i))) : undefined;
    await open();
    await drop();
    await waitFor(() => expect(results()).toHaveLength(1));
    expect(results()[0][0]).toBe('warning');
    expect(results()[0][1]).toMatch(/52 new.*50 linked/);
    const snapshot = JSON.parse(calls('vfs_create_or_reuse')[0].params.data);
    expect(snapshot).toMatchObject({ totalCount: total, truncated: true });
    expect(snapshot.refs).toHaveLength(VFS_MAX_INJECTION_ITEMS);
    expect(state().pendingContextRefs[0].displayName).toContain('50/52');
  });

  it('reserves cancellable placeholders before target resolution so clearing also stops queued work', async () => {
    const inbox = Promise.withResolvers<{ id: string }>();
    host = cmd => cmd === 'vfs_ensure_inbox_folder' ? inbox.promise : undefined;
    await open();
    await drop(['/first', '/second']);
    await waitFor(() => expect(calls('vfs_ensure_inbox_folder')).toHaveLength(1));
    expect(state().attachments.map(a => a.name)).toEqual(['first', 'second']);
    act(() => state().clearAttachments());
    await act(async () => { inbox.resolve({ id: 'fld_inbox' }); });
    expect(calls('vfs_import_directory')).toHaveLength(0);
    expect(state().pendingContextRefs).toEqual([]);
  });

  it('applies the attachment limit before importing a directory or staging media', async () => {
    for (let i = 0; i < ATTACHMENT_MAX_COUNT; i++) {
      state().addAttachment({ id: String(i), name: i + '.txt', type: 'document', status: 'ready', size: 1, mimeType: 'text/plain' });
    }
    host = cmd => cmd === 'get_file_size' ? 256 * 1024 * 1024 : undefined;
    await open();
    await drop(['/homework', '/lesson.mp4']);
    await waitFor(() => expect(results().length).toBeGreaterThan(0));
    expect(calls('vfs_import_directory')).toEqual([]);
    expect(calls('staged_upload_from_path')).toEqual([]);
    expect(state().attachments).toHaveLength(ATTACHMENT_MAX_COUNT);
  });

  it.each(['switch', 'cancel', 'destroy', 'fail-link', 'remove-before-link'] as const)(
    'keeps late directory work scoped to the original draft on %s', async action => {
      const delayed = Promise.withResolvers<unknown>();
      const linkPhase = action === 'fail-link' || action === 'remove-before-link';
      host = (cmd, args) => {
        if (cmd === 'vfs_import_directory') {
          if (linkPhase || args.offset === 2) return receipt([item('note_last')], linkPhase ? 0 : 2, linkPhase ? 1 : 3);
          return delayed.promise;
        }
        if (linkPhase && cmd === 'vfs_create_or_reuse') return delayed.promise;
      };
      const ui = await open();
      await drop();
      await waitFor(() => expect(calls(linkPhase ? 'vfs_create_or_reuse' : 'vfs_import_directory')).toHaveLength(1));
      expect(screen.getByTestId('btn-send')).toBeDisabled();
      if (action === 'cancel' || action === 'remove-before-link') {
        fireEvent.click(screen.getByRole('button', { name: /Remove.*homework/i }));
      } else {
        ui.rerender(<Composer id={second} />);
        if (action === 'destroy') {
          await sessionManager.destroy(first);
          sessionManager.getOrCreate(first);
        }
      }
      bridge.notify.mockClear();
      await act(async () => {
        if (action === 'fail-link') delayed.reject(new Error('offline'));
        else if (linkPhase) delayed.resolve({ resourceId: 'res_late', hash: 'hash_late' });
        else delayed.resolve(receipt([directory('sub'), item('note_first')], 0, 3));
      });
      expect(state(second).pendingContextRefs).toEqual([]);
      expect(state(second).attachments).toEqual([]);
      expect(bridge.notify).not.toHaveBeenCalled();
      expect(calls('vfs_import_directory').map(a => a.sessionId)).toEqual(action === 'switch' ? [first, first] : [first]);
      if (action === 'switch') {
        expect(state().pendingContextRefs).toMatchObject([{ typeId: 'folder', displayName: 'homework' }]);
        ui.rerender(<Composer id={first} />);
        fireEvent.click(screen.getByRole('button', { name: /Remove.*homework/i }));
      }
      if (action === 'fail-link') {
        expect(state().attachments).toMatchObject([{ status: 'error' }]);
        ui.rerender(<Composer id={first} />);
        expect(screen.getByRole('listitem', { name: 'homework' })).toHaveAccessibleDescription(/not linked/i);
      } else {
        expect(state().attachments).toEqual([]);
      }
      expect(state().pendingContextRefs).toEqual([]);
    },
  );

  it.each(['stuck', 'wrong-root', 'second-page-error', 'inbox'] as const)(
    'stops on %s, reports an incomplete import and permits a clean retry', async scenario => {
      host = (cmd, args) => {
        if (scenario === 'inbox' && cmd === 'vfs_ensure_inbox_folder') throw new Error('offline');
        if (cmd !== 'vfs_import_directory') return;
        if (!args.offset) {
          const page = receipt([item('note_first')], 0, 2);
          return scenario === 'stuck' ? { ...page, nextOffset: 0 } : page;
        }
        if (scenario === 'wrong-root') return { ...receipt([item('note_second')], 1, 2), rootFolderId: 'fld_changed' };
        throw new Error('offline');
      };
      await open();
      await drop();
      await waitFor(() => expect(results()).toHaveLength(1));
      expect(results()[0][0]).toBe('error');
      expect(calls('vfs_import_directory')).toHaveLength(scenario === 'stuck' ? 1 : scenario === 'inbox' ? 0 : 2);
      expect(calls('vfs_create_or_reuse')).toHaveLength(0);
      fireEvent.click(screen.getByRole('button', { name: /Remove.*homework/i }));
      host = cmd => cmd === 'vfs_import_directory' ? receipt([item('note_first', 'reused'), item('note_second')]) : undefined;
      await drop();
      await waitFor(() => expect(results()).toHaveLength(2));
      expect(results()[1][0]).toBe('success');
      expect(results()[1][1]).toMatch(/1 new.*1 reused.*2 linked/);
      expect(state().pendingContextRefs).toHaveLength(1);
    },
  );

  it('aborts every outstanding browser upload when the user removes a staging directory', async () => {
    const pending = Promise.withResolvers<string>();
    host = (cmd, args) => cmd === 'staged_upload_begin' && args.name === 'b.md' ? pending.promise : undefined;
    await open();
    webDrop(['a.md', 'b.md', 'c.md']);
    await waitFor(() => expect(calls('staged_upload_begin')).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: /Remove.*homework/i }));
    await act(async () => { pending.resolve('upload_2'); });
    expect(calls('staged_upload_abort').map(a => a.uploadId).sort()).toEqual(['upload_1', 'upload_2']);
    expect(calls('staged_upload_begin')).toHaveLength(2);
    expect(calls('vfs_import_directory')).toEqual([]);
    expect(results()).toEqual([]);
  });

  it.each([
    [360, 740, 'zh-CN'], [430, 900, 'en-US'], [844, 390, 'zh-CN'], [512, 780, 'en-US'],
  ] as const)('announces directory progress without stealing focus at %s×%s in %s', async (width, height, lang) => {
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', height);
    bridge.mobile = width !== 512;
    await i18n.changeLanguage(lang);
    const name = '复习资料-Long-course-materials-'.repeat(4) + 'v12.pdf';
    const pending = Promise.withResolvers<unknown>();
    host = (cmd, args) => cmd === 'vfs_import_directory'
      ? (args.offset ? pending.promise : receipt([item('note_1')], 0, 2)) : undefined;
    await open();
    const input = screen.getByRole('textbox');
    input.focus();
    await drop(['/' + name]);
    await waitFor(() => expect(calls('vfs_import_directory')).toHaveLength(2));
    expect(input).toHaveFocus();
    const chip = screen.getByRole('listitem', { name });
    expect(chip).toHaveAccessibleDescription(lang === 'zh-CN' ? '正在导入 50%' : 'Importing 50%');
    expect(chip.querySelector('[role="status"]')).toHaveTextContent('50%');
    expect(chip.querySelector('button[aria-haspopup]')).toBeNull();
    const remove = screen.getByRole('button', { name: lang === 'zh-CN' ? '移除 ' + name : 'Remove ' + name });
    expect(remove.className).toContain('focus-visible:opacity-100');
    expect(remove.className).toContain('[@media(pointer:coarse)]:min-h-11');
    expect(screen.getByTestId('composer-context-chips-slot').className).toContain('overflow-y-auto');
    await act(async () => { pending.resolve(receipt([item('note_2')], 1, 2)); });
    expect(input).toHaveFocus();
    expect(results()[0][1]).toContain(lang === 'zh-CN' ? '已关联 2 个' : '2 linked');
    expect(state().pendingContextRefs).toHaveLength(1);
  });

  it('coalesces only concurrent drops of the same path and unlocks on removal', async () => {
    const delayed = Promise.withResolvers<unknown>();
    host = cmd => cmd === 'vfs_import_directory' ? delayed.promise : undefined;
    await open();
    await drop();
    await drop();
    await waitFor(() => expect(calls('vfs_import_directory')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: /Remove.*homework/i }));
    host = () => undefined;
    await drop();
    await waitFor(() => expect(state().pendingContextRefs).toHaveLength(1));
    await act(async () => { delayed.resolve(receipt([item('note_late')])); });
    expect(calls('vfs_import_directory')).toHaveLength(2);
    expect(calls('vfs_create_or_reuse')).toHaveLength(1);
    expect(results()).toHaveLength(1);
  });

  it('keeps the in-flight import with its draft when switching away and back', async () => {
    const delayed = Promise.withResolvers<unknown>();
    host = command => command === 'vfs_import_directory' ? delayed.promise : undefined;
    const ui = await open();
    await drop();
    await waitFor(() => expect(calls('vfs_import_directory')).toHaveLength(1));
    ui.rerender(<Composer id={second} />);
    await drop();
    await waitFor(() => expect(calls('vfs_import_directory')).toHaveLength(2));
    ui.rerender(<Composer id={first} />);
    await drop();
    await act(async () => { delayed.resolve(receipt([item('note_shared')])); });
    await waitFor(() => expect(state().pendingContextRefs).toHaveLength(1));
    expect(state(second).pendingContextRefs).toHaveLength(1);
    expect(calls('vfs_import_directory')).toHaveLength(2);
  });

  it('resolves repeated uploads to one chip, retaining a same-named file with different content', async () => {
    await open();
    await drop(['/left/a.txt']);
    await waitFor(() => expect(state().attachments[0]?.status).toBe('ready'));
    const original = state().attachments[0];
    await drop(['/left/a.txt', '/right/a.txt']);
    await waitFor(() => expect(calls('vfs_upload_attachment')).toHaveLength(3));
    await waitFor(() => expect(state().attachments.map(file => file.status)).toEqual(['ready', 'ready']));
    expect(state().attachments[0]).toEqual(original);
    expect(state().pendingContextRefs).toHaveLength(2);
    expect(state().attachments[1]?.resourceId).not.toBe(original?.resourceId);
    act(() => state().removeAttachment(original!.id));
    expect(state().pendingContextRefs.map(ref => ref.resourceId)).toEqual([state().attachments[0]?.resourceId]);
  });

  it('keeps previously attached members out of a re-drop and allows adding them after removal', async () => {
    let version = 1;
    host = cmd => {
      if (cmd === 'vfs_import_directory') return receipt(version === 1
        ? [item('note_first')] : [item('note_first', 'reused'), item('note_second')]);
      if (cmd === 'vfs_create_or_reuse') return { resourceId: 'res_' + version, hash: 'hash_' + version };
    };
    const ui = await open();
    await drop();
    await waitFor(() => expect(state().pendingContextRefs).toHaveLength(1));
    ui.rerender(<Composer id={second} />);
    ui.rerender(<Composer id={first} />);
    version++;
    await drop();
    await waitFor(() => expect(state().pendingContextRefs).toHaveLength(2));
    expect(calls('vfs_create_or_reuse').map(a => JSON.parse(a.params.data).refs.map((r: { sourceId: string }) => r.sourceId)))
      .toEqual([['note_first'], ['note_second']]);
    expect(results()[1][1]).toContain('1 already in this draft');
    fireEvent.click(screen.getByRole('button', { name: /Remove.*#1.*homework/i }));
    expect(state().pendingContextRefs.map(r => r.resourceId)).toEqual(['res_2']);
    version++;
    await drop();
    await waitFor(() => expect(calls('vfs_create_or_reuse')).toHaveLength(3));
    expect(JSON.parse(calls('vfs_create_or_reuse')[2].params.data).refs).toMatchObject([{ sourceId: 'note_first' }]);
  });

  it.each(['folder-first', 'loose-first', 'during-link'] as const)(
    'links a shared file only once with either completion order (%s)', async order => {
      const delayed = Promise.withResolvers<unknown>();
      let firstSave = true;
      host = (cmd, args) => {
        if (cmd === 'vfs_import_directory') {
          return order === 'loose-first' ? delayed.promise : receipt([item('file_same'), item('note_extra')]);
        }
        if (cmd === 'vfs_upload_attachment') {
          return order === 'folder-first' ? delayed.promise : { sourceId: 'file_same', resourceHash: 'hash' };
        }
        if (cmd === 'vfs_create_or_reuse' && order === 'during-link' && firstSave
            && (args.params as { type: string }).type === 'retrieval') {
          firstSave = false;
          return delayed.promise;
        }
      };
      await open();
      await drop(['/homework', '/homework/same.txt', '/homework/same.txt']);
      if (order === 'folder-first') {
        await waitFor(() => expect(state().pendingContextRefs[0]?.typeId).toBe('folder'));
        await act(async () => { delayed.resolve({ sourceId: 'file_same', resourceHash: 'hash' }); });
      } else {
        await waitFor(() => expect(state().pendingContextRefs[0]?.typeId).toBe('file'));
        await act(async () => {
          delayed.resolve(order === 'loose-first' ? receipt([item('file_same'), item('note_extra')])
            : { resourceId: 'res_superseded', hash: 'hash_superseded' });
        });
      }
      await waitFor(() => {
        expect(calls('vfs_upload_attachment')).toHaveLength(1);
        expect(state().attachments.some(a => a.status === 'uploading')).toBe(false);
      });
      expect(state().pendingContextRefs.map(r => r.typeId)).toEqual(order === 'folder-first' ? ['folder'] : ['file', 'folder']);
      const snapshots = calls('vfs_create_or_reuse').filter(a => a.params.type === 'retrieval');
      expect(JSON.parse(snapshots.at(-1).params.data).refs).toHaveLength(order === 'folder-first' ? 2 : 1);
      expect(state().pendingContextRefs.map(r => r.resourceId)).not.toContain('res_superseded');
    },
  );

  it('does not free a slot when a pending import becomes a folder reference', async () => {
    for (let i = 0; i < ATTACHMENT_MAX_COUNT - 1; i++) {
      state().addAttachment({ id: String(i), name: i + '.txt', type: 'document', status: 'ready', size: 1, mimeType: 'text/plain' });
    }
    await open();
    await drop();
    await waitFor(() => expect(state().pendingContextRefs).toHaveLength(1));
    await drop(['/another']);
    await waitFor(() => expect(results()).toHaveLength(2));
    expect(calls('vfs_import_directory')).toHaveLength(1);
    expect(results()[1][0]).toBe('warning');
    fireEvent.click(screen.getByRole('button', { name: /Remove.*homework/i }));
    await drop(['/another']);
    await waitFor(() => expect(calls('vfs_import_directory')).toHaveLength(2));
  });

  it('does not report an old draft attachment limit in the next chat after a delayed size check', async () => {
    for (let i = 0; i < ATTACHMENT_MAX_COUNT; i++) {
      state().addAttachment({ id: String(i), name: i + '.txt', type: 'document', status: 'ready', size: 1, mimeType: 'text/plain' });
    }
    const pending = Promise.withResolvers<number>();
    host = cmd => cmd === 'get_file_size' ? pending.promise : undefined;
    const ui = await open();
    await drop(['/homework', '/a.txt']);
    await waitFor(() => expect(calls('get_file_size')).toHaveLength(1));
    ui.rerender(<Composer id={second} />);
    bridge.notify.mockClear();
    await act(async () => { pending.resolve(1); });
    expect(state(second).attachments).toEqual([]);
    expect(bridge.notify).not.toHaveBeenCalled();
  });

  it('bounds web receipts before staging and preserves the full user-facing title', async () => {
    const name = '教材'.repeat(22) + '-v12';
    const child = '章节'.repeat(22) + '-v35';
    host = (cmd, args) => {
      if (cmd !== 'vfs_import_directory') return;
      const entries = args.stagedEntries as { stagedUploadId: string }[];
      return receipt([directory(child), ...entries.map(e => item('note_' + e.stagedUploadId))]);
    };
    await open();
    webDrop(Array.from({ length: 251 }, (_, index) => 'p' + index + '.md'), name, child);
    await waitFor(() => expect(results()).toHaveLength(1), { timeout: 5000 });
    const batches = calls('vfs_import_directory');
    expect(batches.map(a => a.stagedEntries.length)).toEqual([250, 1]);
    expect(new Set(batches.map(a => a.folderTitle)).size).toBe(1);
    expect(new TextEncoder().encode(batches[0].folderTitle).length).toBeLessThanOrEqual(100);
    expect(batches[0].folderTitle).toMatch(/^教材.*-v12$/);
    expect(batches[1].stagedEntries[0].relativePath).toMatch(/^章节.*-v35\/p250\.md$/);
    expect(new Set(batches.flatMap(a => a.stagedEntries.map((e: { stagedUploadId: string }) => e.stagedUploadId))).size).toBe(251);
    expect(calls('staged_upload_abort')).toHaveLength(0);
    expect(state().pendingContextRefs[0]?.displayName).toBe(name + ' (50/251)');
    expect(results()[0][1]).toMatch(/251 new.*50 linked.*Up to 50/);
  });

  it('rejects a changed native listing instead of silently combining two different scans', async () => {
    host = (cmd, args) => cmd === 'vfs_import_directory'
      ? args.offset ? receipt([item('note_2')], 1, 2) : receipt([item('note_1')], 0, 3)
      : undefined;
    await open();
    await drop();
    await waitFor(() => expect(results()).toHaveLength(1));
    expect(results()[0][0]).toBe('error');
    expect(results()[0][1]).toContain('Incomplete folder results');
    expect(calls('vfs_create_or_reuse')).toEqual([]);
  });
});
