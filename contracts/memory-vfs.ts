/**
 * 判断名称是否为记忆/VFS 内部系统保留节点（如 `__memory_hard_rules__`、`__learner_profile__`、
 * `__user_profile__`、`__system__`、`__cat_path:...__`）。
 * 正常用户文件（如 `__init__.py`、空草稿名 `""`、普通笔记名）返回 false。
 */
export function isInternalMemoryVfsName(rawName: string | null | undefined): boolean {
  if (!rawName) return false;
  const cleaned = rawName
    .trim()
    .replace(/^#{1,6}\s+/, '')
    .trim()
    .replace(/\.(?:md|markdown)$/i, '')
    .trim();
  return /^__.+__$/.test(cleaned);
}

/**
 * 判断 VFS 节点（文件/笔记/文件夹/回收站项）是否为内部系统保留节点：
 * 节点自身名称匹配 `__*__`，或其路径段中包含 `__*__`（如 `/记忆/__system__/...`）。
 */
export function isInternalMemoryVfsNode(node: {
  name?: string | null;
  path?: string | null;
}): boolean {
  if (isInternalMemoryVfsName(node.name)) return true;
  if (!node.path) return false;
  const segments = node.path.split('/').map((seg) => seg.trim()).filter(Boolean);
  return segments.some((seg) => isInternalMemoryVfsName(seg));
}
