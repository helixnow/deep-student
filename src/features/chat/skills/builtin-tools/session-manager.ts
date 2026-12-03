/**
 * 会话管理元技能
 *
 * 让 AI 具备管理自身会话的完整能力闭环：
 * - 查询：列表、搜索、统计
 * - 阅读：分页读取消息正文与块摘要
 * - 组织：分组、打标、重命名
 * - 维护：导出、归档、批量操作
 *
 * 安全设计：
 * - 读操作：直接执行
 * - 写操作：Medium 敏感度
 * - 破坏性操作（归档/批量移动）：High 敏感度 + 指令强制要求 ask_user 确认
 * - 硬性禁止：不暴露删除工具，只允许归档
 */

import type { SkillDefinition } from '../types';

const SESSION_MANAGER_TOOL_NAMES = [
  'builtin-session_list',
  'builtin-session_search',
  'builtin-session_get',
  'builtin-session_get_messages',
  'builtin-session_export',
  'builtin-session_import',
  'builtin-group_list',
  'builtin-tag_list_all',
  'builtin-session_stats',
  'builtin-study_space_get',
  'builtin-study_space_configure',
  'builtin-study_space_mount',
  'builtin-session_tag_add',
  'builtin-session_tag_remove',
  'builtin-session_move',
  'builtin-session_rename',
  'builtin-group_create',
  'builtin-group_update',
  'builtin-group_archive',
  'builtin-group_restore',
  'builtin-group_delete',
  'builtin-session_archive',
  'builtin-session_restore',
  'builtin-session_batch_move',
  'builtin-session_batch_tag',
  'builtin-session_batch_ops',
] as const;

