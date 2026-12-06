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

当你需要审阅或操作笔记时，请根据操作类型选择合适的工具：

## 工具选择指南

### 读取、双链图谱与非破坏性审阅（分屏共视首选）
- **builtin-note_read**: 读取笔记内容、全文标题大纲（headings）与 updatedAt 版本基线；默认单次最多返回 12000 字符，支持 offset / max_chars（上限 30000）分段读取长笔记，支持 section 读取指定章节，支持 include_links 一并返回双链与未链接提及
- **builtin-note_links**: 查询笔记的出链（outgoingLinks）、反链（backlinks）、未链接概念提及（unlinkedMentions）及可选未解析断链（unresolvedLinks），用于跨笔记发现知识盲区与补全 \`[[wikilink]]\`
- **builtin-note_review**: 对笔记或分屏伴随思维导图生成结构化非破坏性审阅意见（保留学习者原句或原节点不修改，记录原句引用/导图节点 ID、勘误解释及可选修改建议）

### 写入操作（须经学习者明确要求）
- **builtin-note_append**: 追加内容到笔记末尾或指定章节（支持 position 控制追加到章节末尾 section_end 或紧跟标题行下方 after_heading，默认 section_end）
- **builtin-note_replace**: 替换笔记中的特定内容（支持 section 限定章节范围、replace_all=false 唯一匹配保护及正则；须显式传入 note_id 与 expected_updated_at，禁止将分屏共视笔记作为默认覆盖目标）
- **builtin-note_set**: 设置笔记完整内容（会覆盖原有内容；须显式传入 note_id 与 expected_updated_at，长笔记若首次读取返回 hasMore=true 必须先用 offset/max_chars 读完全文才允许调用，仅用户明确要求完整重写时使用）

### 创建和管理
- **builtin-note_create**: 创建新笔记
- **builtin-note_list**: 列出笔记列表
- **builtin-note_search**: 在笔记中搜索
- **builtin-note_update_tags**: 更新标签；必须先 note_read 并传入 updatedAt OCC 基线
- **builtin-note_delete**: 软删除笔记到回收站；必须先 note_read 并传入 updatedAt，可通过 dstu-tools 恢复

### 导入笔记库 zip
- **builtin-notes_import**: 把用户提供的笔记库导出 zip 完整导入资源库（Medium）。流程：先加载 workspace-tools，用 builtin-attachment_stage 把 zip 附件物化到 temp root，再把返回的 root_id + relative_path 传给本工具，并按用户意愿选择 conflict_strategy（skip/overwrite/merge_keep_newer，默认 skip）。**禁止**用 shell unzip 手工拼装导入——那无法等价复刻冲突策略与附件还原逻辑。

## 使用建议

1. 编辑、更新标签或删除前先用 note_read 读取当前内容
2. 增量修改优先使用 note_append 或 note_replace；任何已有笔记写入前必须先 note_read，并原样传入 updatedAt 作为 expected_updated_at
3. 只有需要完全重写时才使用 note_set
4. 支持 Markdown 格式
5. **正文不要重复标题**：界面已在标签上方将 \`title\` 渲染为文档标题，因此 \`builtin-note_create\` / \`builtin-note_set\` 写入的 \`content\` 必须直接以正文、导语或二级标题（\`##\`）开头，**不得在开头重复笔记标题或添加一级标题（\`# 标题\`）**
6. 删除笔记是 Medium 软删除；批量删除超过 5 篇前先用 builtin-ask_user 确认
7. 删除后如需查看或恢复，加载 dstu-tools 调用 dstu_list_trash / dstu_restore

## 可见操作演示（必须遵守）

当用户说“展示一下”“演示”“让我看你操作”“可视化操作”等，意图是看到学习桌面中的真实窗口操作，而不是看到一串后台 CRUD 工具卡：

1. **同时加载 \`workbench-tools\`**，并按其“可见笔记演示”剧本执行。能力发现用 \`builtin-workbench_get_capabilities(typeId:"notes")\`（已注册应用）；\`note\` 仅作资源类型 / \`open_app\` 别名，不要用它做 get_capabilities。
2. 先用 \`builtin-note_list\` 找到已有笔记（若用户已指定笔记则直接使用），再用 Workbench 工具检查窗口并打开并聚焦目标笔记。
3. 用户只要求“展示能力”且未授权改内容时，默认做无损演示：打开、聚焦、读取或滚动已有笔记，然后说明如需观看 AI 光标与逐步编辑，请指定目标笔记和要改的内容。
4. 用户已明确授权具体修改时，在目标笔记窗口打开并聚焦后，优先调用 \`builtin-note_append\` 或 \`builtin-note_replace\`（带 \`expected_updated_at\`）。\`open+focus\` 后 probe 可能为 \`hot\`：前端委托路径会 \`waitWhileNoteHot\` 后再 \`apply_ops\`，仍应继续可见写入，不要因 hot 改走后台或放弃演出。它们会呈现窗口光环、AgentStrip、AI 光标/高亮、节奏化编辑与进度。
5. **不得为了演示而自行创建笔记、编造笔记主题、覆盖整篇内容或修改未获授权的笔记。** \`builtin-note_create\` / \`builtin-note_set\` 只能在用户明确要求创建或完整重写时使用。
6. 写入后用 \`builtin-note_read\` 或 \`builtin-workbench_query_state\` 确认结果，不要仅根据工具调用已发出就宣称成功。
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
      description: '替换笔记内容（须用户明确要求修改正文；分屏审阅请改用 builtin-note_review）。支持通过 section 限定章节、通过 replace_all=false 强制唯一定位保护。先 note_read 取 updatedAt 传为 expected_updated_at；冲突后重新读取。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: { type: 'string', minLength: 1, description: '目标笔记 ID（破坏性修改必须显式指定，不隐式默认分屏笔记）' },
          search: { type: 'string', description: '要查找的文本或正则' },
          replace: { type: 'string', description: '替换后的文本' },
          is_regex: { type: 'boolean', description: '是否正则（默认 false）' },
          section: { type: 'string', description: '可选目标章节标题；指定后仅在该章节范围内查找替换，避免误改其他章节' },
          replace_all: {
            type: 'boolean',
            description: '是否替换范围内全部匹配项（默认 true 保持向后兼容；设为 false 时要求目标范围内唯一匹配，若命中多处则报错提示补充上下文）',
          },
          expected_updated_at: { type: 'string', minLength: 1, description: 'note_read 返回的 updatedAt（OCC 基线）' },
        },
        required: ['note_id', 'search', 'replace', 'expected_updated_at'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-note_set',
      description:
        '覆盖笔记完整内容。仅用户明确要求完整重写时使用（分屏审阅严禁调用本工具）；先 note_read 传入 note_id 与 expected_updated_at。界面已单独渲染笔记 title 为顶部文档标题，content 必须直接从正文、导语或二级标题（##）开始，不得在开头重复标题或添加一级标题（# 标题）。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: { type: 'string', minLength: 1, description: '目标笔记 ID（破坏性覆盖必须显式指定，不隐式默认分屏笔记）' },
          content: {
            type: 'string',
            description:
              '新完整内容（Markdown）。界面已将笔记 title 渲染为顶部文档标题，请直接以正文、导语或二级标题（##）开头，不得在开头重复标题或添加 # 一级标题。',
          },
          expected_updated_at: { type: 'string', minLength: 1, description: 'note_read 返回的 updatedAt（OCC 基线）' },
        },
        required: ['note_id', 'content', 'expected_updated_at'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-note_create',
      description:
        '创建新笔记，返回笔记 ID。界面已将 title 渲染为顶部文档标题，content 必须直接从正文、导语或二级标题（##）开始，不得在开头重复 title 或添加一级标题（# 标题）。',
      inputSchema: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '笔记标题（界面会将其单独渲染为文档顶部标题，无需在 content 开头重复）',
          },
          content: {
            type: 'string',
            description:
              '初始内容（Markdown）。界面已将 title 渲染为顶部文档标题，请直接以正文、导语或二级标题（##）开头，不得在开头重复笔记标题或添加 # 一级标题。',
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
      description: '替换笔记完整标签列表（Medium，OCC）。先完整 note_read 并把 updatedAt 传为 expected_updated_at；冲突后重新读取。返回 tags、previousTags、updatedAt。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          note_id: { type: 'string', minLength: 1, description: '笔记 ID' },
          tags: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: 100 },
            maxItems: 50,
            description: '最终完整标签列表；[] 清空',
          },
          expected_updated_at: { type: 'string', minLength: 1, description: '完整 note_read 返回的 updatedAt（OCC 基线）' },
        },
        required: ['note_id', 'tags', 'expected_updated_at'],
      },
    },
    {
      name: 'builtin-note_delete',
      description: '软删除笔记到 DSTU 回收站（Medium，OCC，可恢复）。先完整 note_read 传入 updatedAt；一次任务删除超过 5 篇前先用 builtin-ask_user 确认。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          note_id: { type: 'string', minLength: 1, description: '要移入回收站的笔记 ID' },
          expected_updated_at: { type: 'string', minLength: 1, description: '完整 note_read 返回的 updatedAt（OCC 基线）' },
        },
        required: ['note_id', 'expected_updated_at'],
      },
    },
    {
      name: 'builtin-notes_import',
      description:
        '把笔记库导出 zip 完整导入资源库（Medium）。还原学科/笔记/附件并按 conflict_strategy 处理冲突；入参是 attachment_stage 物化后的 staged zip（仅限当前会话 temp root）。返回各项计数。不要用 shell unzip 替代本工具。',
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
            description: '冲突策略：skip 跳过（默认）；overwrite 覆盖（用前须向用户确认）；merge_keep_newer 保留较新一方。',
          },
        },
        required: ['relative_path'],
      },
    },
  ],
};
