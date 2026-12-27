import React, { useRef, useState } from 'react';
import { incomingShareNoteId } from '../../../contracts/incoming-share';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import i18n from '@/i18n';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { DsButton } from '@/components/ui/DsButton';
import {
  DsDialog,
  DsDialogBody,
  DsDialogHeader,
  DsDialogTitle,
} from '@/components/ui/DsDialog';
import { dstu } from '@/dstu';
import { attachmentDstuAdapter } from '@/dstu/adapters/attachmentDstuAdapter';
import { notesDstuAdapter } from '@/dstu/adapters/notesDstuAdapter';
import type { DstuNode } from '@/dstu/types';
import { openOrCreateDailyNote } from '@/shared/notes';
import { VfsErrorCode } from '@/shared/result';
import { getErrorMessage } from '@/utils/errorUtils';
import { abortStagedUpload } from '@/utils/stagedUpload';
import { useIncomingShareQueue } from './incoming-share-queue';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { useVfsContextInject } from '@/features/learning-hub/hooks/useVfsContextInject';
import { opfsExists, opfsRemove } from './opfs';
import {
  stageIncomingFile,
  retryIncomingShare,
  finishIncomingShare,
  type IncomingShare,
  type ShareFile,
} from './android-native';

async function importFile(file: ShareFile, incomingShareId: string): Promise<DstuNode> {
  const name = file.name.split(/[\\/]/).pop() || 'attachment';
  const { uploadId, size } = await stageIncomingFile(file);
  try {
    const result = await attachmentDstuAdapter.createFromStagedUpload(
      { name, uploadId, size, mimeType: file.mime },
      file.mime.startsWith('image/') ? 'image' : 'file',
      { incomingShareId },
    );
    if (!result.ok) throw new Error(result.error.toUserMessage());
    return result.value;
  } catch (error) {
    await abortStagedUpload(uploadId);
    throw error;
  }
}

function formatDailyJournalTitle(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatCaptureTime(date = new Date()): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function sanitizeMarkdownAlt(raw: string): string {
  // Treat the name as text even when it looks like emphasis, a link or HTML.
  return raw.replace(/[\r\n]+/g, ' ').trim().replace(/[\\[\]_*~<>&$\x60]/g, '\\$&') || 'image';
}

function resolveDefaultImageExt(file: ShareFile): string {
  const nameExt = file.name.split('.').pop()?.toLowerCase();
  if (nameExt && /^[a-z0-9]{2,5}$/.test(nameExt)) return nameExt;
  const mimeSub = file.mime.split('/')[1]?.split(';')[0]?.trim().toLowerCase();
  if (mimeSub === 'jpeg') return 'jpg';
  if (mimeSub && /^[a-z0-9]{2,5}$/.test(mimeSub)) return mimeSub;
  return 'png';
}

function stripDataUrlPrefix(raw: string): string {
  const idx = raw.indexOf('base64,');
  return idx >= 0 ? raw.slice(idx + 7) : raw.trim();
}

/**
 * 将已入库的分享文件转为可写入笔记正文的 Markdown 引用：
 * - 图片通过 `notes_save_asset` 落入笔记资产目录并生成标准 `![name](notes_assets/...)` 内联引用；
 * - 非图片附件生成可回溯的 `[name](vfs://id)` 引用。
 */
async function buildInlineAttachmentMarkdown(
  noteId: string,
  files: readonly ShareFile[],
  importedNodes: Record<string, SavedNode>,
): Promise<string> {
  const lines: string[] = [];
  for (const file of files) {
    const saved = importedNodes[file.id];
    if (!saved) continue;
    const alt = sanitizeMarkdownAlt(saved.name);
    if (file.mime.startsWith('image/') || saved.type === 'image') {
      let assetRef = '';
      try {
        // file_* 的 dstu_get_content 返回文档摘要，只有附件接口提供原图数据。
        const image = await invoke<{ found: boolean; content: string | null }>(
          'vfs_get_attachment_content', { attachmentId: saved.id },
        );
        if (image?.found && image.content) {
          const asset = await invoke<{ absolute_path: string; relative_path: string }>('notes_save_asset', {
            subject: '_global',
            noteId,
            base64Data: stripDataUrlPrefix(image.content),
            defaultExt: resolveDefaultImageExt(file),
          });
          if (asset?.relative_path) {
            assetRef = asset.relative_path.replace(/\\/g, '/');
          }
        }
      } catch (error) {
        console.warn('[incomingShare] Failed to mirror shared image to note asset:', error);
      }
      lines.push(assetRef ? `![${alt}](${assetRef})` : `[${alt}](vfs://${saved.id})`);
    } else {
      lines.push(`[${alt}](vfs://${saved.id})`);
    }
  }
  return lines.join('\n\n');
}

function openCapturedNote(noteId: string): void {
  window.dispatchEvent(
    new CustomEvent('DSTU_OPEN_NOTE', {
      detail: { noteId, source: 'save-as-note' },
    }),
  );
}

async function openChat() {
  dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'chat-v2' });
  if (sessionManager.getCurrentSessionId()) return;
  await new Promise<void>((resolve, reject) => {
    const off = sessionManager.subscribe((event) => {
      if (event.type === 'current-session-changed' && event.sessionId) {
        clearTimeout(timer);
        off();
        resolve();
      }
    });
    const timer = setTimeout(() => {
      off();
      reject(new Error(i18n.t('common:incomingShare.openChat')));
    }, 5000);
    dispatchAppEvent(APP_EVENTS.CHAT_NEW_SESSION);
  });
}

