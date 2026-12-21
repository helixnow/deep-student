import React, { useCallback, useState } from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from 'zustand';
import { InputBarUI } from '../InputBarUI';
import { sessionManager } from '../../../core/session/sessionManager';
import { createDefaultPanelStates, type AttachmentMeta } from '../../../core/types/common';
import { FOLDER_TYPE_ID } from '../../../context/definitions/folder';
import { recordDroppedEntryKinds } from '@/hooks/useTauriDragAndDrop';
import { officialToolResultEntries } from '../../../plugins/blocks/toolResults';
import {
  getSprintLauncherSnapshot,
  resetSprintLauncherStoreForTest,
  type DailySprintPlan,
} from '@/components/exam-sprint';

let nativeDragDropHandler: ((event: { payload: { type: string; paths?: string[] } }) => void) | null = null;

const { invokeMock, convertFileSrcMock, createOrReuseMock, showGlobalNotificationMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  convertFileSrcMock: vi.fn((path: string) => `/api/protocol/asset?path=${encodeURIComponent(path)}`),
  createOrReuseMock: vi.fn(),
  showGlobalNotificationMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
  convertFileSrc: convertFileSrcMock,
}));

vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: vi.fn(async (handler) => {
      nativeDragDropHandler = handler;
      return () => {
        nativeDragDropHandler = null;
      };
    }),
  }),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: showGlobalNotificationMock,
}));

vi.mock('@/hooks/usePdfProcessingProgress', () => ({
  usePdfProcessingProgress: vi.fn(),
}));

vi.mock('@/components/layout/MobileLayoutContext', () => ({
  useMobileLayoutSafe: () => ({ isMobile: false, isFullscreenContent: false }),
}));

vi.mock('@/features/chat/hooks/useAvailableModels', () => ({
  isCurrentChatModelMultimodal: vi.fn(async () => false),
}));

vi.mock('../../../resources', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../resources')>();
  return {
    ...actual,
    resourceStoreApi: {
      ...actual.resourceStoreApi,
      createOrReuse: createOrReuseMock,
    },
  };
});

function DropHarness({
  onContextRefCreated = vi.fn(),
}: {
  onContextRefCreated?: (payload: unknown) => void;
}) {
  const [attachments, setAttachments] = useState<AttachmentMeta[]>([]);
  const onAddAttachment = useCallback((att: AttachmentMeta) => {
    setAttachments((prev) => [...prev, att]);
  }, []);
  const onUpdateAttachment = useCallback((id: string, updates: Partial<AttachmentMeta>) => {
    setAttachments((prev) => prev.map((att) => (att.id === id ? { ...att, ...updates } : att)));
  }, []);

  return (
    <>
      <output data-testid="attachments-json">{JSON.stringify(attachments)}</output>
      <InputBarUI
        sessionId="sess-web-drop"
        inputValue=""
        canSend={false}
        canAbort={false}
        isStreaming={false}
        attachments={attachments}
        panelStates={createDefaultPanelStates()}
        onInputChange={vi.fn()}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        onAddAttachment={onAddAttachment}
        onUpdateAttachment={onUpdateAttachment}
        onRemoveAttachment={vi.fn()}
        onClearAttachments={vi.fn()}
        onSetPanelState={vi.fn()}
        onContextRefCreated={onContextRefCreated as never}
        placeholder="输入消息"
      />
    </>
  );
}

function SessionComposer({ sessionId }: { sessionId: string }) {
  const store = sessionManager.peek(sessionId)!;
  const state = useStore(store);
  return (
    <InputBarUI
      sessionId={sessionId}
      inputValue="Read this"
      canSend
      canAbort={false}
      isStreaming={false}
      attachments={state.attachments}
      pendingContextRefs={state.pendingContextRefs}
      panelStates={state.panelStates}
      onInputChange={state.setInputValue}
      onSend={vi.fn()}
      onAbort={vi.fn()}
      onAddAttachment={state.addAttachment}
      onUpdateAttachment={state.updateAttachment}
      onRemoveAttachment={state.removeAttachment}
      onClearAttachments={state.clearAttachments}
      onSetPanelState={state.setPanelState}
      onContextRefCreated={({ contextRef }) => state.addContextRef(contextRef)}
    />
  );
}

