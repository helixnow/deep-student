/** PRAGMA user_version shared by workspace, sync and backup readers. */
export const WORKSPACE_SCHEMA_VERSION = 2;

export class WorkspaceSchemaVersionError extends Error {}

export function assertWorkspaceSchemaVersion(version: number, label: string): void {
  if (!Number.isSafeInteger(version) || version < 0 || version > WORKSPACE_SCHEMA_VERSION) {
    throw new WorkspaceSchemaVersionError(
      `工作区数据库 ${label} 的 user_version=${version} 不兼容，当前支持 0–${WORKSPACE_SCHEMA_VERSION}。请升级应用后重试。`,
    );
  }
}

/** Reject an incompatible standalone file before SQLite can create WAL sidecars.
 * Never use this shortcut with a journal present. The opened database must still
 * be checked, since its effective version can differ from the main file header. */
export function assertWorkspaceHeaderCompatible(header: Uint8Array, label: string): void {
  if (header.byteLength < 64 || String.fromCharCode(...header.subarray(0, 16)) !== 'SQLite format 3\0') return;
  const version = new DataView(header.buffer, header.byteOffset, header.byteLength).getInt32(60, false);
  assertWorkspaceSchemaVersion(version, label);
}