type SavedNode = Pick<DstuNode, 'id' | 'name' | 'type'> & {
  createdForShare?: boolean;
  previousIds?: string[];
};
type ImportProgress = {
  nodes: Record<string, SavedNode>;
  attached: string[];
  inlinedForNoteId?: string;
  dailyAppendedId?: string;
};

type ShareAction = 'retry' | 'cancel' | 'keep' | 'new-note' | 'daily-note' | 'library' | 'chat';

const MAX_SHARE_OCC_RETRIES = 2;

async function flushOpenDirtyNoteOrThrow(noteId: string): Promise<void> {
  const registry = await import('@/shared/content');
  if (!registry.isContentDirty('note', noteId)) return;
  const saved = await registry.saveContentNow('note', noteId);
  if (!saved || registry.isContentDirty('note', noteId)) {
    throw new Error(
      i18n.t('chatV2:selectionToolbar.appendToNoteDirty', {
        defaultValue: '这篇笔记有未保存的修改，请先保存后再追加',
      }),
    );
  }
}

async function updateNoteWithOccRetry(
  noteId: string,
  composeNextMarkdown: (existingContent: string) => string,
): Promise<DstuNode> {
  await flushOpenDirtyNoteOrThrow(noteId);
  const path = `/${noteId}`;

  for (let attempt = 0; ; attempt += 1) {
    const nodeRes = await dstu.get(path);
    if (!nodeRes.ok || !nodeRes.value || nodeRes.value.type !== 'note') {
      throw new Error(
        nodeRes.ok
          ? i18n.t('chatV2:selectionToolbar.appendToNoteNotFound', {
              defaultValue: '笔记不存在或已被删除',
            })
          : nodeRes.error.toUserMessage(),
      );
    }
    const contentRes = await dstu.getContent(path);
    if (!contentRes.ok) {
      throw new Error(contentRes.error.toUserMessage());
    }
    const existing = typeof contentRes.value === 'string' ? contentRes.value : '';
    const nextMarkdown = composeNextMarkdown(existing);
    if (nextMarkdown === existing) return nodeRes.value;
    const updated = await dstu.update(path, nextMarkdown, 'note', {
      expectedUpdatedAtMs: nodeRes.value.updatedAt,
    });
    if (updated.ok) {
      return updated.value;
    }
    if (updated.error.code === VfsErrorCode.CONFLICT && attempt < MAX_SHARE_OCC_RETRIES) {
      continue;
    }
    throw new Error(updated.error.toUserMessage());
  }
}

// Once deferred, ignore a simultaneous Back or Escape until this sheet unmounts.
function deferReceipt(busy: { current: boolean }, onLater: () => void) {
  if (busy.current) return;
  busy.current = true;
  onLater();
}

interface ShareProps {
  share: IncomingShare;
  onRetry: (share: IncomingShare) => void;
  onDone: () => void;
  onClaim?: () => void;
  onLater?: () => void;
}

