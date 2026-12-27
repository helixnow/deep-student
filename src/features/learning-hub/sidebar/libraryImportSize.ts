import { getAttachmentSizeLimitForFile } from '@/features/chat/core/constants';
import { LIBRARY_MEDIA_MAX_BYTES } from '@/hooks/useTauriDragAndDrop';
import { mimeTypeFromFileName } from '@/shared/fileMime';
import { getFileExtension, MEDIA_EXTENSIONS, type SidebarT } from './sidebarConstants';

/** Staging authorizes large media by file name, never by the browser's MIME hint. */
function libraryFileSizeLimit(name: string): number {
  return MEDIA_EXTENSIONS.has(getFileExtension(name)) && mimeTypeFromFileName(name)
    ? LIBRARY_MEDIA_MAX_BYTES
    : getAttachmentSizeLimitForFile(name.trim());
}

export function libraryFileSizeError(name: string, size: number, t: SidebarT): string | null {
  if (!Number.isSafeInteger(size) || size < 0) return t('finder.dragDrop.readFileFailed');
  if (size === 0) return t('finder.dragDrop.emptyFileReason', { defaultValue: '文件为空（0 字节）' });
  const limit = libraryFileSizeLimit(name);
  return size > limit
    ? t('drag_drop:errors.file_too_large', { size: (limit / (1024 * 1024)).toFixed(1) })
    : null;
}