describe('B11 WebUI dropped staged path reuse', () => {
  const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');

  beforeEach(() => {
    vi.clearAllMocks();
    nativeDragDropHandler = null;
    (globalThis as { __DS_WEBUI__?: boolean }).__DS_WEBUI__ = true;
    URL.createObjectURL = vi.fn(() => 'blob:preview');
    URL.revokeObjectURL = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 640 });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 120 });
    createOrReuseMock.mockResolvedValue({ resourceId: 'res_1', hash: 'hash_1', isNew: true });
  });

  afterEach(() => {
    delete (globalThis as { __DS_WEBUI__?: boolean }).__DS_WEBUI__;
    if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
    else delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
    if (originalOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
    else delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
  });

  it.each(['success', 'failure', 'remove', 'destroy'] as const)(
    'settles an upload after the composer remounts: %s',
    async (outcome) => {
      const sessionId = 'sess-upload-remount';
      const store = sessionManager.getOrCreate(sessionId);
      const response = Promise.withResolvers<unknown>();
      invokeMock.mockImplementation(async (command: string) =>
        command === 'vfs_upload_attachment' ? response.promise : null,
      );

      try {
        const first = render(<SessionComposer sessionId={sessionId} />);
        const picker = first.container.querySelector('input[type="file"][multiple]')!;
        fireEvent.change(picker, {
          target: { files: [new File(['hello'], 'lecture.txt', { type: 'text/plain' })] },
        });

        await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('vfs_upload_attachment', expect.anything()));
        expect(store.getState().attachments[0]?.status).toBe('uploading');
        first.unmount();
        const second = render(<SessionComposer sessionId={sessionId} />);
        expect(store.getState().attachments[0]?.status).toBe('uploading');
        if (outcome === 'remove') {
          act(() => store.getState().removeAttachment(store.getState().attachments[0].id));
        }
        if (outcome === 'destroy') {
          second.unmount();
          await sessionManager.destroy(sessionId);
        }

        await act(async () => {
          if (outcome === 'failure') response.reject(new Error('Could not upload'));
          else response.resolve({
            sourceId: 'file_lecture',
            resourceHash: 'file-hash',
            isNew: true,
            attachment: {
              id: 'file_lecture', type: 'file', name: 'lecture.txt', mimeType: 'text/plain', size: 5,
              contentHash: 'file-hash', createdAt: '2026-11-11T00:00:00Z', updatedAt: '2026-11-11T00:00:00Z',
            },
          });
        });

        if (outcome === 'remove' || outcome === 'destroy') {
          expect(store.getState().pendingContextRefs).toEqual([]);
          expect(createOrReuseMock).not.toHaveBeenCalled();
          expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:preview');
          if (outcome === 'remove') expect(store.getState().attachments).toEqual([]);
        } else {
          await waitFor(() => expect(store.getState().attachments[0]?.status).toBe(outcome === 'success' ? 'ready' : 'error'));
          expect(store.getState().pendingContextRefs).toHaveLength(outcome === 'success' ? 1 : 0);
          expect(URL.revokeObjectURL).not.toHaveBeenCalled();
          act(() => store.getState().removeAttachment(store.getState().attachments[0].id));
          expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:preview');
          second.unmount();
        }
      } finally {
        await sessionManager.destroy(sessionId);
      }
    },
  );

  it('keeps a file pasted before idle initialization in its original session', async () => {
    const first = sessionManager.getOrCreate('paste-before-idle');
    const second = sessionManager.getOrCreate('paste-other');
    invokeMock.mockImplementation(async (command: string) =>
      command === 'vfs_upload_attachment' ? { sourceId: 'file_original', resourceHash: 'hash' } : null);
    const ui = render(<SessionComposer sessionId="paste-before-idle" />);
    try {
      fireEvent.paste(ui.container.querySelector('textarea')!, {
        clipboardData: { files: [new File(['A'], 'same.txt', { type: 'text/plain' })], getData: () => '' },
      });
      ui.rerender(<SessionComposer sessionId="paste-other" />);
      await waitFor(() => expect(createOrReuseMock).toHaveBeenCalledTimes(1));
      expect(second.getState().attachments).toEqual([]);
      expect(second.getState().pendingContextRefs).toEqual([]);
      expect(first.getState().attachments).toMatchObject([{ name: 'same.txt', status: 'ready' }]);
      expect(first.getState().pendingContextRefs).toMatchObject([{ resourceId: 'res_1' }]);
    } finally {
      ui.unmount();
      await sessionManager.destroy('paste-before-idle');
      await sessionManager.destroy('paste-other');
    }
  });

  it.each(['switch', 'remove'] as const)('tracks large media while staging across %s', async (action) => {
    delete (globalThis as { __DS_WEBUI__?: boolean }).__DS_WEBUI__;
    const sessionId = 'media-' + action;
    const store = sessionManager.getOrCreate(sessionId);
    const other = sessionManager.getOrCreate('media-other');
    const path = '/tmp/isolated-' + action + '.mp4';
    const staged = Promise.withResolvers<{ uploadId: string; size: number }>();
    const size = 256 * 1024 * 1024;
    recordDroppedEntryKinds([{ path, kind: 'file' }]);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'vfs_ensure_inbox_folder') return { id: 'fld_inbox', title: 'Inbox' };
      if (cmd === 'get_file_size') return size;
      if (cmd === 'staged_upload_from_path') return staged.promise;
      if (cmd === 'vfs_upload_file') return { sourceId: 'file_media', resourceHash: 'hash' };
      return null;
    });
    const ui = render(<SessionComposer sessionId={sessionId} />);
    try {
      await waitFor(() => expect(nativeDragDropHandler).not.toBeNull());
      await act(async () => { nativeDragDropHandler?.({ payload: { type: 'drop', paths: [path] } }); });
      await waitFor(() => expect(store.getState().attachments[0]?.status).toBe('uploading'));
      if (action === 'switch') ui.rerender(<SessionComposer sessionId="media-other" />);
      else act(() => store.getState().removeAttachment(store.getState().attachments[0].id));
      await act(async () => { staged.resolve({ uploadId: 'up_media', size }); });
      expect(other.getState().attachments).toEqual([]);
      expect(other.getState().pendingContextRefs).toEqual([]);
      if (action === 'remove') {
        expect(invokeMock).toHaveBeenCalledWith('staged_upload_abort', { uploadId: 'up_media' });
        expect(invokeMock).not.toHaveBeenCalledWith('vfs_upload_file', expect.anything());
        expect(store.getState().pendingContextRefs).toEqual([]);
      } else {
        expect(store.getState().attachments).toMatchObject([{ status: 'ready', sourceId: 'file_media' }]);
        expect(store.getState().pendingContextRefs).toMatchObject([{ resourceId: 'res_1' }]);
      }
    } finally {
      ui.unmount();
      await sessionManager.destroy(sessionId);
      await sessionManager.destroy('media-other');
    }
  });

  it('reuses staged server paths on WebUI drops without read_file_bytes download or byte re-upload', async () => {
    const stagedPath = '/tmp/opencode/web-staged/slot-1/notes.txt';
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_file_size') return 1024;
      if (cmd === 'read_file_bytes') return new Uint8Array(1024).buffer;
      if (cmd === 'staged_upload_from_path') return { uploadId: 'up_from_path_1', size: 1024 };
      if (cmd === 'vfs_upload_attachment') {
        return {
          sourceId: 'src_1',
          resourceHash: 'rhash_1',
          isNew: true,
          attachment: {
            id: 'src_1',
            type: 'file',
            name: 'notes.txt',
            mimeType: 'text/plain',
            size: 1024,
            contentHash: 'rhash_1',
            createdAt: '2026-11-11T00:00:00Z',
            updatedAt: '2026-11-11T00:00:00Z',
          },
           _echo: args,
        };
      }
      return null;
    });

    const onContextRefCreated = vi.fn();
    const { getByTestId } = render(<DropHarness onContextRefCreated={onContextRefCreated} />);

    await waitFor(() => {
      expect(nativeDragDropHandler).not.toBeNull();
    });

    await act(async () => {
      nativeDragDropHandler?.({ payload: { type: 'drop', paths: [stagedPath] } });
    });

    await waitFor(() => {
      expect(onContextRefCreated).toHaveBeenCalledTimes(1);
    });

    const calledCmds = invokeMock.mock.calls.map(([cmd]) => cmd);
    expect(calledCmds).not.toContain('read_file_bytes');
    expect(calledCmds).not.toContain('staged_upload_begin');
    expect(calledCmds).not.toContain('staged_upload_append');
    expect(invokeMock).toHaveBeenCalledWith('staged_upload_from_path', { path: stagedPath });
    expect(invokeMock).toHaveBeenCalledWith('vfs_upload_attachment', {
      params: expect.objectContaining({
        name: 'notes.txt',
        mimeType: 'text/plain',
        base64Content: '',
        stagedUploadId: 'up_from_path_1',
        attachmentType: 'file',
      }),
    });

    const parsed = JSON.parse(getByTestId('attachments-json').textContent || '[]') as AttachmentMeta[];
    expect(parsed[0]).toMatchObject({
      name: 'notes.txt',
      size: 1024,
      status: 'ready',
      resourceId: 'res_1',
      sourceId: 'src_1',
    });
  });

  it('keeps Desktop drops on the existing read_file_bytes path when __DS_WEBUI__ is not set', async () => {
    delete (globalThis as { __DS_WEBUI__?: boolean }).__DS_WEBUI__;
    const localPath = '/tmp/opencode/desktop-notes.txt';
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_file_size') return 5;
      if (cmd === 'read_file_bytes') return new TextEncoder().encode('hello').buffer;
      if (cmd === 'vfs_upload_attachment') {
        return {
          sourceId: 'src_desk',
          resourceHash: 'rhash_desk',
          isNew: true,
          attachment: {
            id: 'src_desk',
            type: 'file',
            name: 'desktop-notes.txt',
            mimeType: 'text/plain',
            size: 5,
            contentHash: 'rhash_desk',
            createdAt: '2026-11-11T00:00:00Z',
            updatedAt: '2026-11-11T00:00:00Z',
          },
        };
      }
      return null;
    });

    const onContextRefCreated = vi.fn();
    render(<DropHarness onContextRefCreated={onContextRefCreated} />);
    await waitFor(() => expect(nativeDragDropHandler).not.toBeNull());

    await act(async () => {
      nativeDragDropHandler?.({ payload: { type: 'drop', paths: [localPath] } });
    });

    await waitFor(() => expect(onContextRefCreated).toHaveBeenCalledTimes(1));
    const calledCmds = invokeMock.mock.calls.map(([cmd]) => cmd);
    expect(calledCmds).toContain('read_file_bytes');
    expect(calledCmds).not.toContain('staged_upload_from_path');
  });

  it('uses asset preview URL for WebUI images, keeps HEIC on conversion path, and rejects oversize files early', async () => {
    const pngPath = '/tmp/opencode/web-staged/slot-2/diagram.png';
    const oversizePdf = '/tmp/opencode/web-staged/slot-2/huge.pdf';
    const heicPath = '/tmp/opencode/web-staged/slot-2/photo.heic';

    invokeMock.mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd === 'get_file_size') {
        if (args?.path === oversizePdf) return 250 * 1024 * 1024;
        return 2048;
      }
      if (cmd === 'staged_upload_from_path') return { uploadId: 'up_png_1', size: 2048 };
      if (cmd === 'read_file_bytes') return new Uint8Array([1, 2, 3, 4]).buffer;
      if (cmd === 'vfs_upload_attachment') {
        return {
          sourceId: 'src_img',
          resourceHash: 'rhash_img',
          isNew: true,
          processingStatus: 'completed',
          processingPercent: 100,
          readyModes: ['image'],
          attachment: {
            id: 'src_img',
            type: 'image',
            name: 'diagram.png',
            mimeType: 'image/png',
            size: 2048,
            contentHash: 'rhash_img',
            createdAt: '2026-11-11T00:00:00Z',
            updatedAt: '2026-11-11T00:00:00Z',
          },
        };
      }
      return null;
    });

    const onContextRefCreated = vi.fn();
    const { getByTestId } = render(<DropHarness onContextRefCreated={onContextRefCreated} />);
    await waitFor(() => expect(nativeDragDropHandler).not.toBeNull());

    await act(async () => {
      nativeDragDropHandler?.({
        payload: { type: 'drop', paths: [pngPath, oversizePdf, heicPath] },
      });
    });

    await waitFor(() => expect(onContextRefCreated).toHaveBeenCalledTimes(1));

    // PNG reused staged path + asset preview URL; HEIC fell back to read_file_bytes; oversize PDF was rejected early.
    expect(invokeMock).toHaveBeenCalledWith('staged_upload_from_path', { path: pngPath });
    expect(invokeMock).not.toHaveBeenCalledWith('staged_upload_from_path', { path: oversizePdf });
    expect(invokeMock).not.toHaveBeenCalledWith('staged_upload_from_path', { path: heicPath });
    expect(invokeMock).toHaveBeenCalledWith('read_file_bytes', { path: heicPath });
    expect(invokeMock).not.toHaveBeenCalledWith('read_file_bytes', { path: pngPath });
    expect(invokeMock).not.toHaveBeenCalledWith('read_file_bytes', { path: oversizePdf });

    const parsed = JSON.parse(getByTestId('attachments-json').textContent || '[]') as AttachmentMeta[];
    expect(parsed[0]).toMatchObject({
      name: 'diagram.png',
      previewUrl: `/api/protocol/asset?path=${encodeURIComponent(pngPath)}`,
      status: 'ready',
    });
  });

  it('routes dropped directories and >200 MiB supported media to library import before count slice, extension check, or read_file_bytes, and avoids native+DOM double import', async () => {
    delete (globalThis as { __DS_WEBUI__?: boolean }).__DS_WEBUI__;
    const sessionId = 'sess-dir-drop';
    const store = sessionManager.getOrCreate(sessionId);
    const droppedDirPath = '/tmp/opencode/Calculus-Course-Pack';
    const hugeVideoPath = '/tmp/opencode/Week01-Lecture-256MB.mp4';

    recordDroppedEntryKinds([
      { path: droppedDirPath, kind: 'directory' },
      { path: hugeVideoPath, kind: 'file' },
    ]);

    createOrReuseMock.mockImplementation(async (req: { type?: string; sourceId?: string }) => ({
      resourceId: req?.sourceId === 'fld_course_pack' ? 'res_folder_course' : `res_${req?.sourceId ?? 'file'}`,
      hash: req?.sourceId === 'fld_course_pack' ? 'hash_folder_course' : 'hash_huge_video',
      isNew: true,
    }));

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'vfs_ensure_inbox_folder') return { id: 'fld_inbox', title: 'Inbox' };
      if (cmd === 'get_file_size') {
        if (args?.path === hugeVideoPath) return 256 * 1024 * 1024;
        return 128;
      }
      if (cmd === 'vfs_import_directory') {
        return {
          mode: 'import',
          rootFolderId: 'fld_course_pack',
          rootFolderTitle: 'Calculus-Course-Pack',
          rootFolderPath: '/Inbox/Calculus-Course-Pack',
          totalEntries: 70,
          hasMore: false,
          nextOffset: null,
          summary: {
            total: 70,
            fileCount: 70,
            directoryCount: 0,
            imported: 68,
            reused: 0,
            skipped: 1,
            rejected: 1,
            failed: 0,
          },
          entries: Array.from({ length: 70 }, (_, index) => ({
            kind: 'file', relativePath: `part-${index}.md`,
            disposition: index < 68 ? 'imported' : index === 68 ? 'skipped' : 'rejected',
            entityId: index < 68 ? `note_${index}` : null,
          })),
        };
      }
      if (cmd === 'vfs_get_resource_refs') {
        const { sourceIds } = args?.params as { sourceIds: string[] };
        const refs = sourceIds.map(sourceId => ({ sourceId, resourceHash: 'hash_' + sourceId, type: 'note', name: sourceId }));
        return { refs, totalCount: refs.length, truncated: false };
      }
      if (cmd === 'staged_upload_from_path') {
        return { uploadId: 'up_huge_video_1', size: 256 * 1024 * 1024 };
      }
      if (cmd === 'vfs_upload_file') {
        return {
          sourceId: 'file_huge_video',
          resourceHash: 'hash_huge_video',
          isNew: true,
          file: {
            id: 'file_huge_video',
            resourceId: 'res_huge_video',
            fileName: 'Week01-Lecture-256MB.mp4',
            size: 256 * 1024 * 1024,
            mimeType: 'video/mp4',
          },
        };
      }
      return null;
    });

    try {
      const ui = render(<SessionComposer sessionId={sessionId} />);
      await waitFor(() => expect(nativeDragDropHandler).not.toBeNull());

      // Native drop followed immediately by synthetic DOM drop must NOT double-import!
      await act(async () => {
        nativeDragDropHandler?.({
          payload: {
            type: 'drop',
            paths: [droppedDirPath, hugeVideoPath],
            entries: [
              { path: droppedDirPath, kind: 'directory' },
              { path: hugeVideoPath, kind: 'file' },
            ],
          } as never,
        });
        const dropZone = ui.container.querySelector('[data-composer-drop-zone]') ?? ui.container.firstElementChild!;
        fireEvent.drop(dropZone, {
          dataTransfer: {
            files: [new File(['x'], 'Week01-Lecture-256MB.mp4', { type: 'video/mp4' })],
            items: [],
          },
        });
      });

      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith(
          'vfs_import_directory',
          expect.objectContaining({
            mode: 'import',
            droppedDirectoryPath: droppedDirPath,
          }),
        );
        expect(invokeMock).toHaveBeenCalledWith(
          'vfs_upload_file',
          expect.objectContaining({
            params: expect.objectContaining({
              name: 'Week01-Lecture-256MB.mp4',
              stagedUploadId: 'up_huge_video_1',
            }),
          }),
        );
      });

      // Must NEVER call read_file_bytes for directories or >200 MiB media, and must invoke vfs_import_directory ONCE!
      expect(invokeMock).not.toHaveBeenCalledWith('read_file_bytes', expect.anything());
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'vfs_import_directory')).toHaveLength(1);
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'vfs_upload_file')).toHaveLength(1);

      // Folder ContextRef (FOLDER_TYPE_ID) + streamed video ContextRef attached cleanly to session!
      await waitFor(() => {
        expect(store.getState().pendingContextRefs.some((ref) => ref.typeId === FOLDER_TYPE_ID)).toBe(true);
      });
      ui.unmount();
    } finally {
      await sessionManager.destroy(sessionId);
    }
  });

  it('launches openDailySprint({ preloadedPlan }) with the exact planSessionId from daily_sprint_build toolResults action', async () => {
    resetSprintLauncherStoreForTest();
    const contribution = officialToolResultEntries.find((entry) => entry.key === 'daily_sprint_build');
    expect(contribution).toBeDefined();
    const ActionComponent = contribution!.value.component;

    const fakePlan: DailySprintPlan = {
      planSessionId: 'sprint_exact_42',
      createdAtMs: 1_790_000_000_000,
      deferredBacklogCount: 3,
      generatedVariantsCount: 0,
      config: {
        spaceId: 'group_calc_1',
        rootFolderId: 'fld_calc_1',
        examDate: '2026-12-20',
        sprintBudgetMinutes: 25,
        baseTargetRetention: 0.9,
        defaultDeckId: 'Calculus',
        dayRolloverHour: 4,
      },
      readinessBefore: {
        spaceId: 'group_calc_1',
        examDate: '2026-12-20',
        daysUntilExam: 18,
        phase: 'sprint',
        effectiveTargetRetention: 0.92,
        dailyNewCardQuota: 10,
        newIntakeFrozen: false,
        predictedExamRetrievability: 0.89,
        currentRetrievability: 0.86,
        totalActiveItems: 5,
        selectedSprintCount: 2,
        estimatedSprintMinutes: 12,
        estimatedSprintSeconds: 720,
        deferredBacklogCount: 3,
        breakdown: { fsrsDueCount: 1, fsrsNewCount: 0, mistakeDueCount: 1, mindmapWeakCount: 0 },
        computedAtMs: 1_790_000_000_000,
      },
      items: [
        {
          kind: 'fsrs_card',
          sprintItemId: 'fsrs:st_1',
          cardStateId: 'st_1',
          ankiCardId: 'card_1',
          deckName: 'Calculus',
          cardFormat: 'qa',
          front: 'Derivative of ln(x)?',
          back: '1/x',
          fields: {},
          templateId: 'basic',
          state: 2,
          lapses: 0,
          reps: 3,
          stability: 4.5,
          difficulty: 5.0,
          sourceAnchor: null,
          triage: {
            utilityScore: 0.9,
            currentRetrievability: 0.82,
            examRetrievabilityBefore: 0.75,
            importance: 1,
            estimatedSeconds: 45,
            conceptTags: ['derivatives'],
          },
        },
      ],
    };

    const rendered = render(
      <ActionComponent
        block={{
          id: 'blk_sprint_1',
          messageId: 'msg_sprint_1',
          type: 'mcp_tool',
          status: 'success',
          content: '',
        } as never}
        toolName="builtin-daily_sprint_build"
        toolInput={{ space_id: 'group_calc_1' }}
        toolOutput={{
          success: true,
          planSessionId: 'sprint_exact_42',
          selectedCount: 1,
          deferredCount: 3,
          totalEstimatedMinutes: 12,
          empty: false,
          config: fakePlan.config,
          preloadedPlan: fakePlan,
        }}
        isStreaming={false}
      />,
    );

    const launchBtn = rendered.getByRole('button');
    fireEvent.click(launchBtn);

    const snapshot = getSprintLauncherSnapshot();
    expect(snapshot.isOpen).toBe(true);
    expect(snapshot.launchOptions?.spaceId).toBe('group_calc_1');
    expect(snapshot.launchOptions?.rootFolderId).toBe('fld_calc_1');
    expect(snapshot.launchOptions?.defaultDeckIdOverride).toBe('Calculus');
    expect(snapshot.launchOptions?.preloadedPlan?.planSessionId).toBe('sprint_exact_42');
    expect(snapshot.launchOptions?.preloadedPlan?.items).toHaveLength(1);
    rendered.unmount();
    resetSprintLauncherStoreForTest();
  });
});
