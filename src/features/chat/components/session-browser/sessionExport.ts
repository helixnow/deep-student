/** 侧栏、会话浏览器和 /export 共用的会话导出与快照迁移流程。 */
import i18n from 'i18next';
import { fileManager } from '@/utils/fileManager';
import { isWebUiShell } from '@/utils/platform';
import { readShellPlatform } from '@/ui-kernel/services/shell-platform';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  exportChatSession,
  exportConversationSnapshotMeta,
  exportConversationSnapshotMessages,
  importConversationSnapshot,
  type SessionExportFormat,
} from '../../api/sessionBrowserApi';
import type { BackendMessage, BackendBlock } from '../../adapters/types';

const MAX_SNAPSHOT_MESSAGES = 100_000;
const MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024;
const encoder = new TextEncoder();
const pendingExports = new Map<string, Promise<void>>();

/** 给最长的 .deepstudent.json 后缀留出空间，避免截断 UTF-8 或产生隐藏文件。 */
function sanitizeFileName(name: string): string {
  const clean = name.replace(/[\\/:*?"<>|\p{Cc}\p{Cs}\u202A-\u202E\u2066-\u2069]/gu, '_')
    .trim().replace(/^[. ]+/, '');
  let base = '';
  let bytes = 0;
  for (const char of clean) {
    bytes += encoder.encode(char).length;
    if (bytes > 230) break;
    base += char;
  }
  base = base.replace(/[. ]+$/, '');
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base) ? '_' + base : base;
}

export interface ExportSessionToFileOptions {
  sessionId: string;
  /** 会话标题（用于默认文件名；缺省时回退到 sessionId） */
  title?: string;
  /** 'markdown'（默认）或 'json' */
  format?: SessionExportFormat;
}

function incompleteExport(): Error {
  return new Error(i18n.t('chatV2:browser.exportIncomplete'));
}

function checkSnapshotSize(content: string): void {
  if (content.length > MAX_SNAPSHOT_BYTES || encoder.encode(content).byteLength > MAX_SNAPSHOT_BYTES) {
    throw new Error(i18n.t('chatV2:browser.snapshotTooLarge'));
  }
}

async function readSnapshot(sessionId: string) {
  const meta = await exportConversationSnapshotMeta(sessionId);
  const { format, version, exportedAt, appVersion, session, sessionState, messageCount, pageSize } = meta;
  if (format !== 'deepstudent-conversation-snapshot' || version !== 1
    || session.id !== sessionId || (sessionState && sessionState.sessionId !== sessionId)
    || !Number.isSafeInteger(messageCount) || messageCount < 0
    || !Number.isSafeInteger(pageSize) || pageSize <= 0) throw incompleteExport();
  if (messageCount > MAX_SNAPSHOT_MESSAGES) throw new Error(i18n.t('chatV2:browser.snapshotTooLarge'));

  const messages: BackendMessage[] = [];
  const blocks: BackendBlock[] = [];
  const messageIds = new Set<string>();
  const blockOwners = new Map<string, string>();
  do {
    const offset = messages.length;
    const page = await exportConversationSnapshotMessages(sessionId, offset, pageSize);
    const end = offset + page.messages.length;
    const expectedNext = end === messageCount ? null : end;
    if (end > messageCount || page.messages.length > pageSize
      || (end === offset && end < messageCount) || page.nextOffset !== expectedNext) {
      throw incompleteExport();
    }
    const pageIds = new Set<string>();
    for (const message of page.messages) {
      if (message.sessionId !== sessionId || !message.id || messageIds.has(message.id)) throw incompleteExport();
      messageIds.add(message.id);
      pageIds.add(message.id);
      messages.push(message);
    }
    for (const block of page.blocks) {
      if (!pageIds.has(block.messageId) || !block.id || blockOwners.has(block.id)) throw incompleteExport();
      blockOwners.set(block.id, block.messageId);
      blocks.push(block);
    }
    for (const message of page.messages) {
      if (message.blockIds.some(id => blockOwners.get(id) !== message.id)) throw incompleteExport();
    }
    if (page.nextOffset === null) break;
  } while (messages.length < messageCount);

  const content = JSON.stringify({ format, version, exportedAt, appVersion, session, sessionState, messages, blocks });
  checkSnapshotSize(content);

  // Even a single page is read separately from the metadata. Session state
  // has its own revision and can change without updating the session row.
  const latest = await exportConversationSnapshotMeta(sessionId);
  if (latest.session.id !== sessionId || latest.messageCount !== messageCount
    || latest.session.updatedAt !== session.updatedAt
    || latest.sessionState?.sessionId !== sessionState?.sessionId
    || latest.sessionState?.updatedAt !== sessionState?.updatedAt) throw incompleteExport();
  return { sessionId, format: 'snapshot' as const, content, messageCount };
}

async function saveExport(sessionId: string, title: string | undefined, format: SessionExportFormat | 'snapshot') {
  const response = format === 'snapshot' ? await readSnapshot(sessionId) : await exportChatSession({ sessionId, format });
  if (response.sessionId !== sessionId || response.format !== format
    || !response.content.trim() || !Number.isSafeInteger(response.messageCount) || response.messageCount < 0) {
    throw incompleteExport();
  }
  const baseName = sanitizeFileName(title ?? '') || sanitizeFileName(sessionId) || 'conversation';
  const extension = format === 'markdown' ? 'md' : 'json';
  const name = format === 'snapshot' ? 'Deep Student Snapshot' : format === 'markdown' ? 'Markdown' : 'JSON';
  const result = await fileManager.saveTextFile({
    title: i18n.t('chatV2:browser.exportSession'),
    defaultFileName: baseName + (format === 'snapshot' ? '.deepstudent.json' : '.' + extension),
    filters: [{ name, extensions: [extension] }],
    content: response.content,
  });
  if (result.canceled) return;
  if (!result.path?.trim()) throw new Error(i18n.t('chatV2:browser.exportNoPath'));

  // The download link used by WebUI and iOS cannot confirm a completed disk write.
  const shell = readShellPlatform();
  if (isWebUiShell() || (shell?.kind === 'mobile' && shell.os !== 'android')) {
    showGlobalNotification('info', i18n.t('chatV2:browser.exportDownload', { path: result.path }));
    return;
  }
  showGlobalNotification('success', i18n.t('chatV2:browser.exportSuccess', {
    messageCount: response.messageCount, path: result.path,
  }));
}

/** 同一会话、同一格式只打开一次保存框。等待期间切换会话不改变本次选择。 */
function startExport({ sessionId, title }: ExportSessionToFileOptions, format: SessionExportFormat | 'snapshot') {
  const key = format + ':' + sessionId;
  const pending = pendingExports.get(key);
  if (pending) return pending;
  const task = saveExport(sessionId, title, format)
    .catch((error: unknown) => {
      showGlobalNotification('error', i18n.t('chatV2:browser.exportFailed', { error: getErrorMessage(error) }));
    })
    .finally(() => pendingExports.delete(key));
  pendingExports.set(key, task);
  return task;
}

export function exportSessionToFile(options: ExportSessionToFileOptions): Promise<void> {
  return startExport(options, options.format ?? 'markdown');
}

export function exportConversationSnapshotToFile(options: ExportSessionToFileOptions): Promise<void> {
  return startExport(options, 'snapshot');
}

/** 从文件选择器读取并导入迁移快照。 */
export async function importConversationSnapshotFromFile(): Promise<void> {
  try {
    const path = await fileManager.pickSingleFile({
      title: i18n.t('chatV2:browser.importSession'),
      filters: [{ name: 'Deep Student Snapshot', extensions: ['json'] }],
    });
    if (!path) return;
    const content = await fileManager.readTextFile(path);
    checkSnapshotSize(content);
    const result = await importConversationSnapshot(content);
    window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
    const summary = i18n.t('chatV2:browser.importSuccess', { messageCount: result.messageCount });
    if (result.warnings.length) {
      showGlobalNotification('warning', [summary, ...result.warnings].join('\n'));
    } else {
      showGlobalNotification('success', summary);
    }
  } catch (error) {
    showGlobalNotification('error', getErrorMessage(error));
  }
}
