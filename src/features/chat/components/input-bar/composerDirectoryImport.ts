import { invoke } from '@tauri-apps/api/core';
import type { TFunction } from 'i18next';
import { dispatchTypedEvent } from '@/events';
import { folderTitle, RECEIPT_LIMIT, stagedBatches, stagedFolderPath } from '@/shared/directoryImport';
import type { DroppedLibraryImportItem } from '@/hooks/useTauriDragAndDrop';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { getErrorMessage } from '@/utils/errorUtils';
import { abortStagedUpload, stageBlobUpload } from '@/utils/stagedUpload';
import { vfsRefApi } from '../../context/vfsRefApi';
import { VFS_MAX_INJECTION_ITEMS, type VfsResourceRef } from '../../context/vfsRefTypes';
import { FOLDER_TYPE_ID } from '../../context/definitions/folder';
import { resourceStoreApi, type ContextRef } from '../../resources';
import type { AttachmentMeta } from '../../core/types/common';

type DroppedDirectory = Extract<DroppedLibraryImportItem, { source: 'native-directory' | 'web-directory' }>;

interface DirectoryReceipt {
  rootFolderId: string | null;
  entries: Array<{
    relativePath: string;
    kind: string;
    disposition: 'imported' | 'reused' | 'skipped' | 'failed' | 'rejected';
    entityId?: string | null;
    reason?: string;
  }>;
  totalEntries: number;
  hasMore: boolean;
  nextOffset: number | null;
}

// Keep membership only while this draft holds the actual reference. The
// member list lives in the VFS snapshot, never in the serialized chat ref.
const folderMembers = new WeakMap<ContextRef, ReadonlySet<string>>();
export function isSourceInDroppedFolder(refs: readonly ContextRef[], sourceId: string): boolean {
  return refs.some(ref => folderMembers.get(ref)?.has(sourceId));
}

interface DirectoryOptions {
  item: DroppedDirectory;
  target: { targetFolderId: string | null; spaceId: string | null; sessionId: string | null };
  upload: { signal: AbortSignal; isActive: () => boolean };
  update: (updates: Partial<AttachmentMeta>) => void;
  isLinked: (sourceId: string) => boolean;
  link: (ref: ContextRef) => void;
  t: TFunction;
}

