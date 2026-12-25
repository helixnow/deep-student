import type { StorageService } from '../../../../platform/storage/api.ts';
import type { CloudStorage } from '../../../sync-providers/api.ts';
import { changeLogTableExists } from '../../repository/change-log.ts';
import { readDeletionQueue } from '../../repository/deletion-queues.ts';
import { readRemoteInstanceId } from '../change-availability.ts';
import { fs } from '../local-runtime.ts';
import type { SyncPassOptions } from '../record-progress.ts';
import { pendingRowCount } from '../status.ts';
import { assertUploadReceiptTarget, cannotResume, hasUploadReceipts } from '../upload-recovery.ts';

const LAST_INSTANCE = 'internal.sync.last_instance';

/** The change logs and deletion queues are local to the data space, with no
 * per-instance acknowledgement. Never consume them for a different account. */
function hasPendingWork(local: StorageService): boolean {
  for (const name of ['vfs', 'chat_v2', 'llm_usage', 'mistakes'] as const) {
    const path = local.pathOf(name);
    if (!fs.existsSync(path)) continue;
    const db = local.openFile(path, { profile: 'plain' });
    try {
      if (changeLogTableExists(db) && pendingRowCount(db, name) > 0) return true;
      if (name === 'vfs' && (readDeletionQueue(db, 'asset').length || readDeletionQueue(db, 'blob').length)) return true;
      if (name === 'chat_v2' && readDeletionQueue(db, 'workspace').length) return true;
    } finally { local.close(db); }
  }
  return false;
}

/** A pull can retire pending edits. Check again after fetching its shards. */
export async function checkUnconfirmedUpload(cloud: CloudStorage, options: SyncPassOptions) {
  if (options.assertUploadTarget) options.assertUploadTarget(await readRemoteInstanceId(cloud));
}

/** Called only by a real sync under its target lease. Old installations can
 * prove a single prior instance from actual progress, never from clock order
 * or a settings preview. Multiple candidates remain ambiguous. */
export async function checkPendingTarget(cloud: CloudStorage, options: SyncPassOptions) {
  const { settings, localStorage } = options;
  const saved = settings?.get(LAST_INSTANCE);
  const previous = saved ? [saved] : options.openState().usedInstanceIds();
  // A first PUT can reach the server before the first progress marker.
  // Pin its verified instance for the entire pass, even after confirmation.
  const unconfirmed = hasUploadReceipts(localStorage, options.deviceId);
  const instance = previous.length || unconfirmed ? await readRemoteInstanceId(cloud) : null;
  if (unconfirmed) {
    assertUploadReceiptTarget(localStorage, options.deviceId, instance);
    options.assertUploadTarget = current => {
      if (current !== instance) cannotResume('待确认分片的云端实例已更换或丢失');
    };
  }
  const switching = previous.length > 1 || (previous.length === 1 && previous[0] !== instance);
  // An explicit snapshot cannot safely bypass this check. Pending entries
  // reread current bodies, so an edit after initialization could later be
  // sent back to the previous account even if its old log id was retained.
  const check = () => {
    if (switching && hasPendingWork(localStorage)) {
      throw new Error('[E_SYNC_PENDING_OTHER_ROOT] 本机仍有待同步的修改或删除，无法确认它们属于当前云目录。请先切回原云目录完成同步。若无法连接原目录，请先备份，再在独立数据空间恢复后迁移。');
    }
  };
  check();
  return {
    check,
    async remember() {
      const target = instance ?? await readRemoteInstanceId(cloud);
      if (target && target !== saved) settings?.save(LAST_INSTANCE, target);
    },
  };
}