export function ShareDialog({ share, onRetry, onDone, onClaim, onLater }: ShareProps) {
  const { t } = useTranslation('common');
  const working = useRef(false);
  const [receiptFailed, setReceiptFailed] = useState(false);
  const [stage, setStage] = useState('');
  const busy = Boolean(stage);
  const [error, setError] = useState('');
  const [cleanupFailed, setCleanupFailed] = useState(false);
  const { injectToChat } = useVfsContextInject();
  const progressKey = 'dstu-incoming-share:' + share.id;
  const [progress] = useState<ImportProgress>(() => {
    try {
      const saved = localStorage.getItem(progressKey);
      if (!saved) return { nodes: {}, attached: [] };
      const parsed = JSON.parse(saved) as Partial<ImportProgress>;
      return {
        nodes: parsed && typeof parsed.nodes === 'object' && parsed.nodes ? parsed.nodes : {},
        attached: Array.isArray(parsed?.attached) ? parsed.attached : [],
        inlinedForNoteId: typeof parsed?.inlinedForNoteId === 'string' ? parsed.inlinedForNoteId : undefined,
        dailyAppendedId: typeof parsed?.dailyAppendedId === 'string' ? parsed.dailyAppendedId : undefined,
      };
    } catch {
      return { nodes: {}, attached: [] };
    }
  });

  const [trashedFile, setTrashedFile] = useState<{ id: string; action: ShareAction } | null>(null);

  function persistProgress() {
    localStorage.setItem(progressKey, JSON.stringify(progress));
  }

  function remember(key: string, { id, name, type, metadata }: DstuNode, previousIds?: string[]) {
    progress.nodes[key] = { id, name, type, previousIds, createdForShare: metadata?.createdForShare === true };
    persistProgress();
  }

  function rememberRetained(...ids: string[]) {
    // The destination may have accepted the file even if the native receipt fails.
    if (ids.every(id => progress.attached.includes(id))) return;
    progress.attached = [...new Set([...progress.attached, ...ids])];
    persistProgress();
  }

  async function complete() {
    try {
      await finishIncomingShare(share.id);
    } catch (error) {
      setReceiptFailed(true);
      throw error;
    }
    localStorage.removeItem(progressKey);
    onDone();
  }

  async function ensureFilesImported(action: ShareAction, restoreId?: string): Promise<void> {
    const files = share.files ?? [];
    const noteIds = [progress.inlinedForNoteId, progress.dailyAppendedId].filter((id): id is string => !!id);
    for (const [index, file] of files.entries()) {
      const previous = progress.nodes[file.id];
      let needsImport = !previous;
      // A previous attempt may have imported the file and failed only at
      // native acknowledgement. Recheck it even when the dialog stayed open.
      if (previous) {
        const path = '/' + previous.id;
        const node = await dstu.get(path);
        if (!node.ok && node.error.code !== VfsErrorCode.NOT_FOUND) throw new Error(node.error.toUserMessage());
        if (!node.ok || !node.value) {
          // Keep the old ID until staging succeeds. A failed retry must not
          // forget which link the original note or journal still contains.
          needsImport = true;
        } else if (node.value.metadata?.deletedAt) {
          setTrashedFile({ id: previous.id, action });
          const message = t('incomingShare.trashedFile', { name: previous.name });
          if (restoreId !== previous.id) throw new Error(message);
          // Restore in place so already-written notes keep the same vfs:// link.
          const restored = await dstu.restore(path);
          if (!restored.ok) throw new Error(restored.error.toUserMessage());
          if (restored.value?.id !== previous.id || restored.value.metadata?.deletedAt) throw new Error(message);
          setTrashedFile(null);
        }
      }
      if (needsImport) {
        setStage(t('incomingShare.importing', { index: index + 1, total: files.length, name: file.name }));
        const imported = await importFile(file, share.id);
        const previousIds = previous && noteIds.length && previous.id !== imported.id
          ? [...(previous.previousIds ?? []), previous.id] : previous?.previousIds;
        remember(file.id, imported, previousIds);
      }
    }

    const replaced = files.map(file => progress.nodes[file.id]).filter(node => node.previousIds?.length);
    if (!replaced.length) return;
    setStage(t('incomingShare.savingNote'));
    const [{ fromMarkdown }, { visit }] = await Promise.all([
      import('mdast-util-from-markdown'), import('unist-util-visit'),
    ]);
    const replacements = new Map<string, string>();
    for (const node of replaced) {
      for (const oldId of node.previousIds ?? []) replacements.set(`vfs://${oldId}`, `vfs://${node.id}`);
    }
    // Keep pending replacements in the existing share progress until both
    // writes succeed. Re-read on conflict to retain intervening note edits.
    for (const noteId of new Set(noteIds)) {
      await updateNoteWithOccRetry(noteId, existing => {
        // Patch only the generated link destinations. Serializing the tree
        // would also rewrite the user's formatting and literal code examples.
        let next = '';
        let cursor = 0;
        visit(fromMarkdown(existing), 'link', link => {
          const target = replacements.get(link.url);
          const end = link.position?.end.offset;
          if (!target || !end || !existing.endsWith(`](${link.url})`, end)) return;
          next += existing.slice(cursor, end - 1 - link.url.length) + target;
          cursor = end - 1;
        });
        return next + existing.slice(cursor);
      });
    }
    for (const node of replaced) node.previousIds = undefined;
    persistProgress();
  }

  async function requireSavedNote(id: string): Promise<void> {
    const node = await dstu.get('/' + id);
    if (!node.ok && node.error.code !== VfsErrorCode.NOT_FOUND) throw new Error(node.error.toUserMessage());
    if (!node.ok || node.value?.type !== 'note') throw new Error(t('incomingShare.missingNote'));
    const body = await dstu.getContent('/' + id);
    if (!body.ok) throw new Error(body.error.code === VfsErrorCode.NOT_FOUND
      ? t('incomingShare.missingNote') : body.error.toUserMessage());
  }

  async function createOrUpdateSharedNote(): Promise<SavedNode> {
    const rawText = (share.text ?? '').trim();
    const files = share.files ?? [];
    if (progress.nodes.text) {
      await requireSavedNote(progress.nodes.text.id);
    } else {
      const initialText = rawText || `# ${t('incomingShare.noteTitle', { defaultValue: '分享速记' })} ${formatCaptureTime()}`;
      // 宿主为分享分配稳定的笔记 ID。先备齐正文和图片，避免切换目标时留下空笔记。
      const attachments = await buildInlineAttachmentMarkdown(incomingShareNoteId(share.id), files, progress.nodes);
      const note = await notesDstuAdapter.importMarkdownContent(
        t('incomingShare.noteName'),
        [initialText, attachments].filter(Boolean).join('\n\n'),
        null,
        share.id,
      );
      if (!note.ok) throw new Error(note.error.toUserMessage());
      if (attachments) progress.inlinedForNoteId = note.value.id;
      remember('text', note.value);
    }

    // 兼容升级前已创建、尚未完成附件追加的笔记。
    const noteNode = progress.nodes.text;
    if (files.length > 0 && progress.inlinedForNoteId !== noteNode.id) {
      const inlineMd = await buildInlineAttachmentMarkdown(noteNode.id, files, progress.nodes);
      if (inlineMd) {
        await updateNoteWithOccRetry(noteNode.id, (existing) => {
          const currentBody = existing.trimEnd() || rawText;
          return [currentBody, inlineMd].filter(Boolean).join('\n\n');
        });
      }
      progress.inlinedForNoteId = noteNode.id;
      persistProgress();
    }

    return noteNode;
  }

  async function appendToTodayJournal(): Promise<string> {
    if (progress.dailyAppendedId) {
      await requireSavedNote(progress.dailyAppendedId);
      return progress.dailyAppendedId;
    }

    const journalNode = await openOrCreateDailyNote();

    const files = share.files ?? [];
    const inlineMd = files.length > 0
      ? await buildInlineAttachmentMarkdown(journalNode.id, files, progress.nodes)
      : '';
    const textPart = (share.text ?? '').trim();
    const entryBody = [textPart, inlineMd].filter(Boolean).join('\n\n');
    const stampedSection = `### ${formatCaptureTime(new Date(share.receivedAt || Date.now()))}\n\n${entryBody}`;

    const updatedNode = await updateNoteWithOccRetry(journalNode.id, (existingContent) =>
      existingContent.trim()
        ? `${existingContent.trimEnd()}\n\n${stampedSection}\n`
        : `${stampedSection}\n`,
    );

    progress.dailyAppendedId = updatedNode.id;
    persistProgress();
    return updatedNode.id;
  }

  async function cleanupOrphanedStagedNodes(): Promise<void> {
    if (progress.inlinedForNoteId || progress.dailyAppendedId) return;
    const attachedIds = new Set(progress.attached);
    // A matching upload can reuse a file that was already in the library.
    // Legacy progress does not establish ownership of any saved item.
    const orphanNodes = (share.files ?? [])
      .map(file => [file.id, progress.nodes[file.id]] as const)
      .filter(([, node]) => node?.createdForShare === true && !attachedIds.has(node.id));
    if (orphanNodes.length === 0) return;

    const results = await Promise.allSettled(
      orphanNodes.map(async ([key, node]) => {
        const path = '/' + node.id;
        const current = await dstu.get(path);
        if (!current.ok && current.error.code !== VfsErrorCode.NOT_FOUND) throw new Error(current.error.toUserMessage());
        // A user may have renamed or starred the file before returning to the share.
        if (current.ok && current.value?.id === node.id && current.value.name === node.name &&
          current.value.type === node.type && !current.value.metadata?.deletedAt && !current.value.metadata?.isFavorite) {
          const result = await dstu.delete(path);
          if (!result.ok && result.error.code !== VfsErrorCode.NOT_FOUND) {
            throw new Error(result.error.toUserMessage());
          }
        }
        delete progress.nodes[key];
        persistProgress();
      }),
    );
    const names = orphanNodes
      .filter((_, index) => results[index].status === 'rejected')
      .map(([, node]) => node.name);
    if (names.length) {
      setCleanupFailed(true);
      throw new Error(t('incomingShare.cleanupFailed', { names: names.join(', ') }));
    }
  }

  async function perform(action: ShareAction, restoreId?: string) {
    if (working.current) return;
    working.current = true;
    onClaim?.();
    setStage(t(action === 'cancel' || action === 'keep' ? 'incomingShare.closing' : 'incomingShare.preparing'));
    setError('');
    setTrashedFile(null);
    setCleanupFailed(false);
    try {
      if (action === 'keep') {
        await complete();
        return;
      }
      if (action === 'retry') {
        onRetry(await retryIncomingShare(share.id));
        return;
      }
      if (action !== 'cancel') {
        if (action === 'chat') await openChat();
        const sessionId = action === 'chat' ? sessionManager.getCurrentSessionId() : null;
        await ensureFilesImported(action, restoreId);

        let noteToOpenId: string | null = null;
        if (action === 'daily-note' || action === 'new-note' || share.text) {
          setStage(t('incomingShare.savingNote'));
        }

        let sharedText: SavedNode | undefined;
        if (action === 'daily-note') {
          noteToOpenId = await appendToTodayJournal();
        } else if (action === 'new-note') {
          const createdNote = await createOrUpdateSharedNote();
          noteToOpenId = createdNote.id;
        } else if (share.text) {
          sharedText = await createOrUpdateSharedNote();
        }

        if (action === 'library') {
          rememberRetained(...(share.files ?? []).map(file => progress.nodes[file.id].id));
        } else if (action === 'chat') {
          // Legacy progress can also contain the destination journal or a note
          // created by a different action. Only attach this share's inputs.
          const nodes = (share.files ?? []).map(file => progress.nodes[file.id]);
          if (sharedText) nodes.push(sharedText);
          for (const [index, node] of nodes.entries()) {
            if (!sessionId || sessionId !== sessionManager.getCurrentSessionId()) throw new Error(t('incomingShare.openChat'));
            const state = sessionManager.peek(sessionId)?.getState();
            // Acknowledgement can fail after an attachment was added. Reuse
            // imported files, but only a live attachment AND ref count as added.
            const present = state?.attachments.some(file => file.sourceId === node.id &&
              state.pendingContextRefs.some(ref => ref.resourceId === file.resourceId && !ref.autoLoaded));
            if (present) {
              rememberRetained(node.id);
              continue;
            }
            setStage(t('incomingShare.attaching', { index: index + 1, total: nodes.length, name: node.name }));
            const result = await injectToChat({
              sessionId,
              sourceId: node.id,
              sourceType: node.type === 'note' ? 'note' : node.type === 'image' ? 'image' : 'file',
              name: node.name,
              openAttachmentPanel: false,
            });
            if (!result.success) throw new Error(result.error || t('incomingShare.attachError'));
            rememberRetained(node.id);
          }
          if (sessionId !== sessionManager.getCurrentSessionId()) throw new Error(t('incomingShare.openChat'));
        }

        setStage(t('incomingShare.finishing'));
        await complete();
        if (noteToOpenId) {
          openCapturedNote(noteToOpenId);
        }
        return;
      }
      await cleanupOrphanedStagedNodes();
      await complete();
    } catch (reason: unknown) {
      setError(getErrorMessage(reason));
    } finally {
      working.current = false;
      setStage('');
    }
  }

  const dismiss = useRef(() => {});
  dismiss.current = () => {
    void perform('cancel');
  };

  const hasFiles = Boolean(share.files?.length);
  const hasText = Boolean(share.text?.trim());
  const hasContent = hasFiles || Boolean(share.text);
  const canCaptureAsNote = hasText || hasFiles;
  const todayLabel = formatDailyJournalTitle();
  const noteActionClass =
    'min-h-[var(--touch-target-size)] !h-auto !whitespace-normal text-balance py-1 !leading-snug border-border text-foreground';

  return (
    <DsDialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) {
          dismiss.current();
        }
      }}
      closeOnOverlay={!busy}
      showClose={!busy}
      maxWidth="max-w-sm"
      aria-labelledby="incoming-share-title"
    >
      <DsDialogHeader>
        <DsDialogTitle id="incoming-share-title">
          {t('incomingShare.title')}
        </DsDialogTitle>
      </DsDialogHeader>
      <DsDialogBody className="space-y-3 pb-5 pt-3">
        {hasFiles && (
          <div
            data-testid="incoming-share-files-list"
            className="max-h-36 space-y-1 overflow-y-auto overscroll-contain rounded-control border border-border/40 bg-muted/20 px-2.5 py-2"
          >
            {share.files?.map((file) => (
              <p
                key={file.id}
                title={file.name}
                className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]"
              >
                {file.name}
              </p>
            ))}
          </div>
        )}
        {share.text && <p className="line-clamp-3 break-all text-sm">{share.text}</p>}
        <p role="status" aria-atomic="true" className="text-sm [overflow-wrap:anywhere] empty:hidden">
          {stage}
        </p>
        {(error || share.error || !hasContent) && (
          <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">
            {error || t(share.error === 'storage' ? 'incomingShare.storageError' : 'incomingShare.unreadable')}
          </p>
        )}
        <div className="flex flex-col gap-2 pt-1">
          {trashedFile && (
            <DsButton disabled={busy} className={noteActionClass}
              onClick={() => void perform(trashedFile.action, trashedFile.id)}>
              {t('incomingShare.restoreAndContinue')}
            </DsButton>
          )}
          {canCaptureAsNote && (
            <div className="grid grid-cols-1 gap-2">
              <DsButton
                variant="ghost"
                disabled={busy}
                className={`${noteActionClass} bg-secondary/60`}
                onClick={() => void perform('new-note')}
              >
                {t('incomingShare.newNoteAndOpen', { defaultValue: '新建笔记并打开' })}
              </DsButton>
              <DsButton
                variant="ghost"
                disabled={busy}
                className={noteActionClass}
                onClick={() => void perform('daily-note')}
              >
                {t('incomingShare.appendDaily', {
                  defaultValue: '追加到今日学习笔记（{{date}}）',
                  date: todayLabel,
                })}
              </DsButton>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            {share.canRetry && (
              <DsButton variant="ghost" disabled={busy} onClick={() => void perform('retry')}>
                {t('actions.retry')}
              </DsButton>
            )}
            {hasContent && (
              <>
                <DsButton variant="ghost" disabled={busy} onClick={() => void perform('library')}>
                  {t('incomingShare.library')}
                </DsButton>
                <DsButton variant="ghost" disabled={busy} onClick={() => void perform('chat')}>
                  {t('incomingShare.chat')}
                </DsButton>
              </>
            )}
            {receiptFailed && onLater && (
              <DsButton variant="ghost" disabled={busy} onClick={() => deferReceipt(working, onLater)}>
                {t('actions.later')}
              </DsButton>
            )}
            {cleanupFailed && (
              <DsButton variant="ghost" disabled={busy} onClick={() => void perform('keep')}>
                {t('incomingShare.keepAndClose')}
              </DsButton>
            )}
            <DsButton variant="ghost" disabled={busy} onClick={() => void perform('cancel')}>
              {t(cleanupFailed ? 'incomingShare.retryCleanup' : 'incomingShare.close')}
            </DsButton>
          </div>
        </div>
      </DsDialogBody>
    </DsDialog>
  );
}

