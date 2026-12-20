import { Slot } from '../../kernel/api.ts';
import type { NotesLocalRuntime } from '../../plugins/notes/src/local-runtime.ts';
import { createHasherSync } from '../crypto/sync.ts';
import type { NoteAssetRetention, PreparedDeletionIntent, SqlExecutor } from '../storage/api.ts';
import { deletionJournalRepository } from '../storage/deletion-journal-owner.ts';
import type { FilesService } from '../files/api.ts';

interface NoteAssetStorage {
  vfs(): SqlExecutor;
  read(path: string): Uint8Array | undefined;
  /** Hide the file immediately, then serialize the disk change after previous OPFS writes. */
  enqueue(path: string, apply: (files: FilesService) => Promise<boolean>): Promise<void>;
}

/** The notes owner provides the same journal and retention queries as desktop. Only the
 * filesystem step is asynchronous here. Until it succeeds the operation stays prepared
 * and cannot be published as a deletion to another device. */
export function mobileNoteAssetDeletions(storage: NoteAssetStorage): Pick<NotesLocalRuntime,
  'deleteAssetWithJournal' | 'prepareAssetDeletion' | 'finishAssetDeletion'
  | 'recoverAssetDeletions' | 'registerNoteAssetRetention'> {
  const retention = new Slot<NoteAssetRetention>();
  const pending = new Set<string>();

  function target(activeDir: string, key: string, relative: string): string {
    if (key !== `active/${relative}` || !relative.startsWith('notes_assets/')
      || /[\\\0]/.test(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error(`无效的笔记资产路径: ${relative}`);
    }
    return `${activeDir}/${relative}`;
  }

  function prepare(conn: SqlExecutor, activeDir: string, key: string, localPath: string): PreparedDeletionIntent {
    const path = target(activeDir, key, localPath);
    if (retention.get()?.assetIsReferenced(conn, localPath)) {
      throw new Error(`笔记资产仍被当前笔记、回收站或历史版本引用: ${localPath}`);
    }
    const bytes = storage.read(path);
    const prepared = deletionJournalRepository().insertPreparedIntent(conn, {
      operationId: globalThis.crypto.randomUUID(), targetKind: 'asset', entityKey: key, localPath,
      expectedHash: bytes ? createHasherSync('SHA-256').update(bytes).digestHex() : null,
      size: bytes ? BigInt(bytes.byteLength) : null,
    });
    if (!prepared) throw new Error('无法记录笔记资产删除意图');
    return prepared;
  }

  function finish(conn: SqlExecutor, activeDir: string, intent: PreparedDeletionIntent): void {
    const id = intent.operation_id;
    if (pending.has(id)) return;
    const path = target(activeDir, intent.entity_key, intent.local_path);
    const journal = deletionJournalRepository();
    if (retention.get()?.assetIsReferenced(conn, intent.local_path)) {
      journal.cancelRetainedIntent(conn, id);
      return;
    }
    const operation = storage.enqueue(path, async files => {
      const exists = await files.exists(path);
      if (exists) {
        const hash = createHasherSync('SHA-256');
        const reader = (await files.openRead(path)).getReader();
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            hash.update(next.value);
          }
        } finally { reader.releaseLock(); }
        if (hash.digestHex() !== intent.expected_hash) {
          journal.cancelConflictIntent(storage.vfs(), id, 'file content changed after prepare');
          return false;
        }
      }
      // The caller's transaction may have ended while OPFS was busy. Recheck both
      // retention and the current handle before making any durable change.
      const current = storage.vfs();
      if (retention.get()?.assetIsReferenced(current, intent.local_path)) {
        journal.cancelRetainedIntent(current, id);
        return false;
      }
      if (exists) await files.rm(path);
      if (!journal.markReady(storage.vfs(), 'asset', {
        ...intent, size: intent.size == null ? null : BigInt(intent.size),
      })) throw new Error('无法发布笔记资产删除意图');
      return true;
    });
    pending.add(id);
    const complete = () => pending.delete(id);
    void operation.then(complete, complete);
  }

  return {
    registerNoteAssetRetention: guard => retention.provide(guard),
    prepareAssetDeletion: prepare,
    finishAssetDeletion: finish,
    deleteAssetWithJournal(activeDir, key, localPath) {
      if (!storage.read(target(activeDir, key, localPath))) return false;
      const conn = storage.vfs();
      finish(conn, activeDir, prepare(conn, activeDir, key, localPath));
      return true;
    },
    recoverAssetDeletions(activeDir) {
      const conn = storage.vfs();
      const intents = deletionJournalRepository().listPreparedIntents(conn, 'asset');
      for (const intent of intents) {
        if (intent.entity_key.startsWith('active/notes_assets/')) finish(conn, activeDir, intent);
      }
      return intents.filter(intent => pending.has(intent.operation_id)).length;
    },
  };
}
