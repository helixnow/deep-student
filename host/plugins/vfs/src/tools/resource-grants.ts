/** A resource may be reached through a directory or an individual mount.
 * Test every authority separately: a path can change without withdrawing the
 * resource. A later directory mount must not unlock unrelated neighbours. */
export interface ResourceGrant {
  readonly allowedFolderIds: ReadonlySet<string> | null;
  readonly mountedResourceIds: ReadonlySet<string>;
}

export function grantsAllow(
  grants: readonly ResourceGrant[], folders: readonly string[], resourceIds: readonly string[],
): boolean {
  return grants.every(grant => grant.allowedFolderIds === null
    || folders.some(id => grant.allowedFolderIds!.has(id))
    || resourceIds.some(id => grant.mountedResourceIds.has(id)));
}

export function folderIntersection(first: ReadonlySet<string> | null, second: ReadonlySet<string> | null) {
  if (first === null) return second;
  if (second === null) return first;
  return new Set([...first].filter(id => second.has(id)));
}