function IncomingShareErrorFallback({
  shareId,
  onClaim,
  onLater,
  onRetry,
  errorMessage,
  onDismiss,
}: {
  shareId?: string;
  onClaim?: () => void;
  onLater?: () => void;
  onRetry?: () => void;
  errorMessage: string;
  onDismiss: () => void;
}) {
  const { t } = useTranslation('common');
  const finishing = useRef(false);
  const [closing, setClosing] = useState(false);
  const [receiptError, setReceiptError] = useState('');
  const handleClose = async () => {
    if (finishing.current) return;
    if (shareId) {
      finishing.current = true;
      onClaim?.();
      setClosing(true);
      try {
        await finishIncomingShare(shareId);
      } catch (error) {
        setReceiptError(getErrorMessage(error));
        finishing.current = false;
        setClosing(false);
        return;
      }
    }
    onDismiss();
  };
  return (
    <DsDialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) void handleClose();
      }}
      maxWidth="max-w-sm"
      showClose={!closing}
      closeOnOverlay={!closing}
      aria-labelledby="incoming-share-error-title"
    >
      <DsDialogHeader>
        <DsDialogTitle id="incoming-share-error-title">
          {t('incomingShare.title')}
        </DsDialogTitle>
      </DsDialogHeader>
      <DsDialogBody className="space-y-3 pb-5 pt-3">
        <p role="alert" className="break-words text-xs text-destructive">
          {receiptError || errorMessage || t('incomingShare.unreadable')}
        </p>
        <div className="flex justify-end gap-2">
          {receiptError && onLater && (
            <DsButton disabled={closing} onClick={() => deferReceipt(finishing, onLater)}>
              {t('actions.later')}
            </DsButton>
          )}
          {onRetry && <DsButton onClick={onRetry}>{t('actions.retry')}</DsButton>}
          <DsButton variant="ghost" disabled={closing} onClick={() => void handleClose()}>
            {t('incomingShare.close')}
          </DsButton>
        </div>
      </DsDialogBody>
    </DsDialog>
  );
}

