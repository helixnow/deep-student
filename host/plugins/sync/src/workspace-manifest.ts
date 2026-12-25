/** sync/mod.rs:10242-10255,11074-11154. */
import type { CloudStorage } from '../../sync-providers/api.ts';
import { adaptTombstoneStorage, type WorkspaceTombstoneEntry } from '../../sync-support/api.ts';
import type { StorageService } from '../../../platform/storage/api.ts';
import { deletedWorkspaceIds } from '../repository/workspace-files.ts';
import type { AsyncWorkspaceTombstones } from './tombstone-needs.ts';
import { parseWorkspaceManifest, type WorkspaceEntry } from './file-manifest.ts';
import { mergeFileManifests, unsyncedTimestampAfter as timestampAfter, type FileManifest } from './unsynced-classification.ts';
import { stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { SyncError } from './errors.ts';
import { validateRemoteFormat, type ValidateRemoteFormatOptions } from './remote-format.ts';
import { putAndReread } from './manifest-upload.ts';
import { compareUtf8, encodeUtf8 } from '../../../platform/util/portable.ts';

export const WORKSPACE_MANIFEST_PREFIX = 'data_governance/file_manifests/workspaces';
export const WORKSPACE_OBJECT_PREFIX = 'data_governance/workspaces';
export type WorkspaceManifest = FileManifest<WorkspaceEntry>;
export interface WorkspaceManifestOptions extends ValidateRemoteFormatOptions {
  tombstones: AsyncWorkspaceTombstones;
  localStorage?: StorageService;
}
export type WorkspaceDeletions = Map<string, { id: string; entry: WorkspaceTombstoneEntry }>;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export const compareFileText = (a: string, b: string) => compareUtf8(a, b);
export { timestampAfter };

export async function publishWorkspaceManifest(
  storage: CloudStorage, manifest: WorkspaceManifest, options: ValidateRemoteFormatOptions, checkSources?: () => Promise<void>,
): Promise<void> {
  await validateRemoteFormat(storage, true, options);
  let json;
  try {
    const entries: Record<string, DbJson> = Object.fromEntries([...manifest.entries].map(([id, entry]) => [
      id, Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== null)),
    ]));
    json = encodeUtf8(stringifyJsonLossless({ entries, updated_at: manifest.updated_at }));
  } catch (error) { throw new SyncError(`Database error: 序列化工作区清单失败: ${message(error)}`); }
  const bytes = await options.codec.encode(json);
  if (checkSources) await checkSources();
  await putAndReread(storage, `${WORKSPACE_MANIFEST_PREFIX}/${globalThis.crypto.randomUUID()}.json`, bytes, '文件级工作区清单');
  // A completed PUT is durable. Leave new local writes pending for the next
  // pass, without acknowledging the deletion cursor for this one.
  try { if (checkSources) await checkSources(); }
  catch (error) { throw new SyncError(`工作区清单已写入，但无法确认本地文件，请重新同步: ${message(error)}`); }
}

export async function downloadWorkspacesManifest(
  storage: CloudStorage, options: WorkspaceManifestOptions, previous?: Map<string, WorkspaceEntry>,
  resolved?: WorkspaceDeletions,
): Promise<WorkspaceManifest> {
  const manifests: WorkspaceManifest[] = [];
  let legacy;
  try { legacy = await storage.get('data_governance/workspaces_manifest.json'); }
  catch (error) { throw new SyncError(`Network error: 获取旧工作区清单失败: ${message(error)}`); }
  if (legacy !== null) {
    const decoded = await options.codec.decode(legacy);
    try { manifests.push(parseWorkspaceManifest(decoded)); }
    catch (error) { throw new SyncError(`Database error: 解析旧工作区清单失败: ${message(error)}`); }
  }
  let list;
  try { list = await storage.listOutcome(WORKSPACE_MANIFEST_PREFIX); }
  catch (error) { throw new SyncError(`Network error: 列举工作区清单失败: ${message(error)}`); }
  if (list.truncated) throw new SyncError('Network error: 工作区清单列表被截断，无法安全合并');
  for (const file of list.files) {
    if (!file.key.endsWith('.json')) continue;
    let bytes;
    try { bytes = await storage.get(file.key); }
    catch (error) { throw new SyncError(`Network error: 读取工作区清单 ${file.key} 失败: ${message(error)}`); }
    if (bytes === null) throw new SyncError(`Network error: 已列举的工作区清单消失: ${file.key}`);
    const decoded = await options.codec.decode(bytes);
    try { manifests.push(parseWorkspaceManifest(decoded)); }
    catch (error) { throw new SyncError(`Database error: 解析工作区清单 ${file.key} 失败: ${message(error)}`); }
  }
  const tombstones = await options.tombstones.downloadWorkspaceTombstones(adaptTombstoneStorage(storage), options.codec);
  const deletions: Record<string, WorkspaceTombstoneEntry> = Object.create(null);
  const raw = Object.entries(tombstones.entries);
  if (raw.length) {
    const removed = deletedWorkspaceIds(options.localStorage);
    const names = new Set(manifests.flatMap(manifest => [...manifest.entries.keys()]));
    for (const [key, entry] of raw) {
      const logical = key.startsWith('ws_') ? key.slice(3) : key;
      const legacy = `ws_${key}`;
      if (names.has(key) && names.has(legacy) && !removed.has(logical) && !removed.has(key)) {
        throw new SyncError(`Database error: 无法确认工作区删除记录的归属，已保留两个工作区: ${key}`);
      }
      const id = removed.has(key) && !removed.has(logical) ? legacy : key;
      resolved?.set(key, { id, entry });
      if (!deletions[id] || timestampAfter(entry.deleted_at, deletions[id]!.deleted_at)) deletions[id] = entry;
    }
  }
  return mergeFileManifests(manifests, (entry, current) =>
    entry.revision > current.revision || (entry.revision === current.revision && compareFileText(entry.sha256, current.sha256) > 0),
  deletions, previous);
}
