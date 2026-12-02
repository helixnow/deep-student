/**
 * DSTU / VFS organization tools.
 *
 * Read-only discovery remains in learning-resource. This skill owns resource
 * organization writes, trash lifecycle operations, favorites, and uploads.
 *
 * @see docs/design/Skills渐进披露架构设计.md
 */

import type { SkillDefinition } from '../types';

const DSTU_TOOL_NAMES = [
  'builtin-dstu_folder_create',
  'builtin-dstu_folder_rename',
  'builtin-dstu_rename',
  'builtin-dstu_move',
  'builtin-dstu_delete',
  'builtin-dstu_restore',
  'builtin-dstu_list_trash',
  'builtin-dstu_set_favorite',
  'builtin-dstu_purge',
  'builtin-dstu_upload_file',
  'builtin-dstu_import_directory',
] as const;

export const dstuToolsSkill: SkillDefinition = {
  id: 'dstu-tools',
  name: 'dstu-tools',
  description:
    'DSTU/VFS 学习资源组织写入能力组：创建和重命名文件夹、重命名或移动资源、软删除与回收站恢复、收藏、永久删除，以及把授权 runtime root 中的文件上传到资源库。浏览、筛选和读取资源时配合 learning-resource 技能使用。',
  version: '1.0.0',
  author: 'Deep Student',
  priority: 3,
  location: 'builtin',
  sourcePath: 'builtin://dstu-tools',
  isBuiltin: true,
  disableAutoInvoke: false,
  skillType: 'standalone',
  relatedSkills: ['learning-resource', 'attachment-tools'],
  content: `# DSTU / VFS 资源组织技能

本技能负责学习资源库的**写入与生命周期管理**。读取与定位目标前，加载
\`learning-resource\`，用 \`builtin-folder_list\` / \`builtin-resource_list\` /
\`builtin-resource_search\` 取得真实 ID 和 path；不要猜测路径或 ID。

## 完整读写工作流

1. \`load_skills(["learning-resource", "dstu-tools"])\`。
2. 用 \`builtin-folder_list\` 了解目录，用 \`builtin-resource_list\` 或
   \`builtin-resource_search\` 找到目标；保留返回的准确 \`id\` / \`path\`。
3. 按需创建文件夹，再重命名、移动、软删除或收藏资源。
4. 写入后重新调用只读列表工具核验最终位置、名称和收藏状态。
5. 删除后用 \`builtin-dstu_list_trash\` 核验；需要撤销时调用
   \`builtin-dstu_restore\`。

## 工具与敏感度

- \`builtin-dstu_folder_create\`：Medium，创建文件夹。
- \`builtin-dstu_folder_rename\`：Medium，按 folder_id 重命名文件夹。
- \`builtin-dstu_rename\`：Medium，按 DSTU path 重命名任意资源或文件夹。
- \`builtin-dstu_move\`：Medium，把资源或文件夹移动到目标文件夹。
- \`builtin-dstu_delete\`：Medium，软删除到回收站，可恢复。
- \`builtin-dstu_restore\`：Medium，从回收站恢复。
- \`builtin-dstu_list_trash\`：Low，只读列出回收站。
- \`builtin-dstu_set_favorite\`：Low，收藏或取消收藏。
- \`builtin-dstu_purge\`：High，永久删除且不可恢复。
- \`builtin-dstu_upload_file\`：Medium，从会话授权的 runtime root 上传。
- \`builtin-dstu_import_directory\`：inspect 为 Low（只读预览目录结构、文件大小与分类），import 为 Medium（保持子目录结构流式导入笔记、思维导图、教材、文档与音视频，跳过符号链接与特殊文件，并校验去重资源在目标文件夹中的挂载落位）。

## 确认规则（必须遵守）

- 一项任务将软删除**超过 5 项**资源或文件夹时，先加载 \`ask-user\`，用
  \`builtin-ask_user\` 列出数量与目标范围并取得明确确认；确认前不得开始删除。
- \`builtin-dstu_purge\` 是不可恢复的 High 操作。**每次调用前都必须**加载
  \`ask-user\` 并用 \`builtin-ask_user\` 列明将永久删除的准确目标；只有用户明确
  确认后才能调用。后端审批不能替代这一步，也不得把旧确认复用于新目标。
- 能软删除时优先 \`builtin-dstu_delete\`，不得用 purge 代替普通清理。

## 上传来源

- 对话附件：先加载 \`attachment-tools\`。若上下文已有 \`<attachment_metadata>\`，直接把
  其中的 \`rootId\` / \`relativePath\` 交给 \`builtin-dstu_upload_file\`，不要再 stage。
  历史附件先 \`builtin-attachment_list\` 再 \`builtin-attachment_stage\`，然后把返回的
  \`root_id\` 与 \`relative_path\` 原样传入。\`attachment_stage\` 不是列表工具。
- 其他本地文件必须先经安全后端映射为当前会话授权的 runtime root；不得传绝对路径。
- \`folder_id\` 省略时上传到资源库默认文件夹；\`name\` / \`mime_type\` 省略时由
  源文件推断。成功返回资源 ID、DSTU path、名称、大小、MIME、目标文件夹和去重状态。
`,
  allowedTools: [...DSTU_TOOL_NAMES],
  embeddedTools: [
    {
      name: 'builtin-dstu_folder_create',
      description:
        '创建资源库文件夹（Medium）。parent_id 省略时建在根目录。返回 folder 与 node（id/path 供后续操作）。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 255, description: '文件夹名称' },
          parent_id: { type: 'string', minLength: 1, description: '父文件夹 ID；省略=根目录' },
          icon: { type: 'string', maxLength: 100, description: '图标标识' },
          color: { type: 'string', maxLength: 100, description: '颜色值' },
        },
        required: ['title'],
      },
    },
    {
      name: 'builtin-dstu_folder_rename',
      description:
        '按文件夹 ID 重命名文件夹（Medium，不移动位置）。返回更新后的 node（id/name/path）。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          folder_id: { type: 'string', minLength: 1, description: 'folder_list 返回的文件夹 ID' },
          title: { type: 'string', minLength: 1, maxLength: 255, description: '新名称' },
        },
        required: ['folder_id', 'title'],
      },
    },
    {
      name: 'builtin-dstu_rename',
      description:
        '按准确 DSTU path 重命名资源或文件夹（Medium）。返回重命名后的 node（id/type/name/path）。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', minLength: 1, description: '只读资源工具返回的准确 DSTU path' },
          new_name: { type: 'string', minLength: 1, maxLength: 255, description: '新名称' },
        },
        required: ['path', 'new_name'],
      },
    },
    {
      name: 'builtin-dstu_move',
      description:
        '移动资源或文件夹（Medium）。src=目标准确 DSTU path；dst=目标文件夹 path，根目录 "/"。返回移动后的 node。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          src: { type: 'string', minLength: 1, description: '待移动目标的准确 DSTU path' },
          dst: { type: 'string', minLength: 1, description: '目标文件夹 DSTU path；根目录 "/"' },
        },
        required: ['src', 'dst'],
      },
    },
    {
      name: 'builtin-dstu_delete',
      description:
        '软删除资源或文件夹到回收站（Medium，可恢复）。一项任务累计删除超过 5 项前必须先用 builtin-ask_user 确认。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', minLength: 1, description: '待移入回收站的准确 DSTU path' },
        },
        required: ['path'],
      },
    },
    {
      name: 'builtin-dstu_restore',
      description:
        '从回收站恢复资源或文件夹（Medium）。path 须来自 dstu_list_trash；返回恢复后的 node。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', minLength: 1, description: 'list_trash 返回的准确 DSTU path' },
        },
        required: ['path'],
      },
    },
    {
      name: 'builtin-dstu_list_trash',
      description:
        '只读列出回收站（Low，按删除时间排列）。每项含 id/type/name/path；返回 count/has_more/next_offset 供分页与 restore/purge 使用。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 20, default: 20, description: '返回数量' },
          offset: { type: 'integer', minimum: 0, default: 0, description: '分页偏移' },
        },
      },
    },
    {
      name: 'builtin-dstu_set_favorite',
      description:
        '设置资源或文件夹收藏状态（Low）。返回最终 favorite 状态。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', minLength: 1, description: '资源或文件夹的准确 DSTU path' },
          favorite: { type: 'boolean', description: 'true 收藏，false 取消' },
        },
        required: ['path', 'favorite'],
      },
    },
    {
      name: 'builtin-dstu_purge',
      description:
        '永久删除回收站目标（High，不可恢复）。每次调用前必须用 builtin-ask_user 列明准确 path 并取得明确确认。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', minLength: 1, description: 'list_trash 返回且已确认永久删除的准确 DSTU path' },
        },
        required: ['path'],
      },
    },
    {
      name: 'builtin-dstu_upload_file',
      description:
        '把会话授权 runtime root 中的文件上传到资源库（Medium）。必须传映射返回的 root_id+relative_path，不接受绝对本地路径。返回 resource_id、path、is_new 等。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          root_id: { type: 'string', minLength: 1, description: '会话授权的 runtime root ID' },
          relative_path: { type: 'string', minLength: 1, description: 'root 内相对路径；禁止绝对路径和 ..' },
          folder_id: { type: 'string', minLength: 1, description: '目标文件夹 ID；省略用默认' },
          name: { type: 'string', minLength: 1, maxLength: 255, description: '显示名称；省略取源文件名' },
          mime_type: { type: 'string', minLength: 1, maxLength: 255, description: 'MIME 类型；省略按扩展名推断' },
        },
        required: ['root_id', 'relative_path'],
      },
    },
    {
      name: 'builtin-dstu_import_directory',
      description:
        '检查或导入会话授权 runtime root 下的文件夹（inspect=Low 只读预览，import=Medium 写入资源库）。自动跳过符号链接与特殊文件，保持目录树结构，流式导入大体积音视频并校验去重落位。返回 summary 汇总、root_folder_id 与分页 entries 回执。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          root_id: { type: 'string', minLength: 1, description: '会话授权的 runtime root ID（如先调用 builtin-runtime_root_request 获取）' },
          relative_path: { type: 'string', minLength: 1, description: 'root 内相对子目录路径；省略或 "." 表示整个 root' },
          mode: { type: 'string', enum: ['inspect', 'import'], description: 'inspect 只读检查目录清单；import 执行入库' },
          folder_id: { type: 'string', minLength: 1, description: '目标资源库文件夹 ID；省略时使用当前学习空间根目录' },
          create_subfolder: { type: 'boolean', description: '是否在目标文件夹下新建同名子文件夹（省略时按目标目录自动判断）' },
          subfolder_title: { type: 'string', minLength: 1, maxLength: 200, description: '新建根子文件夹时的自定义标题' },
          limit: { type: 'integer', minimum: 1, maximum: 500, description: '检查时每页最多返回的条目数，默认 100。导入时每次最多处理的条目数，默认 12。' },
          offset: { type: 'integer', minimum: 0, default: 0, description: '首批为 0。继续导入时使用上次回执中的 next_offset，并保留原目标参数。' },
        },
        required: ['root_id', 'mode'],
      },
    },
  ],
};