export function IncomingShareSheet(props: ShareProps) {
  const [renderError, setRenderError] = useState<string | null>(null);
  return (
    <ErrorBoundary
      name="IncomingShareSheet"
      onError={(err) => setRenderError(getErrorMessage(err))}
      fallback={
        <IncomingShareErrorFallback
          shareId={props.share.id}
          onClaim={props.onClaim}
          onLater={props.onLater}
          errorMessage={renderError ?? ''}
          onDismiss={props.onDone}
        />
      }
    >
      <ShareDialog {...props} />
    </ErrorBoundary>
  );
}

function IncomingShares() {
  const { sheet, failure } = useIncomingShareQueue();
  if (sheet) return <IncomingShareSheet key={sheet.share.id} {...sheet} />;
  return failure ? (
    <IncomingShareErrorFallback
      errorMessage={getErrorMessage(failure.error)}
      onRetry={failure.onRetry}
      onDismiss={failure.onDismiss}
    />
  ) : null;
}

export function mountIncomingShares() {
  const oldScratch = '/deep-student/tmp/shared-input';
  void opfsExists(oldScratch)
    .then(async (exists) => {
      if (exists) await opfsRemove(oldScratch, { recursive: true });
    })
    .catch((error) => console.warn('Could not remove obsolete share scratch files', error));
  const container = document.body.appendChild(document.createElement('div'));
  createRoot(container).render(<IncomingShares />);
}
