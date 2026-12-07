import {
  RENAME_SYNC_SOURCE_LIMIT,
  rewriteWikiLinkTargets,
  syncWikiLinksAfterNoteRename as syncSharedWikiLinksAfterNoteRename,
  type BacklinkSourceRow,
  type RewriteWikiLinkTargetsResult,
  type WikiLinkNoteReference,
  type WikilinkRenameSyncRequest,
  type WikilinkRenameSyncSummary,
} from '@/shared/notes/wikilinkRenameSync';
import { fetchBacklinksFromBackend } from './backlinksBackend';

export {
  RENAME_SYNC_SOURCE_LIMIT,
  rewriteWikiLinkTargets,
  type BacklinkSourceRow,
  type RewriteWikiLinkTargetsResult,
  type WikiLinkNoteReference,
  type WikilinkRenameSyncRequest,
  type WikilinkRenameSyncSummary,
};

export async function syncWikiLinksAfterNoteRename(
  request: WikilinkRenameSyncRequest,
): Promise<WikilinkRenameSyncSummary> {
  return syncSharedWikiLinksAfterNoteRename({
    ...request,
    fetchBacklinks: request.fetchBacklinks ?? fetchBacklinksFromBackend,
  });
}
