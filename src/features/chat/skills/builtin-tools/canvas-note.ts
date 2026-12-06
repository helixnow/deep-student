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
- **builtin-note_create / note_list / note_search / note_update_tags / note_delete**: 新建、列表、搜索、改标签（须传 updatedAt）、软删除到回收站（批量 >5 篇先 ask_user；可用 dstu-tools 恢复）
- **builtin-notes_import**: 导入笔记库 zip（先加载 workspace-tools 用 attachment_stage 物化，再传 root_id + relative_path 与 conflict_strategy；禁止手工 unzip）

## 关键约束
1. 任何已有笔记写入、改标签或删除前必须先 \`note_read\` 并原样传 \`updatedAt\` 作 \`expected_updated_at\`；增量修改优先 \`note_append\` / \`note_replace\`。
2. **正文禁止重复标题**：\`note_create\` / \`note_set\` 的 \`content\` 直接以正文或 \`##\` 开头，不得重复标题或写 \`# 标题\`。
3. **可见操作演示**：当用户要求“展示/演示/让我看你操作”时，同时加载 \`workbench-tools\`（能力查询用 \`typeId:"notes"\`），先 \`note_list\` 定位并打开聚焦窗口；未授权改稿时仅做无损浏览演示，已授权时调用带 \`expected_updated_at\` 的 \`note_append\` / \`note_replace\`（probe 为 \`hot\` 时前端自动等待，勿改走后台），严禁自行编造或覆盖未授权笔记，写后核实结果。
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
        '读取笔记内容、全文标题大纲（headings）和 updatedAt 版本基线。默认单次返回最多 12000 字符；若长笔记返回 hasMore=true，请按 nextOffset 配合 offset / max_chars（上限 30000）分段读完全文后再执行 note_set。section 读取仅用于局部浏览，不作全文覆写基线。可设 include_links=true 一并返回双链与未链接提及。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: { type: 'string', description: '笔记 ID（分屏伴随笔记已打开时可省略）' },
          section: { type: 'string', description: '章节标题；不指定则读取整篇或按 offset/max_chars 分段读取' },
          offset: {
            type: 'integer',
            minimum: 0,
            default: 0,
            description: '起始字符偏移量（0 起，默认 0）；长笔记分段续读时传入上一次返回的 nextOffset',
          },
          max_chars: {
            type: 'integer',
            minimum: 1,
            maximum: 30000,
            default: 12000,
            description: '单次最多读取字符数（默认 12000，上限 30000）',
          },
          include_links: {
            type: 'boolean',
            default: false,
            description: '是否附带返回 outgoingLinks、backlinks 与 unlinkedMentions（默认 false）',
          },
        },
      },
    },
    {
      name: 'builtin-note_links',
      description:
        '读取笔记的双链图谱关系（Low，只读），返回出链（outgoingLinks）、反链（backlinks）、未链接提及候选（unlinkedMentions）及可选未解析断链（unresolvedLinks），用于跨笔记发现知识盲区或自动补全 [[wikilink]]。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          note_id: {
            type: 'string',
            description: '目标笔记 ID（分屏伴随笔记已打开时可省略；若仅开启 include_unresolved 扫描空间断链也可省略）',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            default: 20,
            description: 'unlinkedMentions 与 unresolvedLinks 的最大返回条数（默认 20，上限 50）',
          },
          include_unresolved: {
            type: 'boolean',
            default: false,
            description: '是否同时返回当前学习空间内的未解析双链（悬空 [[wikilink]] 知识缺口）',
          },
        },
      },
    },
    {
      name: 'builtin-note_review',
      description:
        '对笔记或思维导图生成非破坏性结构化审阅发现（Low，只读不改原文）。保留学习者原本写错的句子或导图节点，输出定位引用、错因解释与可选修改建议；支持笔记整组审阅与导图节点级审阅。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target_kind: {
            type: 'string',
            enum: ['note', 'mindmap'],
            default: 'note',
            description: '审阅对象类型：note（笔记）或 mindmap（思维导图）',
          },
          target_id: {
            type: 'string',
            description: '目标笔记 ID 或思维导图 ID（审阅当前分屏笔记时可省略）',
          },
          note_id: {
            type: 'string',
            description: '目标笔记 ID（target_kind="note" 时的别名）',
          },
          mindmap_id: {
            type: 'string',
            description: '目标思维导图 ID（target_kind="mindmap" 时的别名）',
          },
          expected_updated_at: {
            type: 'string',
            minLength: 1,
            description: '审阅所依据的保存版本 revision / updatedAt（用于在原文更新后标记版本过期提示）',
          },
          summary: {
            type: 'string',
            description: '整体审阅结论摘要（可选）',
          },
          findings: {
            type: 'array',
            minItems: 1,
            maxItems: 50,
            description: '结构化审阅发现列表，保留原文不直接改动数据源',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', description: '单条发现标识（可选）' },
                severity: {
                  type: 'string',
                  enum: ['error', 'warning', 'suggestion'],
                  description: '问题级别：error（概念/推导错误）、warning（不严谨/遗漏）、suggestion（表达优化）',
                },
                section: { type: 'string', description: '所属章节标题（笔记审阅可选）' },
                block_id: { type: 'string', description: '所属块标识（笔记审阅可选）' },
                quoted_text: { type: 'string', description: '原封不动引用的学习者原句或节点文本' },
                node_id: { type: 'string', description: '思维导图节点 ID（导图审阅必填或提供唯一定位文本）' },
                explanation: { type: 'string', minLength: 1, description: '具体错因或审阅分析说明' },
                suggested_replacement: { type: 'string', description: '可选的建议替换表述（仅作审阅参考，不自动覆盖原文）' },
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
      description: '追加内容到笔记末尾或指定章节。先 note_read 取 updatedAt 传为 expected_updated_at；冲突后重新读取。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: { type: 'string', description: '笔记 ID（请显式传入目标笔记 ID）' },
          content: { type: 'string', description: '要追加的内容（Markdown）' },
          section: { type: 'string', description: '目标章节标题；不指定追加到全文末尾' },
          position: {
            type: 'string',
            enum: ['section_end', 'after_heading'],
            default: 'section_end',
            description: '指定 section 时的插入位置：section_end（默认，追加到该章节末尾、下一同级或更高级标题之前）或 after_heading（紧跟标题行下方插入）',
          },
          expected_updated_at: { type: 'string', minLength: 1, description: 'note_read 返回的 updatedAt（OCC 基线）' },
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
        '覆盖笔记全文（仅用户明确要求完整重写时使用；先 note_read 传 expected_updated_at）。content 直接从正文或二级标题（##）开始，禁止重复标题或写 # 标题。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: { type: 'string', minLength: 1, description: '目标笔记 ID（须显式指定）' },
          content: {
            type: 'string',
            description: '新完整 Markdown 内容（直接以正文或 ## 开头，勿重复顶部标题）',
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
        '创建新笔记并返回 ID。content 直接从正文或二级标题（##）开始，禁止在开头重复 title 或写 # 标题。',
      inputSchema: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '笔记标题（界面单独渲染为顶部标题）',
          },
          content: {
            type: 'string',
            description: '初始 Markdown 内容（直接以正文或 ## 开头，勿重复标题）',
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
      description: '替换笔记完整标签列表（OCC）。须传 note_read 返回的 expected_updated_at。',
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
      description: '软删除笔记到回收站（OCC，可恢复）。须传 expected_updated_at；批量 >5 篇先 ask_user 确认。',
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
