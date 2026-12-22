import type { ResourceListItem } from '@/features/learning-hub/types';
import { workbenchBus } from '../../core/workbenchBus';
import { requestLibraryPdfSearch } from '@/events/libraryPdfSearch';
import {
  isNotesWorkspaceResourceType,
  resourceTypeToAppTypeId,
} from '../content/typeMap';
import { requestWorkspaceResource } from '../notes/workspaceRegistry';
import { publishNotesFindQuery } from '@/events/notesFindQuery';

// Opens can finish out of order. Multi-open can also target several distinct notes.
const pendingFindOpens = new Map<string, Promise<string | null>>();

/**
 * ResourceListItem → workbenchBus.launch 请求。
 * 导出为纯函数便于测试；不可开窗类型返回 null 且不 launch。
 */
export function launchResourceItem(
  item: Pick<ResourceListItem, 'id' | 'type' | 'snippetQuery' | 'searchLocation'>,
  readFirst = false,
): string | null {
  const typeId = resourceTypeToAppTypeId(item.type);
  if (!typeId) return null;
  const workspaceResourceType = isNotesWorkspaceResourceType(item.type) ? item.type : null;
  const windowId = workbenchBus.launch({
    typeId,
    instanceKey: workspaceResourceType ? undefined : item.id,
    payload: workspaceResourceType
      ? { resourceType: workspaceResourceType, resourceId: item.id }
      : undefined,
    reason: 'files',
  });
  if (windowId && (item.type === 'textbook' || item.type === 'file')) {
    const target = item.searchLocation;
    requestLibraryPdfSearch(windowId, item.id, target?.kind === 'pdf' ? target : undefined);
  }
  if (windowId && workspaceResourceType) {
    const opening = requestWorkspaceResource({ type: workspaceResourceType, id: item.id });
    const query = item.type === 'note' ? item.snippetQuery?.trim() : undefined;
    if (item.type === 'note') {
      if (query) pendingFindOpens.set(item.id, opening);
      else pendingFindOpens.delete(item.id);
    }
    void opening.then((opened) => {
      if (opened && query && pendingFindOpens.get(item.id) === opening) {
        const target = item.searchLocation;
        publishNotesFindQuery({
          noteId: item.id, query, readFirst,
          ...(target?.kind === 'note' && target.query === query && { match: target.match }),
        });
      }
    }).catch((error) => {
      console.warn('[workbench:files] Failed to open workspace resource', error);
    }).finally(() => {
      if (pendingFindOpens.get(item.id) === opening) pendingFindOpens.delete(item.id);
    });
  }
  return windowId;
}
