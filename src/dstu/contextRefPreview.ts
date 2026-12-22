import { invoke } from '@tauri-apps/api/core';
import { isSelectionSourceKind, type SelectionRefData } from '@/shared/selection/selectionRefData';
import { selectionAnchor } from './selectionAnchor';
import type { ChatPreviewSource } from '@/utils/sourceWindowId';
import { normalizeResourceInstanceKey } from '@/shared/content/resourceIdentity';
import { folderApi } from './api/folderApi';
import { checkPreviewSource } from './previewFile';

export interface ContextRefPreviewDetail extends ChatPreviewSource {
  resourceId: string;
  hash: string;
  typeId: string;
  path?: string;
}

type PreviewTarget =
  | { kind: 'folder'; id: string; title: string }
  | { kind: 'message'; messageId: string }
  | { kind: 'error'; reason: 'invalid' | 'missing' | 'failed' }
  | {
      kind: 'resource';
      id: string;
      type: string;
      title?: string;
      pdf?: boolean;
      pageNumber?: number;
      quote?: string;
      heading?: string;
      nodeId?: string;
      anchorUri?: string;
    };

function readSelection(raw: unknown): SelectionRefData | null {
  try {
    const data = (typeof raw === 'string' ? JSON.parse(raw) : raw) as SelectionRefData | null;
    return isSelectionSourceKind(data?.source?.kind) ? data : null;
  } catch {
    return null;
  }
}

/** 两个壳共享快照解析与存活检查。只有被新操作取代时才静默返回。 */
export async function resolveContextRefPreview(
  detail: ContextRefPreviewDetail,
  isStale: () => boolean,
  onSource: (id: string) => void,
): Promise<PreviewTarget | undefined> {
  const invalid = { kind: 'error', reason: 'invalid' } as const;
  const { typeId, resourceId } = detail;
  const resource = await invoke<{
    id?: string;
    hash?: string;
    type?: string;
    sourceId?: string;
    metadata?: { title?: string; name?: string };
    data?: unknown;
  } | null>('vfs_get_resource', { resourceId });
  if (isStale()) return;
  if (!resource || (resource.id && resource.id !== resourceId)) return invalid;
  if (typeId === 'folder') {
    // 历史目录以 retrieval 存储。按实时 ID 跟随移动和改名，列表会过滤回收站行。
    if (resource.id !== resourceId || !resource.sourceId || (detail.hash && resource.hash !== detail.hash) ||
        (resource.type !== 'retrieval' && resource.type !== 'folder')) return invalid;
    onSource(resource.sourceId);
    const folders = await folderApi.listFolders();
    if (isStale()) return;
    if (!folders.ok) throw folders.error;
    const folder = folders.value.find(item => item.id === resource.sourceId);
    return folder ? { kind: 'folder', id: folder.id, title: folder.title } : invalid;
  }
  // 选区是不可变快照。旧记录可能未带版本，版本明确冲突时不能跳到另一段原文。
  if (typeId === 'selection' && (
    (detail.hash && resource.hash && resource.hash !== detail.hash) ||
    (resource.type && resource.type !== 'retrieval' && resource.type !== 'selection')
  )) return invalid;
  const selection = typeId === 'selection' ? readSelection(resource.data) : null;
  if (typeId === 'selection' && !selection) return invalid;
  const source = selection?.source;
  if (source?.kind === 'message') {
    const messageId = source.messageId || source.sourceId;
    return typeof messageId === 'string' && messageId.trim() ? { kind: 'message', messageId } : invalid;
  }

  const id = normalizeResourceInstanceKey(source ? source.sourceId : resource.sourceId);
  if (!id) return invalid;
  onSource(id);
  const check = checkPreviewSource(id, { includeAttachments: true });
  if (check) {
    const status = await check;
    if (isStale()) return;
    if (status !== 'available') return { kind: 'error', reason: status };
  }
  if (!source) {
    return { kind: 'resource', id, type: typeId, title: resource.metadata?.title || resource.metadata?.name || id };
  }

  const title = source.title;
  const anchor = selectionAnchor(source);
  const anchorUri = anchor ? source.anchorUri : undefined;
  const quote = typeof selection.text === 'string' && selection.text.trim() ? selection.text : undefined;
  const locator = source.locator ?? '';
  if (source.kind === 'pdf') {
    // 「选择此页」可生成页码区间。其快照含标题和引用标记，不能作为逐字引文高亮。
    const page = /^page:([1-9]\d*)((?:-[1-9]\d*)?(?:,[1-9]\d*(?:-[1-9]\d*)?)*)$/.exec(locator);
    const pageNumber = page ? Number(page[1]) : undefined;
    const type = id.startsWith('tb_') ? 'textbook' : 'file';
    return {
      kind: 'resource', id, type, title, pdf: true,
      ...(anchorUri ? { anchorUri } : {}),
      pageNumber: Number.isSafeInteger(pageNumber) ? pageNumber : undefined,
      quote: source.pagesContext || page?.[2] ? undefined : quote,
    };
  }
  if (source.kind === 'note') {
    const heading = anchor?.kind === 'note' ? anchor.heading : /^heading:(.+)$/s.exec(locator)?.[1];
    return { kind: 'resource', id, type: 'note', title, heading, ...(anchorUri ? { anchorUri } : {}) };
  }
  if (source.kind === 'mindmap') {
    return { kind: 'resource', id, type: 'mindmap', title, nodeId: /^node:(.+)$/s.exec(locator)?.[1], quote };
  }
  return { kind: 'resource', id, type: source.kind === 'translation' ? 'translation' : 'file', title, ...(anchorUri ? { anchorUri } : {}) };
}
