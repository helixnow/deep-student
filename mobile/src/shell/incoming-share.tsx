import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import i18n from '@/i18n';
import { registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { createRoot } from 'react-dom/client';
import { DsButton } from '@/components/ui/DsButton';
import { dstu } from '@/dstu';
import { attachmentDstuAdapter } from '@/dstu/adapters/attachmentDstuAdapter';
import { notesDstuAdapter } from '@/dstu/adapters/notesDstuAdapter';
import type { DstuNode } from '@/dstu/types';
import { abortStagedUpload } from '@/utils/stagedUpload';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { useVfsContextInject } from '@/features/learning-hub/hooks/useVfsContextInject';
import { opfsExists, opfsRemove } from './opfs';
import {
  stageIncomingFile,
  retryIncomingShare,
  listenAndroidShares,
  finishIncomingShare,
  type IncomingShare,
  type ShareFile,
} from './android-native';

async function importFile(file: ShareFile): Promise<DstuNode> {
  const name = file.name.split(/[\\/]/).pop() || 'attachment';
  const { uploadId, size } = await stageIncomingFile(file);
  try {
    const result = await attachmentDstuAdapter.createFromStagedUpload(
      { name, uploadId, size, mimeType: file.mime },
      file.mime.startsWith('image/') ? 'image' : 'file',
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
  return raw.replace(/[[\]\r\n]/g, ' ').trim() || 'image';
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
        const contentRes = await dstu.getContent(`/${saved.id}`);
        if (contentRes.ok && typeof contentRes.value === 'string' && contentRes.value.length > 0) {
          const asset = await invoke<{ absolute_path: string; relative_path: string }>('notes_save_asset', {
            subject: '_global',
            noteId,
            base64Data: stripDataUrlPrefix(contentRes.value),
            defaultExt: resolveDefaultImageExt(file),
          });
          if (asset?.relative_path) {
            assetRef = asset.relative_path.replace(/\\/g, '/');
          }
        }
      } catch (error) {
        console.warn('[incomingShare] Failed to mirror shared image to note asset:', error);
      }
      lines.push(assetRef ? `![${alt}](${assetRef})` : `![${alt}](vfs://${saved.id})`);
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

type SavedNode = Pick<DstuNode, 'id' | 'name' | 'type'>;
type ImportProgress = {
  nodes: Record<string, SavedNode>;
  attached: string[];
  inlinedForNoteId?: string;
  dailyAppendedId?: string;
};

type ShareAction = 'retry' | 'cancel' | 'new-note' | 'daily-note' | 'library' | 'chat';

export function ShareDialog({
  share,
  onRetry,
  onDone,
}: {
  share: IncomingShare;
  onRetry: (share: IncomingShare) => void;
  onDone: () => void;
}) {
  const { t } = useTranslation('common');
  const modal = useRef<HTMLDialogElement>(null);
  const working = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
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

  function persistProgress() {
    localStorage.setItem(progressKey, JSON.stringify(progress));
  }

  function remember(key: string, { id, name, type }: SavedNode) {
    progress.nodes[key] = { id, name, type };
    persistProgress();
  }

  async function complete() {
    await finishIncomingShare(share.id);
    localStorage.removeItem(progressKey);
    onDone();
  }

  async function ensureFilesImported(): Promise<void> {
    for (const file of share.files ?? []) {
      if (!progress.nodes[file.id]) {
        remember(file.id, await importFile(file));
      }
    }
  }

  async function createOrUpdateSharedNote(): Promise<SavedNode> {
    const rawText = (share.text ?? '').trim();
    if (!progress.nodes.text) {
      const initialText = rawText || `# ${t('incomingShare.noteTitle', { defaultValue: '分享速记' })} ${formatCaptureTime()}`;
      const note = await notesDstuAdapter.importMarkdownContent(
        t('incomingShare.noteName'),
        initialText,
        null,
        share.id,
      );
      if (!note.ok) throw new Error(note.error.toUserMessage());
      remember('text', note.value);
    }

    const noteNode = progress.nodes.text;
    const files = share.files ?? [];
    if (files.length > 0 && progress.inlinedForNoteId !== noteNode.id) {
      const inlineMd = await buildInlineAttachmentMarkdown(noteNode.id, files, progress.nodes);
      if (inlineMd) {
        const currentRes = await notesDstuAdapter.getNoteContent(noteNode.id);
        const currentBody = currentRes.ok ? currentRes.value.trimEnd() : rawText;
        const merged = [currentBody, inlineMd].filter(Boolean).join('\n\n');
        const updated = await notesDstuAdapter.updateNoteContent(noteNode.id, merged);
        if (!updated.ok) throw new Error(updated.error.toUserMessage());
      }
      progress.inlinedForNoteId = noteNode.id;
      persistProgress();
    }

    return noteNode;
  }

  async function appendToTodayJournal(): Promise<SavedNode> {
    if (progress.dailyAppendedId && progress.nodes.daily) {
      return progress.nodes.daily;
    }

    const dailyTitle = formatDailyJournalTitle();
    const searchRes = await notesDstuAdapter.searchNotes(dailyTitle, 50);
    if (!searchRes.ok) throw new Error(searchRes.error.toUserMessage());

    let journalNode: DstuNode | undefined = searchRes.value.find(
      (item) => item.name.trim() === dailyTitle,
    );
    let existingContent = '';

    if (journalNode) {
      const contentRes = await notesDstuAdapter.getNoteContent(journalNode.id);
      if (!contentRes.ok) throw new Error(contentRes.error.toUserMessage());
      existingContent = contentRes.value;
    } else {
      const created = await notesDstuAdapter.createNote(dailyTitle, '', ['daily']);
      if (!created.ok) throw new Error(created.error.toUserMessage());
      journalNode = created.value;
    }

    remember('daily', journalNode);

    const files = share.files ?? [];
    const inlineMd = files.length > 0
      ? await buildInlineAttachmentMarkdown(journalNode.id, files, progress.nodes)
      : '';
    const textPart = (share.text ?? '').trim();
    const entryBody = [textPart, inlineMd].filter(Boolean).join('\n\n');
    const stampedSection = `### ${formatCaptureTime(new Date(share.receivedAt || Date.now()))}\n\n${entryBody}`;
    const nextMarkdown = existingContent.trim()
      ? `${existingContent.trimEnd()}\n\n${stampedSection}\n`
      : `${stampedSection}\n`;

    const updated = await notesDstuAdapter.updateNoteContent(journalNode.id, nextMarkdown);
    if (!updated.ok) throw new Error(updated.error.toUserMessage());

    progress.dailyAppendedId = journalNode.id;
    persistProgress();
    return { id: journalNode.id, name: journalNode.name, type: 'note' };
  }

  async function perform(action: ShareAction) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      if (action === 'retry') {
        onRetry(await retryIncomingShare(share.id));
        return;
      }
      if (action !== 'cancel') {
        if (action === 'chat') await openChat();
        await ensureFilesImported();

        let noteToOpenId: string | null = null;

        if (action === 'daily-note') {
          const daily = await appendToTodayJournal();
          noteToOpenId = daily.id;
        } else if (action === 'new-note') {
          const createdNote = await createOrUpdateSharedNote();
          noteToOpenId = createdNote.id;
        } else if (share.text) {
          await createOrUpdateSharedNote();
        }

        if (action === 'chat') {
          for (const node of Object.values(progress.nodes)) {
            if (progress.attached.includes(node.id)) continue;
            const result = await injectToChat({
              sourceId: node.id,
              sourceType: node.type === 'note' ? 'note' : node.type === 'image' ? 'image' : 'file',
              name: node.name,
              openAttachmentPanel: false,
            });
            if (!result.success) throw new Error(result.error || t('incomingShare.attachError'));
            progress.attached.push(node.id);
            persistProgress();
          }
        }

        await complete();
        if (noteToOpenId) {
          openCapturedNote(noteToOpenId);
        }
        return;
      }
      await complete();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  const dismiss = useRef(() => {});
  dismiss.current = () => {
    void perform('cancel');
  };
  useEffect(() => {
    const dialog = modal.current!;
    if (typeof dialog.showModal === 'function' && !dialog.open) {
      dialog.showModal();
    }
    const off = registerBackHandler(() => {
      dismiss.current();
      return true;
    });
    return () => {
      off();
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close();
      }
    };
  }, []);

  const hasFiles = Boolean(share.files?.length);
  const hasImageFiles = Boolean(share.files?.some((file) => file.mime.startsWith('image/')));
  const hasText = Boolean(share.text?.trim());
  const hasContent = hasFiles || Boolean(share.text);
  const canCaptureAsNote = hasText || hasImageFiles;
  const todayLabel = formatDailyJournalTitle();

  return (
    <dialog
      ref={modal}
      aria-labelledby="incoming-share-title"
      onCancel={(event) => {
        event.preventDefault();
        dismiss.current();
      }}
      className="fixed m-auto max-h-[82dvh] w-[calc(100%_-_2rem)] max-w-sm space-y-3 overflow-auto rounded-xl border border-border bg-background p-5 text-foreground shadow-lg backdrop:bg-black/40"
    >
      <h2 id="incoming-share-title" className="text-base font-semibold">
        {t('incomingShare.title')}
      </h2>
      {share.files?.map((file) => (
        <p key={file.id} className="break-all text-xs text-muted-foreground">
          {file.name}
        </p>
      ))}
      {share.text && <p className="line-clamp-3 break-all text-sm">{share.text}</p>}
      {(error || share.error || !hasContent) && (
        <p role="alert" className="text-xs text-destructive">
          {error || t(share.error === 'storage' ? 'incomingShare.storageError' : 'incomingShare.unreadable')}
        </p>
      )}
      <div className="flex flex-col gap-2 pt-1">
        {canCaptureAsNote && (
          <div className="grid grid-cols-1 gap-2">
            <DsButton
              variant="ghost"
              disabled={busy}
              className="w-full justify-center border-border bg-secondary/60 text-foreground"
              onClick={() => void perform('new-note')}
            >
              {t('incomingShare.newNoteAndOpen', { defaultValue: '新建笔记并打开' })}
            </DsButton>
            <DsButton
              variant="ghost"
              disabled={busy}
              className="w-full justify-center border-border text-foreground"
              onClick={() => void perform('daily-note')}
            >
              {t('incomingShare.appendDaily', {
                defaultValue: `追加到今日学习日记（${todayLabel}）`,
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
          <DsButton variant="ghost" disabled={busy} onClick={() => void perform('cancel')}>
            {t('incomingShare.close')}
          </DsButton>
        </div>
      </div>
    </dialog>
  );
}

function IncomingShares() {
  const [queue, setQueue] = useState<IncomingShare[]>([]);
  useEffect(() => {
    let active = true;
    const listener = listenAndroidShares((share) => {
      if (active) {
        setQueue((items) =>
          items.some((item) => item.id === share.id)
            ? items
            : [...items, share].sort((a, b) => a.receivedAt - b.receivedAt),
        );
      }
    });
    return () => {
      active = false;
      void listener.then((handle) => handle.remove());
    };
  }, []);
  const share = queue[0];
  return share ? (
    <ShareDialog
      key={share.id}
      share={share}
      onRetry={(updated) => setQueue((items) => items.map((item) => (item.id === updated.id ? updated : item)))}
      onDone={() => setQueue((items) => items.filter((item) => item.id !== share.id))}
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
