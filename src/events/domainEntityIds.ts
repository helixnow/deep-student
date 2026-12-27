/**
 * 从 DSTU path（如 `/高考复习/note_abc`）取末段 resourceId。
 * R2-04：与 DOM `data-agent-entity="files:{id}"` / Finder 行 id 对齐。
 */
export function resourceIdFromDstuPath(path: unknown): string | null {
  if (typeof path !== 'string' || !path) return null;
  const segments = path.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  const last = segments[segments.length - 1]!;
  // 虚拟根（@trash 等）本身不是资源 id
  if (last.startsWith('@')) return null;
  return last;
}

/**
 * 统一收集域事件实体 id（camelCase entityIds 优先，兼容 snake_case / dstu 字段）。
 * R2-04：Rust→FE→agentFlash 全链命名一致入口。
 */
export function collectDomainEntityIds(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  const out = new Set<string>();
  const push = (id: unknown) => {
    if (typeof id === 'string' && id.length > 0) out.add(id);
  };

  for (const key of ['entityIds', 'entity_ids'] as const) {
    const arr = obj[key];
    if (Array.isArray(arr)) {
      for (const id of arr) push(id);
    }
  }
  if (out.size > 0) return [...out];

  for (const key of [
    'resourceId',
    'resource_id',
    'documentId',
    'document_id',
    'nodeId',
    'id',
  ] as const) {
    push(obj[key]);
  }
  if (out.size > 0) return [...out];

  const node = obj.node;
  if (node && typeof node === 'object') {
    const n = node as Record<string, unknown>;
    push(n.id);
    push(n.resourceId);
  }
  if (out.size > 0) return [...out];

  push(resourceIdFromDstuPath(obj.path));
  return [...out];
}
