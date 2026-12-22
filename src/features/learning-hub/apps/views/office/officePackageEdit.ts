import { vfsFileApi } from '@/api/vfsFileApi';
import { emitDstuFolderChange } from '@/dstu/folderEvents';
import type { OfficeFormat } from './officeClient';

export interface OfficePackageEdit {
  editing: boolean;
  saving: boolean;
  /** Register the current draft, including unconfirmed input, for Save and close. */
  onChange: (build?: () => Promise<string>) => void;
}

/** Keep a readable revision number when editing a previously saved copy. */
export function officeCopyName(fileName: string, localizedSuffix: string) {
  const base = fileName.replace(/\.(docx|xlsx|pptx)$/i, '');
  const dot = localizedSuffix.lastIndexOf('.');
  const marker = localizedSuffix.slice(0, dot);
  const version = / (\d+)$/.exec(base);
  const stem = version ? base.slice(0, version.index) : base;
  if (dot > 0 && stem.endsWith(marker)) {
    return stem + ' ' + (Number(version?.[1] ?? 1) + 1) + localizedSuffix.slice(dot);
  }
  return base + localizedSuffix;
}

const mime: Record<OfficeFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export async function saveOfficeCopy(kind: OfficeFormat, name: string, base64Content: string) {
  const { file, sourceId } = await vfsFileApi.upload({
    name, base64Content, mimeType: mime[kind], fileType: 'document', duplicateMode: 'independent',
  });
  const id = file.id || sourceId;
  emitDstuFolderChange({ kind: 'item-added', itemId: id, itemType: 'file', folderId: null });
  return { id, name: file.fileName };
}
