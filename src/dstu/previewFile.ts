import { invoke } from '@tauri-apps/api/core';

interface FileMetadata {
  status?: string | null;
  deleted_at?: string | null;
  deletedAt?: string | null;
}

export type PreviewFileStatus = 'available' | 'missing' | 'failed';

/**
 * DSTU 仍会返回回收站节点。复用阅读器前按业务 ID 查文件，历史附件走独立命令。
 * 非文件资源返回 null，由各自的阅读器解析。
 */
export function checkPreviewSource(
  id: string,
  { includeAttachments = false } = {},
): Promise<PreviewFileStatus> | null {
  let lookup: Promise<FileMetadata | null>;
  if (id.startsWith('file_') || id.startsWith('tb_')) {
    lookup = invoke('vfs_get_file', { fileId: id });
  } else if (includeAttachments && id.startsWith('att_')) {
    lookup = invoke('vfs_get_attachment', { attachmentId: id });
  } else {
    return null;
  }
  return lookup.then(
    file => !file || file.status === 'deleted' || file.deletedAt || file.deleted_at ? 'missing' : 'available',
    () => 'failed',
  );
}
