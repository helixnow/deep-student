import { DSTU_FOLDER_CHANGE_EVENT, type DstuFolderChangeDetail } from '@/dstu/folderEvents';
import { addTypedEventListener } from '@/events/registry';

/** Folder table mutations can change link resolution without emitting dstu:change. */
export function watchNoteFolderChanges(refresh: () => void): () => void {
  return addTypedEventListener<DstuFolderChangeDetail>(DSTU_FOLDER_CHANGE_EVENT, (change) => {
    if (change?.kind === 'items-reordered' || change?.kind === 'folders-reordered') return;
    if (change?.itemType && change.itemType !== 'note' && change.itemType !== 'folder') return;
    refresh();
  });
}