export async function importComposerDirectory({ item, target, upload, update, isLinked, link, t }: DirectoryOptions) {
  const name = item.source === 'native-directory' ? item.name : item.dirName;
  const params = { mode: 'import', folderTitle: folderTitle(name), createSubfolder: true, limit: RECEIPT_LIMIT, ...target };
  const sourceIds = new Set<string>();
  const examples: string[] = [];
  let folderId: string | null = null;
  let imported = 0;
  let reused = 0;
  let skipped = 0;
  let attempted = false;
  const skip = (path: string) => {
    skipped++;
    if (examples.length < 3) examples.push(path);
  };
  const counts = () => ({ name, imported, reused, skipped });
  const details = () => examples.length ? '\n' + examples.join('\n') : '';
  const invalidReceipt = () => new Error(t('drag_drop:errors.folder_incomplete'));
  const checkMaintenance = () => {
    if (useSystemStatusStore.getState().maintenanceMode) throw new Error(t('common:maintenance.blocked_file_upload'));
  };

  const submit = async (source: Record<string, unknown>) => {
    checkMaintenance();
    attempted = true;
    const result = await invoke<DirectoryReceipt>('vfs_import_directory', { ...params, ...source });
    if (!result?.rootFolderId || (folderId && folderId !== result.rootFolderId)
      || !Array.isArray(result.entries) || !Number.isSafeInteger(result.totalEntries)) throw invalidReceipt();
    folderId = result.rootFolderId;
    for (const entry of result.entries) {
      if (entry.disposition === 'imported' || entry.disposition === 'reused') {
        if (entry.kind !== 'file') continue;
        if (entry.disposition === 'imported') imported++;
        else reused++;
        if (entry.entityId) sourceIds.add(entry.entityId);
      } else if (entry.reason !== 'system_metadata_ignored') {
        skip(entry.relativePath);
      }
    }
    return result;
  };

  try {
    if (item.source === 'native-directory') {
      let offset = 0;
      let total: number | undefined;
      while (upload.isActive()) {
        const page = await submit({ droppedDirectoryPath: item.path, offset });
        if (!upload.isActive()) return;
        total ??= page.totalEntries;
        const end = offset + page.entries.length;
        if (page.totalEntries !== total || end > total || page.hasMore !== (end < total)) throw invalidReceipt();
        if (!page.hasMore) break;
        if (page.nextOffset !== end || end <= offset) throw invalidReceipt();
        offset = page.nextOffset;
        update({ uploadProgress: Math.floor(100 * offset / page.totalEntries) });
      }
    } else {
      let done = 0;
      let lastPercent = -1;
      for (const batch of stagedBatches(item.files)) {
        const stagedEntries = [];
        let consumed = false;
        try {
          for (const { file, relativePath } of batch) {
            if (!upload.isActive()) return;
            checkMaintenance();
            try {
              const uploadPath = stagedFolderPath(relativePath);
              const stagedUploadId = await stageBlobUpload(file, { name: file.name, signal: upload.signal });
              stagedEntries.push({
                relativePath: uploadPath, stagedUploadId, name: file.name, size: file.size,
                mimeType: file.type || 'application/octet-stream',
              });
            } catch {
              skip(relativePath);
            }
            if (!upload.isActive()) return;
            const percent = Math.floor(100 * ++done / item.files.length);
            if (percent !== lastPercent) {
              lastPercent = percent;
              update({ uploadStage: 'reading', uploadProgress: percent });
            }
          }
          if (!stagedEntries.length) continue;
          update({ uploadStage: 'uploading', uploadProgress: undefined });
          const result = await submit({ stagedEntries });
          consumed = true;
          if (result.hasMore || result.entries.length !== result.totalEntries) throw invalidReceipt();
        } finally {
          if (!consumed) await Promise.all(stagedEntries.map(entry => abortStagedUpload(entry.stagedUploadId)));
        }
      }
    }
  } catch (error) {
    throw new Error(t('drag_drop:errors.folder_import_failed', { ...counts(), error: getErrorMessage(error) }));
  } finally {
    if (attempted) dispatchTypedEvent('vfs:tree-refresh', undefined as never);
  }

  if (!upload.isActive()) return;
  if (!folderId || !sourceIds.size) {
    throw new Error(t('drag_drop:errors.folder_no_files', counts()) + details());
  }

  // VFS merges same-named folders. Expanding the whole destination here
  // would also send unrelated older files, including replaced versions.
  const ids = [...sourceIds];
  const refs: VfsResourceRef[] = [];
  update({ uploadStage: 'creating', uploadProgress: undefined });
  try {
    for (let i = 0; i < ids.length && refs.length < VFS_MAX_INJECTION_ITEMS; i += VFS_MAX_INJECTION_ITEMS) {
      if (!upload.isActive()) return;
      const page = ids.slice(i, i + VFS_MAX_INJECTION_ITEMS);
      const result = await vfsRefApi.getResourceRefsV2(page, false, VFS_MAX_INJECTION_ITEMS - refs.length);
      if (!result.ok) throw new Error(t('chatV2:vfsRef.getRefsFailed'));
      refs.push(...result.value.refs.filter(ref => page.includes(ref.sourceId)));
    }
    if (!upload.isActive()) return;
    if (!refs.length) throw new Error(t('drag_drop:errors.no_valid_files'));

    const truncated = refs.length < ids.length;
    // A folder and loose files upload independently. Check membership at
    // handoff too: a loose upload can finish while VFS saves the snapshot.
    let members = refs.filter(ref => !isLinked(ref.sourceId));
    while (members.length) {
      // Folder is a chat formatter. VFS stores reference snapshots as
      // retrieval resources, as for text selections.
      const resource = await resourceStoreApi.createOrReuse({
        type: 'retrieval',
        sourceId: folderId,
        data: JSON.stringify({ folderId, refs: members, totalCount: ids.length - (refs.length - members.length), truncated }),
        metadata: { name, title: name },
      });
      if (!upload.isActive()) return;
      const remaining = members.filter(ref => !isLinked(ref.sourceId));
      if (remaining.length !== members.length) {
        members = remaining;
        continue;
      }
      const contextRef: ContextRef = {
        resourceId: resource.resourceId,
        hash: resource.hash,
        typeId: FOLDER_TYPE_ID,
        displayName: truncated ? `${name} (${refs.length}/${ids.length})` : name,
      };
      folderMembers.set(contextRef, new Set(members.map(ref => ref.sourceId)));
      link(contextRef);
      break;
    }
    const overLimit = truncated && refs.length === VFS_MAX_INJECTION_ITEMS;
    const partial = truncated || skipped > 0 || refs.length < imported + reused;
    return {
      partial,
      message: t('drag_drop:messages.folder_imported', { ...counts(), linked: members.length })
        + (members.length < refs.length ? t('drag_drop:messages.folder_existing', { count: refs.length - members.length }) : '')
        + (overLimit ? t('drag_drop:messages.folder_limit', { max: VFS_MAX_INJECTION_ITEMS }) : '')
        + details(),
    };
  } catch (error) {
    throw new Error(t('drag_drop:errors.folder_not_linked', { ...counts(), error: getErrorMessage(error) }) + details());
  }
}