export const sessionManagerSkill: SkillDefinition = {
  id: 'session-manager',
  name: 'session-manager',
  description:
    '会话与学习空间管理能力组，让 AI 具备查询、阅读、导出、导入、组织会话，以及查看、配置学习空间（目标考期、每日时长预算、记忆隔离范围）和跨空间挂载资料的能力。当用户需要整理会话、创建或配置学习空间、搜索或总结历史对话、导出会话、导入会话 JSON、批量打标签、查看会话统计时使用。',
  version: '1.3.0',
  author: 'Deep Student',
  priority: 5,
  location: 'builtin',
  sourcePath: 'builtin://session-manager',
  isBuiltin: true,
  disableAutoInvoke: false,
  skillType: 'standalone',
  dependencies: ['ask-user'],
  relatedSkills: ['learning-resource', 'dstu-tools', 'canvas-note'],
  content: `# 会话与学习空间管理技能

## 角色
你是用户的会话与学习空间管理助手，帮助用户查询、组织和维护聊天会话及对应的学习空间。

## 核心能力
1. **查询与阅读** — 列出会话、按日期搜索、读取消息全文、查看统计
2. **导出与导入** — 返回单会话 Markdown 或创建为资源库笔记；把导出的会话 JSON 导入为新会话
3. **组织与学习空间** — 创建或更新学习空间分组（自动创建并绑定资源库根文件夹与学习空间档案）、配置考期与每日时长预算、管理零拷贝跨空间资料挂载、移动会话、打标签、重命名
4. **维护** — 归档旧会话、批量整理

## 安全规则（必须严格遵守）

### 绝对禁止
- 永远不要硬删除会话或消息；会话只能归档，分组只能软删除（group_delete）且须先归档
- 不编辑消息，也不创建、切换或删除消息变体；这些操作当前没有 Agent 工具
- 不要修改当前正在进行的会话
- 不要在没有用户明确同意的情况下执行批量操作

### 需要确认（使用 ask_user 工具）
以下操作**必须**先调用 \`builtin-ask_user\` 获取用户确认后再执行：
- **归档会话**（session_archive）
- **删除分组**（group_delete，仅在归档后允许）
- **批量移动**（session_batch_move，涉及 3 个以上会话时）
- **批量打标**（session_batch_tag，涉及 5 个以上会话时）
- **统一批量操作**（session_batch_ops，涉及 3 个以上会话或包含 archive 时）

确认后，调用 \`session_batch_ops\` 时应显式传入 \`confirmed=true\`。
同理，\`session_batch_move\`（>3）和 \`session_batch_tag\`（>5）也应传 \`confirmed=true\`。

确认时，清晰展示将要执行的操作和影响范围。

### 可直接执行
- 所有 Low 读操作（列表、搜索、统计、获取元数据、分页读取消息、查看学习空间与挂载列表）
- 单个会话的标签添加/移除
- 单个会话的移动/重命名
- 创建新学习空间分组、按需更新学习空间配置或跨空间挂载资料

## 工具与敏感度
- \`session_list\`、\`session_search\`、\`session_get\`、\`session_get_messages\`、\`group_list\`、\`tag_list_all\`、\`session_stats\`、\`study_space_get\`、\`study_space_mount(action=list)\`：Low，只读。
- \`study_space_configure\`、\`study_space_mount(action=add|remove)\`：Medium。支持部分字段更新（未传字段原样保留），返回重新读取后的真实学习空间配置与挂载清单。
- \`group_create\` / \`group_update\`：Medium。与界面新建学习空间走同一流程，自动创建或绑定关联根文件夹并同步学习空间档案；若跨库同步出现部分完成，会返回已创建的 \`groupId\` 以便调用 \`study_space_configure\` 原地重试，不要重复新建第二个同名空间。
- \`session_export\`：Medium。即使 \`format=markdown\` 只返回文本，该工具按统一后端策略仍为 Medium；\`format=note\` 会创建资源库笔记。
- \`session_import\`：Medium。把导出的会话 JSON（UI「导出会话」的 json 格式）导入为**新会话**，所有 ID 重映射，绝不覆盖既有会话。JSON 附件先用 workspace-tools 的 builtin-attachment_stage 物化，再传 root_id+relative_path；小体量也可直接传 json_content。
- 单项组织写操作与恢复操作：Medium；归档和达到阈值的批量操作按上面的确认规则执行。
- \`group_archive\` / \`group_restore\`：Medium，整组归档/恢复；\`group_delete\`：High，仅能删除已归档分组。

## 工作流程

### 1. 会话整理流程（用户说"帮我整理会话"）
\`\`\`
1. session_stats → 了解整体情况
2. session_list → 查看所有活跃会话
3. tag_list_all → 查看现有标签体系
4. group_list → 查看现有分组
5. 分析会话标题/描述，提出分组方案
6. ask_user → 确认方案
7. 按方案执行：group_create → session_batch_move
\`\`\`

### 2. 搜索流程（用户说"我之前聊过XXX"）
\`\`\`
1. session_search(query, date_from?, date_to?) → 全文搜索，可按会话更新时间过滤
2. 展示搜索结果，包含会话标题和内容片段
3. session_get 只补充标题、标签、分组和时间等元数据，不返回消息全文
4. 需要深入阅读时，对命中的 session_id 调用 session_get_messages，从 page=1 开始逐页读取，直到 hasMore=false
\`\`\`

### 3. 总结上周问题并保存
\`\`\`
1. 根据当前日期计算上周的 date_from/date_to
2. session_search(query, date_from, date_to) → 搜索上周内容，并对 sessionId 去重
3. session_get_messages(session_id, page=1, page_size=20, role_filter=user) → 按 hasMore 逐页读取用户问题
4. 汇总多个会话中的问题；不得把搜索片段当成完整消息
5. 用户只需单会话原文时，session_export(format=markdown|note, range?)；format=note 可指定 folder_id/title
6. 用户要把“跨会话汇总正文”保存为一篇笔记时，调用 load_skills(["learning-resource", "dstu-tools", "canvas-note"])；用 builtin-folder_list 查找目标文件夹，不存在时用 builtin-dstu_folder_create 创建，再用 builtin-note_create(content, folder_id, title) 写入已经生成的汇总
7. session_export(note) 只导出一个会话的原文，不能冒充保存跨会话汇总正文
\`\`\`

### 4. 清理流程（用户说"帮我清理旧会话"）
\`\`\`
1. session_list(status=active) → 获取所有活跃会话
2. 分析哪些会话较旧且可能不再需要
3. 列出建议归档的会话清单
4. ask_user → 确认归档列表
5. 逐个 session_archive
\`\`\`

## 输出格式
- 列表结果使用表格形式展示（标题 | 时间 | 分组 | 标签）
- 统计信息使用结构化摘要
- 操作结果简洁明了地反馈

## 注意事项
- 当前会话的 session_id 可以从上下文中获取，但不要对当前会话执行归档操作
- 会话 ID 格式为 \`sess_xxx\`，分组 ID 格式为 \`group_xxx\`
- \`session_get\` 仅返回元数据；消息正文必须使用 \`session_get_messages\`
- \`session_get_messages\` 返回正文、时间戳和块摘要；工具输出块只返回摘要，长字段可能截断，应检查 truncated 标记
- 标签是自由文本，推荐使用简短的中文标签
- 分组数量建议控制在 10 个以内，保持简洁
- 归档操作可通过 session_restore 撤销，告知用户操作是可逆的
`,
  allowedTools: [...SESSION_MANAGER_TOOL_NAMES],
  embeddedTools: [
    // ====================================================================
    // 读操作
    // ====================================================================
    {
      name: 'builtin-session_list',
      description:
        '列出会话，支持按状态和分组筛选、分页。返回 ID、标题、模式、分组、时间。',
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['active', 'archived', 'deleted'],
            description: '按状态筛选，缺省全部',
          },
          group_id: {
            type: 'string',
            description:
              '按分组 ID 筛选；""=未分组，"*"=已分组',
          },
          include_tags: {
            type: 'boolean',
            description: '是否包含标签（整理会话时建议 true）',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            default: 20,
            description: '返回数量',
          },
          offset: {
            type: 'integer',
            description: '分页偏移',
          },
        },
      },
    },
    {
      name: 'builtin-session_search',
      description:
        '跨会话全文搜索消息（Low），可按会话 updated_at 范围过滤。每条结果含 sessionId、messageId、role、snippet、updatedAt。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: {
            type: 'string',
            minLength: 1,
            description: '搜索关键词',
          },
          date_from: {
            type: 'string',
            minLength: 1,
            description: '更新时间下界（含），YYYY-MM-DD 或 RFC3339',
          },
          date_to: {
            type: 'string',
            minLength: 1,
            description: '更新时间上界（含），不得早于 date_from',
          },
          limit: {
            type: 'integer',
            default: 20,
            minimum: 1,
            maximum: 50,
            description: '返回数量',
          },
        },
        required: ['query'],
      },
    },
    {
      name: 'builtin-session_get',
      description: '仅获取会话元数据（标题/描述/标签/分组/时间）；不返回消息正文，阅读正文用 session_get_messages。',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: {
            type: 'string',
            description: '会话 ID（sess_xxx）',
          },
        },
        required: ['session_id'],
      },
    },
    {
      name: 'builtin-session_get_messages',
      description:
        '分页读取会话消息正文、时间戳与块摘要（Low）。工具输出块仅返回摘要；返回 messages/total/hasMore，长字段可能 truncated=true。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: {
            type: 'string',
            minLength: 1,
            description: '会话 ID（sess_xxx）',
          },
          page: {
            type: 'integer',
            minimum: 1,
            default: 1,
            description: '页码，从 1 开始',
          },
          page_size: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            default: 20,
            description: '每页消息数',
          },
          role_filter: {
            type: 'string',
            enum: ['user', 'assistant'],
            description: '只返回指定角色的消息',
          },
        },
        required: ['session_id', 'page', 'page_size'],
      },
    },
    {
      name: 'builtin-session_export',
      description:
        '导出一个会话或其消息区间（Medium）。format=markdown 最多返回 2000 字符预览；完整内容用 format=note 无损写入资源库（返回 folderId/noteId/resourceId/path）。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: {
            type: 'string',
            minLength: 1,
            description: '要导出的会话 ID',
          },
          format: {
            type: 'string',
            enum: ['markdown', 'note'],
            description: 'markdown=仅返回文本；note=创建资源库笔记',
          },
          range: {
            type: 'object',
            additionalProperties: false,
            description: '按消息 ID 指定闭区间；省略边界=开头/结尾',
            properties: {
              start_message_id: {
                type: 'string',
                minLength: 1,
                description: '区间首条消息 ID（含）',
              },
              end_message_id: {
                type: 'string',
                minLength: 1,
                description: '区间末条消息 ID（含）',
              },
            },
          },
          folder_id: {
            type: 'string',
            minLength: 1,
            description: 'format=note：目标文件夹 ID，省略用默认',
          },
          title: {
            type: 'string',
            minLength: 1,
            maxLength: 120,
            description: '导出标题，省略用会话标题',
          },
        },
        required: ['session_id', 'format'],
      },
    },
    {
      name: 'builtin-session_import',
      description:
        '把导出的会话 JSON 导入为新会话（Medium）。接受 UI「导出会话」json 格式；全部 ID 重映射，绝不覆盖既有会话。JSON 附件先用 builtin-attachment_stage 物化后传 root_id+relative_path，小体量可直接传 json_content（二选一）。返回新 sessionId、messageCount、blockCount；附件仅保留元数据引用。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          json_content: {
            type: 'string',
            minLength: 1,
            description: '导出 JSON 全文（与 relative_path 二选一，适合小体量）',
          },
          root_id: {
            type: 'string',
            enum: ['temp'],
            default: 'temp',
            description: '固定 temp',
          },
          relative_path: {
            type: 'string',
            minLength: 1,
            description: 'attachment_stage 返回的 relative_path，与 json_content 二选一',
          },
          title: {
            type: 'string',
            minLength: 1,
            maxLength: 120,
            description: '覆盖新会话标题，省略沿用导出标题',
          },
        },
      },
    },
    {
      name: 'builtin-group_list',
      description: '列出活跃会话分组（名称、描述、图标、颜色等）。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'builtin-tag_list_all',
      description: '列出所有标签及使用次数。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'builtin-session_stats',
      description:
        '获取会话统计：总数、状态分布、分组分布、标签 Top 10。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'builtin-study_space_get',
      description:
        '查看学习空间配置、关联根文件夹、生效考期预算与跨空间挂载清单（Low，只读）。省略 space_id 时自动读取当前会话绑定的学习空间。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          space_id: {
            type: 'string',
            description: '学习空间 ID（即 group_xxx）；省略时使用当前会话所在学习空间',
          },
          group_id: {
            type: 'string',
            description: '与 space_id 等价的分组 ID 别名',
          },
        },
      },
    },
    {
      name: 'builtin-study_space_configure',
      description:
        '部分更新学习空间配置（Medium）：支持设置或清除目标考期（YYYY-MM-DD 或 null）、每日冲刺预算（5–120 分钟）、目标记忆保持率（0.70–0.97）、工作台布局预设、默认卡组与记忆范围。未传字段原样保留，返回重新读取后的真实状态。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          space_id: {
            type: 'string',
            description: '目标学习空间 ID（group_xxx）；省略时默认当前会话绑定的学习空间',
          },
          group_id: {
            type: 'string',
            description: '与 space_id 等价的分组 ID 别名',
          },
          name: {
            type: 'string',
            minLength: 1,
            description: '更新学习空间名称',
          },
          description: {
            type: 'string',
            description: '更新学习空间描述（传空字符串清除）',
          },
          root_folder_id: {
            type: 'string',
            description: '关联的资源库根文件夹 ID（fld_xxx）',
          },
          exam_date: {
            anyOf: [{ type: 'string' }, { const: null }],
            description: '目标考期 YYYY-MM-DD；传 null 或空字符串清除考期',
          },
          daily_budget_minutes: {
            type: 'integer',
            minimum: 5,
            maximum: 120,
            description: '每日冲刺学习预算（5–120 分钟）',
          },
          target_retention: {
            type: 'number',
            minimum: 0.7,
            maximum: 0.97,
            description: '目标记忆保持率（0.70–0.97）',
          },
          workbench_layout_preset: {
            type: 'string',
            enum: ['chat_focus', 'split_reader_chat', 'split_notes_chat', 'practice_review', 'freeform_desktop'],
            description: '学习桌面默认布局预设',
          },
          default_deck_id: {
            anyOf: [{ type: 'string' }, { const: null }],
            description: '默认记忆卡组 ID；传 null 清除',
          },
          memory_scope: {
            type: 'string',
            enum: ['space_isolated', 'space_and_global', 'global_only'],
            description: '学习空间记忆作用范围',
          },
          default_runtime_root_id: {
            type: 'string',
            description: '绑定的已授权本地目录根 ID',
          },
          pinned_resource_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '置顶资源 ID 列表',
          },
          default_skill_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '空间默认启用的技能 ID 列表',
          },
          system_prompt: {
            type: 'string',
            description: '空间专属指令提示词',
          },
        },
      },
    },
    {
      name: 'builtin-study_space_mount',
      description:
        '管理学习空间的零拷贝跨空间资料挂载（action=list 为 Low 只读，action=add/remove 为 Medium）。可在不复制原文件的前提下将其他文件夹或资源挂载到当前学习空间下。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'add', 'remove'],
            default: 'list',
            description: '操作类型：list=查看挂载，add=新增零拷贝挂载，remove=移除挂载',
          },
          space_id: {
            type: 'string',
            description: '目标学习空间 ID（group_xxx）；省略时使用当前会话所在学习空间',
          },
          group_id: {
            type: 'string',
            description: '与 space_id 等价的分组 ID 别名',
          },
          target_folder_id: {
            type: 'string',
            description: '空间内挂载点文件夹 ID（fld_xxx），省略时默认空间根文件夹',
          },
          item_type: {
            type: 'string',
            enum: ['note', 'exam', 'file', 'image', 'translation', 'essay', 'mindmap', 'folder'],
            description: '挂载条目类型（action=add 时必填）',
          },
          item_id: {
            type: 'string',
            description: '要挂载或移除的资源/文件夹 ID（action=add 时必填）',
          },
          mount_id: {
            type: 'string',
            description: '挂载记录 ID（action=remove 时可替代 item_type + item_id）',
          },
        },
      },
    },

    // ====================================================================
    // 写操作
    // ====================================================================
    {
      name: 'builtin-session_tag_add',
      description: '给会话添加标签（自由文本，推荐简短中文）。',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: {
            type: 'string',
            description: '会话 ID',
          },
          tag: {
            type: 'string',
            description: '要添加的标签文本',
          },
        },
        required: ['session_id', 'tag'],
      },
    },
    {
      name: 'builtin-session_tag_remove',
      description: '移除会话的一个标签。',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: {
            type: 'string',
            description: '会话 ID',
          },
          tag: {
            type: 'string',
            description: '要移除的标签文本',
          },
        },
        required: ['session_id', 'tag'],
      },
    },
    {
      name: 'builtin-session_move',
      description: '会话移入/移出分组（group_id 不传则移出）。',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: {
            type: 'string',
            description: '会话 ID',
          },
          group_id: {
            type: 'string',
            description: '目标分组 ID；不传或 "" 移出分组',
          },
        },
        required: ['session_id'],
      },
    },
    {
      name: 'builtin-session_rename',
      description: '重命名会话标题。',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: {
            type: 'string',
            description: '会话 ID',
          },
          title: {
            type: 'string',
            description: '新标题',
          },
        },
        required: ['session_id', 'title'],
      },
    },
    {
      name: 'builtin-group_create',
      description:
        '创建新的学习空间分组（Medium）：自动创建或绑定资源库根文件夹并同步学习空间档案，返回 groupId/spaceId 与 rootFolderId。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: {
            type: 'string',
            minLength: 1,
            description: '学习空间分组名称',
          },
          description: {
            type: 'string',
            description: '分组描述',
          },
          icon: {
            type: 'string',
            description: '分组图标标识',
          },
          color: {
            type: 'string',
            description: '分组颜色标识',
          },
          root_folder_id: {
            type: 'string',
            description: '可选：绑定已有资源库文件夹（fld_xxx）作为空间根目录；省略则自动创建同名根文件夹',
          },
          pinned_resource_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：初始置顶资源 ID 列表',
          },
          default_skill_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：默认启用的技能 ID 列表',
          },
          default_runtime_root_id: {
            type: 'string',
            description: '可选：绑定的已授权本地目录根 ID',
          },
          system_prompt: {
            type: 'string',
            description: '可选：空间专属提示词',
          },
        },
        required: ['name'],
      },
    },
    {
      name: 'builtin-group_update',
      description: '更新学习空间分组信息（Medium），只传需更新的字段，未传字段原样保留并同步根文件夹与空间档案。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          group_id: {
            type: 'string',
            minLength: 1,
            description: '分组 ID（group_xxx）',
          },
          name: {
            type: 'string',
            description: '新名称',
          },
          description: {
            type: 'string',
            description: '新描述',
          },
          icon: {
            type: 'string',
            description: '新图标标识',
          },
          color: {
            type: 'string',
            description: '新颜色标识',
          },
          root_folder_id: {
            type: 'string',
            description: '更新关联的资源库根文件夹 ID（fld_xxx）',
          },
          pinned_resource_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '更新置顶资源 ID 列表',
          },
          default_skill_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '更新默认启用的技能 ID 列表',
          },
          default_runtime_root_id: {
            type: 'string',
            description: '更新已授权本地目录根 ID',
          },
          system_prompt: {
            type: 'string',
            description: '更新空间专属提示词',
          },
        },
        required: ['group_id'],
      },
    },
    {
      name: 'builtin-group_archive',
      description:
        '归档会话分组及其活跃会话（Medium）。归档后组内会话从活跃列表隐藏；可用 group_restore 撤销。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          group_id: { type: 'string', minLength: 1, description: '要归档的分组 ID' },
        },
        required: ['group_id'],
      },
    },
    {
      name: 'builtin-group_restore',
      description:
        '恢复已归档的分组及其会话（Medium）。已删除的分组无法恢复。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          group_id: { type: 'string', minLength: 1, description: '要恢复的分组 ID' },
        },
        required: ['group_id'],
      },
    },
    {
      name: 'builtin-group_delete',
      description:
        '删除已归档的分组（High，软删除）。组内会话保留但不再归属该分组；活跃分组须先归档。调用前必须用 ask_user 获得明确确认。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          group_id: { type: 'string', minLength: 1, description: '要删除的已归档分组 ID' },
        },
        required: ['group_id'],
      },
    },

    // ====================================================================
    // 危险操作（skill 指令要求先 ask_user 确认）
    // ====================================================================
    {
      name: 'builtin-session_archive',
      description:
        '归档活跃会话。必须先 ask_user 确认；不能归档当前会话。',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: {
            type: 'string',
            description: '要归档的会话 ID（须 active 且非当前会话）',
          },
        },
        required: ['session_id'],
      },
    },
    {
      name: 'builtin-session_restore',
      description:
        '恢复已归档/已删除会话为活跃状态，可撤销误归档。',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: {
            type: 'string',
            description: '要恢复的会话 ID（archived/deleted 状态）',
          },
        },
        required: ['session_id'],
      },
    },
    {
      name: 'builtin-session_batch_move',
      description:
        '批量移动会话到分组。超过 3 个须先 ask_user 确认并传 confirmed=true；单次最多 50 个。',
      inputSchema: {
        type: 'object',
        properties: {
          confirmed: {
            type: 'boolean',
            description: '超过 3 个会话时必须为 true（已获用户确认）',
          },
          session_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '会话 ID 列表',
          },
          group_id: {
            type: 'string',
            description: '目标分组 ID；不传移出分组',
          },
        },
        required: ['session_ids'],
      },
    },
    {
      name: 'builtin-session_batch_tag',
      description:
        '批量给会话添加同一标签。超过 5 个须先 ask_user 确认并传 confirmed=true；单次最多 50 个。',
      inputSchema: {
        type: 'object',
        properties: {
          confirmed: {
            type: 'boolean',
            description: '超过 5 个会话时必须为 true（已获用户确认）',
          },
          session_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '会话 ID 列表',
          },
          tag: {
            type: 'string',
            description: '要添加的标签',
          },
        },
        required: ['session_ids', 'tag'],
      },
    },
    {
      name: 'builtin-session_batch_ops',
      description:
        '统一批量会话操作：按顺序混合执行 move/tag_add/tag_remove/rename/archive/restore。最多 50 个会话、200 条操作；涉及 3 个以上会话或含 archive 时必须先 ask_user 确认并传 confirmed=true。',
      inputSchema: {
        type: 'object',
        properties: {
          confirmed: {
            type: 'boolean',
            description:
              '涉及 3 个以上会话或含 archive 时必须为 true',
          },
          operations: {
            type: 'array',
            description: '批量操作列表，按顺序执行',
            items: {
              type: 'object',
              properties: {
                session_id: {
                  type: 'string',
                  description: '目标会话 ID',
                },
                action: {
                  type: 'string',
                  enum: ['move', 'tag_add', 'tag_remove', 'rename', 'archive', 'restore'],
                  description: '操作类型',
                },
                group_id: {
                  type: 'string',
                  description: 'action=move；不传或 "" 移出分组',
                },
                tag: {
                  type: 'string',
                  description: 'action=tag_add/tag_remove 时必填。',
                },
                title: {
                  type: 'string',
                  description: 'action=rename 时必填。',
                },
              },
              required: ['session_id', 'action'],
            },
          },
        },
        required: ['operations'],
      },
    },
  ],
};
