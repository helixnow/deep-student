/**
 * Canvas 笔记技能组
 *
 * 包含笔记读取、追加、替换、设置、创建、列表、搜索、标签与软删除工具
 *
 * @see docs/design/Skills渐进披露架构设计.md
 */

import type { SkillDefinition } from '../types';

export const canvasNoteSkill: SkillDefinition = {
  id: 'canvas-note',
  name: 'canvas-note',
  description: '智能笔记与伴随审阅能力组，包含笔记读取、非破坏性审阅批注、追加、替换、创建、列表、搜索、标签更新、软删除以及笔记库 zip 导入等工具。当用户需要审阅分屏笔记/导图、查看、编辑、创建、管理笔记或导入笔记库备份 zip 时使用；若用户要求“展示/演示/让我看你操作”等可见操作，必须同时加载 workbench-tools，先打开并聚焦已有笔记，再按授权执行可见编辑。',
  version: '1.0.0',
  author: 'Deep Student',
  priority: 3,
  location: 'builtin',
  sourcePath: 'builtin://canvas-note',
  isBuiltin: true,
  disableAutoInvoke: false,
  skillType: 'standalone',
  content: `# 智能笔记技能

审阅或操作笔记时按类型选择工具：

## 工具选择
- **builtin-note_read**: 读取内容、标题大纲（headings）与 updatedAt 基线；默认最多 12000 字符，支持 offset/max_chars（上限 30000）分段、section 指定章节、include_links 返回双链与提及
- **builtin-note_links**: 查询 outgoingLinks、backlinks、unlinkedMentions 及可选 unresolvedLinks，用于发现盲区与补全 \`[[wikilink]]\`
- **builtin-note_review**: 对笔记或伴随导图生成非破坏性审阅意见（保留原文/原节点，输出引用、错因与修改建议）
- **builtin-note_append**: 追加到末尾或章节（position: section_end | after_heading）
- **builtin-note_replace**: 替换内容（支持 section、唯一匹配与正则；须传 note_id 与 expected_updated_at）
- **builtin-note_set**: 覆写全文（须传 note_id 与 expected_updated_at；hasMore=true 时须先读完全文；仅用户明确要求完整重写时使用）
- **builtin-note_create / builtin-note_list / note_search / note_update_tags / note_delete**: 新建、列表、搜索、改标签（须传 updatedAt）、软删除到回收站（批量 >5 篇先 ask_user；可用 dstu-tools 的 dstu_list_trash / dstu_restore 查看或恢复）
- **builtin-notes_import**: 导入笔记库 zip（先加载 workspace-tools 用 attachment_stage 物化，再传 root_id + relative_path 与 conflict_strategy；禁止手工 unzip）

## 关键约束
引用笔记时，用工具返回的真实笔记 ID 组成链接 \`[笔记标题](note:note_xxx)\`，用实际标题与 ID 替换示例。缺少 ID 时只写标题。引导查找时使用跨端入口“资料库”，不要假设手机上存在桌面侧栏。
1. 任何已有笔记写入、改标签或删除前必须先 \`note_read\` 并原样传 \`updatedAt\` 作 \`expected_updated_at\`；增量修改优先 \`note_append\` / \`note_replace\`。
2. **正文禁止重复标题**：\`note_create\` / \`note_set\` 的 \`content\` 直接以正文或二级标题（\`##\`）开头，不得在开头重复笔记标题或写 \`# 标题\`。
3. **可见操作演示**：当用户要求“展示/演示/让我看你操作”时，同时加载 \`workbench-tools\`（能力查询用 \`typeId:"notes"\`），先 \`builtin-note_list\` 定位并打开并聚焦已有笔记窗口；未授权改稿时仅做无损浏览演示，已授权时调用带 \`expected_updated_at\` 的 \`note_append\` / \`note_replace\`（probe 为 \`hot\` 时前端 \`waitWhileNoteHot\` 自动等待，勿改走后台），不得为了演示而自行创建笔记、编造笔记主题、覆盖整篇内容，写后核实结果。
`,
  allowedTools: [
    'builtin-note_read',
    'builtin-note_links',
    'builtin-note_review',
    'builtin-note_append',
    'builtin-note_replace',
    'builtin-note_set',
    'builtin-note_create',
    'builtin-note_list',
    'builtin-note_search',
    'builtin-note_update_tags',
    'builtin-note_delete',
    'builtin-notes_import',
  ],
  embeddedTools: [
    {
      name: 'builtin-note_read',
      description:
        '读取笔记内容、标题大纲（headings）和 updatedAt 基线。默认最多 12000 字符；hasMore=true 时按 nextOffset 配合 offset/max_chars（上限 30000）续读全文后再调 note_set；include_links=true 附带双链与提及。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: { type: 'string', description: '笔记 ID（分屏已打开时可省）' },
          section: { type: 'string', description: '章节标题（不传读全文/分段）' },
          offset: {
            type: 'integer',
            minimum: 0,
            default: 0,
            description: '起始字符偏移（续读传 nextOffset）',
          },
          max_chars: {
            type: 'integer',
            minimum: 1,
            maximum: 30000,
            default: 12000,
            description: '单次最大字符数（上限 30000）',
          },
          include_links: {
            type: 'boolean',
            default: false,
            description: '附带返回 outgoingLinks/backlinks/unlinkedMentions',
          },
        },
      },
    },
    {
      name: 'builtin-note_links',
      description:
        '读取笔记双链关系（Low，只读），返回 outgoingLinks、backlinks、unlinkedMentions 及可选 unresolvedLinks。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          note_id: {
            type: 'string',
            description: '笔记 ID（分屏已打开或仅查 unresolved 时可省）',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            default: 20,
            description: '提及与断链返回上限（默认 20）',
          },
          include_unresolved: {
            type: 'boolean',
            default: false,
            description: '同时返回空间内悬空 [[wikilink]]',
          },
        },
      },
    },
    {
      name: 'builtin-note_review',
      description:
        '对笔记或导图生成非破坏性审阅发现（Low，只读不改原文），记录原句/节点引用、错因说明与可选替换建议。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target_kind: {
            type: 'string',
            enum: ['note', 'mindmap'],
            default: 'note',
            description: '对象类型',
          },
          target_id: {
            type: 'string',
            description: '目标 ID（分屏笔记可省）',
          },
          note_id: {
            type: 'string',
            description: '笔记 ID 别名',
          },
          mindmap_id: {
            type: 'string',
            description: '导图 ID 别名',
          },
          expected_updated_at: {
            type: 'string',
            minLength: 1,
            description: '审阅依据的 updatedAt 基线',
          },
          summary: {
            type: 'string',
            description: '整体审阅摘要',
          },
          findings: {
            type: 'array',
            minItems: 1,
            maxItems: 50,
            description: '审阅发现列表',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', description: '标识' },
                severity: {
                  type: 'string',
                  enum: ['error', 'warning', 'suggestion'],
                  description: '级别',
                },
                section: { type: 'string', description: '章节标题' },
                block_id: { type: 'string', description: '块标识' },
                quoted_text: { type: 'string', description: '原句或节点文本' },
                node_id: { type: 'string', description: '导图节点 ID' },
                explanation: { type: 'string', minLength: 1, description: '错因或审阅说明' },
                suggested_replacement: { type: 'string', description: '建议替换表述' },
              },
              required: ['explanation'],
            },
          },
        },
        required: ['findings'],
      },
    },
    {
      name: 'builtin-note_append',
      description: '追加内容到笔记末尾或章节。先 note_read 取 updatedAt 传为 expected_updated_at。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: { type: 'string', description: '目标笔记 ID' },
          content: { type: 'string', description: '追加 Markdown' },
          section: { type: 'string', description: '章节标题；省略追加末尾' },
          position: {
            type: 'string',
            enum: ['section_end', 'after_heading'],
            default: 'section_end',
            description: 'section_end（章节末尾）或 after_heading（标题行下方）',
          },
          expected_updated_at: { type: 'string', minLength: 1, description: 'note_read 的 updatedAt' },
        },
        required: ['content', 'expected_updated_at'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-note_replace',
      description: '替换笔记内容（须用户明确要求改稿；审阅用 note_review）。支持 section 限定范围与 replace_all=false 唯一定位；须传 expected_updated_at。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: { type: 'string', minLength: 1, description: '目标笔记 ID（须显式指定）' },
          search: { type: 'string', description: '查找文本或正则' },
          replace: { type: 'string', description: '替换文本' },
          is_regex: { type: 'boolean', description: '是否正则（默认 false）' },
          section: { type: 'string', description: '限定目标章节标题' },
          replace_all: {
            type: 'boolean',
            description: '是否替换范围内全部匹配（默认 true；false 要求唯一匹配）',
          },
          expected_updated_at: { type: 'string', minLength: 1, description: 'note_read 返回的 updatedAt' },
        },
        required: ['note_id', 'search', 'replace', 'expected_updated_at'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-note_set',
      description:
        '覆盖笔记全文（仅用户明确要求完整重写时使用；先 note_read 传 expected_updated_at）。界面已渲染 title，content 直接从正文或二级标题（##）开始，禁止重复标题或添加一级标题（# 标题）。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: { type: 'string', minLength: 1, description: '目标笔记 ID（须显式指定）' },
          content: {
            type: 'string',
            description: '新完整 Markdown 内容（直接以正文或二级标题（##）开头，不得重复顶部标题或添加 # 一级标题）',
          },
          expected_updated_at: { type: 'string', minLength: 1, description: 'note_read 返回的 updatedAt' },
        },
        required: ['note_id', 'content', 'expected_updated_at'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-note_create',
      description:
        '创建新笔记并返回 ID。界面已渲染 title，content 直接从正文或二级标题（##）开始，禁止在开头重复 title 或添加一级标题（# 标题）。',
      inputSchema: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '笔记标题（界面单独渲染为顶部标题）',
          },
          content: {
            type: 'string',
            description: '初始 Markdown 内容（直接以正文或二级标题（##）开头，不得重复标题或添加 # 一级标题）',
          },
          tags: { type: 'array', items: { type: 'string' }, description: '标签' },
          folder_id: { type: 'string', description: '存放文件夹 ID' },
        },
        required: ['title'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-note_list',
      description: '分页列出笔记；每条带 path/folderId，path 可直接传给 dstu_rename / dstu_move。',
      inputSchema: {
        type: 'object',
        properties: {
          folder_id: { type: 'string', description: '只列该文件夹下的笔记' },
          page: { type: 'integer', description: '页码', default: 1, minimum: 1 },
          page_size: { type: 'integer', description: '每页数量', default: 20, minimum: 1, maximum: 20 },
        },
      },
    },
    {
      name: 'builtin-note_search',
      description: '按关键词搜索笔记；每条结果带 path/folderId，path 可直接传给 dstu_rename / dstu_move。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          folder_id: { type: 'string', description: '限制到指定文件夹' },
          page: { type: 'integer', description: '页码', default: 1, minimum: 1, maximum: 10 },
          page_size: { type: 'integer', description: '每页数量', default: 10, minimum: 1, maximum: 20 },
        },
        required: ['query'],
      },
    },
    {
      name: 'builtin-note_update_tags',
      description:
        '替换笔记完整标签列表（Medium，OCC）。须传 note_read 返回的 updatedAt 作 expected_updated_at；返回 tags、previousTags、updatedAt。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          note_id: { type: 'string', minLength: 1, description: '笔记 ID' },
          tags: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: 100 },
            maxItems: 50,
            description: '完整标签列表；[] 清空',
          },
          expected_updated_at: { type: 'string', minLength: 1, description: 'note_read 的 updatedAt' },
        },
        required: ['note_id', 'tags', 'expected_updated_at'],
      },
    },
    {
      name: 'builtin-note_delete',
      description:
        '软删除笔记到回收站（Medium，OCC，可恢复）。须先 note_read 传 updatedAt 作 expected_updated_at；批量 >5 篇先 ask_user 确认。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          note_id: { type: 'string', minLength: 1, description: '笔记 ID' },
          expected_updated_at: { type: 'string', minLength: 1, description: 'note_read 的 updatedAt' },
        },
        required: ['note_id', 'expected_updated_at'],
      },
    },
    {
      name: 'builtin-notes_import',
      description:
        '导入 attachment_stage 物化的笔记库备份 zip 并按 conflict_strategy 处理冲突；禁止用 shell unzip 替代。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          root_id: {
            type: 'string',
            enum: ['temp'],
            default: 'temp',
            description: '固定 temp',
          },
          relative_path: {
            type: 'string',
            minLength: 1,
            description: 'attachment_stage 返回的 relative_path',
          },
          conflict_strategy: {
            type: 'string',
            enum: ['skip', 'overwrite', 'merge_keep_newer'],
            default: 'skip',
            description: 'skip 跳过（默认）；overwrite 覆盖（需确认）；merge_keep_newer 保留较新项',
          },
        },
        required: ['relative_path'],
      },
    },
  ],
};
