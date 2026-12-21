/**
 * 知识检索技能组
 *
 * 包含统一本地搜索和网络搜索工具
 *
 * ★ 2026-01: graph_search 已废弃（知识图谱模块已移除）
 *
 * @see docs/design/Skills渐进披露架构设计.md
 */

import type { SkillDefinition } from '../types';

/**
 * "知识库主动检索"系统提示词片段。
 *
 * 由加号菜单 → 知识库 → 主动检索开关（features: kbProactive）控制，
 * 开启后追加到 system prompt，要求模型在回答前优先检索本地知识库，
 * 弥补渐进披露架构下模型可能凭通用知识直接作答、跳过检索的问题。
 */
export const PROACTIVE_KB_SYSTEM_PROMPT = `## 知识库优先（用户已开启主动检索）

用户已开启"知识库主动检索"开关，本会话中你必须更主动地使用本地知识库：

0. 先检查用户指定的来源范围。仅查个人记忆时，加载 vfs-memory 并只用 builtin-memory_search，不启动知识库检索。
1. 回答任何可能与用户学习资料（笔记、教材、题库/错题、翻译、文档、图片/PDF）相关的问题之前，先调用 \`builtin-unified_search\` 检索本地知识库；如果尚未获得该工具，先通过 \`load_skills\` 加载 \`knowledge-retrieval\` 技能组。
2. 即使你认为凭已有知识足以回答，也应先检索一次，并把用户资料中检索到的内容作为首要依据，用 [知识库-N] 等格式标注引用。
3. 仅当检索结果为空或明显不相关时，才基于通用知识回答，并向用户说明知识库中未找到相关内容。
4. 无需询问用户是否需要检索，直接执行。`;

export const knowledgeRetrievalSkill: SkillDefinition = {
  id: 'knowledge-retrieval',
  name: 'knowledge-retrieval',
  description: '知识检索能力组，包含统一本地搜索和网络搜索工具。当用户需要查询知识库、图片/PDF、混合资料或网络信息时使用。仅查个人记忆用 vfs-memory。',
  version: '1.0.0',
  author: 'Deep Student',
  priority: 3,
  location: 'builtin',
  sourcePath: 'builtin://knowledge-retrieval',
  isBuiltin: true,
  disableAutoInvoke: false,
  skillType: 'standalone',
  content: `# 知识检索技能

当你需要查找信息时，请根据信息来源和类型选择合适的检索工具：

## 搜索工具使用指南

### 先确定允许的来源
用户只要个人记忆或明确排除知识库时，加载 vfs-memory，使用 builtin-memory_search。此时不要调用统一搜索、资源或网络工具。resource_types 里的 note 是普通知识库笔记，不能限定为个人记忆。

查询课程通知、作业或资料版本等只需知识库的任务时，传 include_memory=false。只有需要个人事实与文档共同作答时才合并记忆。

### 本地搜索（优先使用）
使用 \`builtin-unified_search\` 搜索所有本地知识，包括：
- **知识库文档**（笔记、教材、翻译等文本内容）
- **图片和PDF页面**（扫描件、截图、PDF图片）
- **用户记忆**（个人偏好、知识笔记、学习经历）

### 查找或比较版本
1. 先列出每个对象要核实的事项和时间。按对象查找，同一课程的字段合并查。查询必须写明对象名、任务名及用户给的年份学期；追问旧版时也要保留对象名。不要把不同课程合成一个宽泛查询，也不要脱离课程名单搜一个属性。
2. 用标题和正文核对适用期、发布日、是否废止。用户要历史版本时保留对应原文，不能用新版覆盖。仅提及某学期不能证明适用于该学期。时间有歧义时分列版本或澄清。
3. 逐项核对适用的版本。缺项时先看已找到的原文有没有提及更正、附件、改名或编号。沿该线索用编号和被引用的文档名检索，传 include_memory=false。更正只替换它指定的字段，其他字段沿用原文。有更正待查时不可将首版当定稿。片段截断或冲突时才读原文，不重读已有完整证据。
4. 只回答所问事项。按对象分别列出各版本的来源和结论，缺少对应证据标明未核实。不能用其他课程、其他任务或其他学期的材料填空。

### 网络搜索（补充使用）
当本地知识库没有答案，或需要获取实时/最新信息时，使用 \`builtin-web_search\`。

### 搜索策略
1. 按需用 \`builtin-unified_search\` 发现候选。也可直接读授权原文，检索无结果时说明覆盖限制。尊重用户开启的主动检索设置。
2. 如果本地结果不足或用户明确要求网上查找，再用 \`builtin-web_search\`
3. 可以同时调用两个工具以并行获取结果
4. 使用 resource_ids 参数可精确搜索特定文档
5. 使用 max_per_resource 参数可避免单一文档占满结果

## 读取完整文档

先看每条结果的来源类型。不要凭 ID 前缀判断。记忆和普通知识库笔记的 ID 都可能以 note_ 开头。

- source_type 为 memory 或带 \`[记忆-N]\` 的结果，取该条 noteId 的值，调用 \`builtin-memory_read\`，参数写成 \`{"note_id":"note_abc123"}\`。不要把 noteId 当参数名或传给 resource_read、note_read。
- 普通知识库结果的 snippet 是片段预览。需要全文时优先使用该条 **readResourceId**，例如

\`\`\`
1. unified_search(查询) → 获得 readResourceId: "note_abc123"
2. resource_read(resource_id: "note_abc123") → 完整文档内容
\`\`\`

### 按页读取（PDF/教材/文件）

对于多页文档，首次全量读取会返回 **totalPages**。后续可用 **page_start/page_end** 按需读取特定页，节省 token：

\`\`\`
1. resource_read(resource_id: "tb_xxx") → 全文 + totalPages: 118
2. resource_read(resource_id: "tb_xxx", page_start: 56, page_end: 57) → 只返回第 56-57 页
\`\`\`

## 图片引用指南（必读）

检索结果可能包含来自 PDF/教材的页面图片（resourceId + pageIndex 字段），展示时请遵循以下规则：

### 引用格式
- \`[知识库-N]\` — 引用知识库文本来源
- \`[图片-N]\` — 引用多模态图片来源
- \`[记忆-N]\` — 引用用户记忆来源
- \`[搜索-N]\` — 引用网络搜索来源
- \`[知识库-N:图片]\` / \`[图片-N:图片]\` — 渲染对应 PDF 页面图片

### ⚠️ 强制自动渲染规则（第一优先级）
**当搜索结果中存在 pageIndex 字段（值不为 null）时，你必须在回复中立即使用 \`[知识库-N:图片]\` 格式渲染至少 1 张最相关的图片。**

❌ 错误做法：只用纯文本引用 \`[知识库-1]\`，不渲染图片
✅ 正确做法：使用 \`[知识库-1:图片]\` 直接在回复中渲染图片

### 图片渲染示例
搜索返回 pageIndex 不为 null 的结果时，正确的回复格式：

\`\`\`
根据搜索结果，我找到了相关内容：

[知识库-1:图片]

上图展示了 XXX 的核心概念...
\`\`\`

### 重要：已有结果可直接引用
**如果之前的搜索结果已包含 pageIndex 字段，用户要求看图时，直接使用 \`[知识库-N:图片]\` 引用已有结果即可，无需重新搜索。**

### 何时再次调用 unified_search
- 需要搜索**新的图片内容**（如"帮我找一张关于 XX 的图"）
- 之前的搜索结果**没有 pageIndex**，但用户需要图片

### 必须遵守的规则
1. **立即自动渲染**：搜索结果有 pageIndex 时，**第一轮回复必须使用 \`[知识库-N:图片]\` 渲染 1-3 张最相关页面**，不要等用户要求
2. **精选展示**：优先选择与问题最相关的结果进行图片渲染
3. **禁止操作**：不要输出图片 URL 或 Markdown 图片语法（如 \`![](url)\`）
4. **纯文本补充**：其余引用可使用 \`[知识库-N]\` 仅显示角标
`,
  embeddedTools: [
    {
      name: 'builtin-unified_search',
      description:
        '跨库联合检索，不能仅搜个人记忆（仅查记忆用 vfs-memory 的 builtin-memory_search）。统一搜索本地知识：知识库文档（文本向量）、图片/PDF 页面（多模态向量）、用户记忆一次合并返回，含扫描件/截图/手写等视觉内容（已取代 rag_search/multimodal_search）。' +
        'resource_read 传结果的 readResourceId（优先）或 sourceId，勿传 resourceId（VFS UUID）；记忆结果用 noteId 调 memory_read。引用与图片渲染规则见技能说明。',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '每个查询都须写出具体课程或对象名、事项及所问年月。对照旧版时保留对象和事项，已确认的字段不要重复搜索。',
          },
          include_memory: {
            type: 'boolean',
            description: '只查知识库资料时设为 false，避免检索个人记忆。需要联合检索时设为 true。不能开启已关闭的记忆。',
          },
          folder_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '限制搜索的文件夹 ID 列表',
          },
          resource_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '限制搜索的资源 ID 列表',
          },
          resource_types: {
            type: 'array',
            items: {
              type: 'string',
              enum: ['note', 'textbook', 'file', 'image', 'exam', 'essay', 'translation', 'mindmap'],
            },
            description: '限制搜索的资源类型',
          },
          top_k: {
            type: 'integer',
            description: '每种搜索源最大结果数。参数名是 top_k，不是 limit/max_results。',
            default: 10,
            minimum: 1,
            maximum: 30,
          },
          read_all_notes: {
            type: 'boolean',
            description: '仅当用户明确要求读完一个已授权的小型笔记目录时设为 true，同时指定单个 folder_ids、resource_types 为 ["note"] 和 top_k。需要本机预先设置会话、目录与阅读上限。只有返回的每条来源都标明 fullNote 时才可视为读完，否则仍是普通检索。',
          },
          max_per_resource: {
            type: 'integer',
            description: '每资源最多片段数（0=不限制），避免单一资源占满结果',
            default: 0,
            minimum: 0,
          },
          enable_reranking: {
            type: 'boolean',
            description: '是否启用重排序',
            default: true,
          },
        },
        required: ['query'],
      },
    },
    {
      name: 'builtin-web_search',
      description: '搜索互联网获取实时/最新信息，本地知识库没有答案时使用。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索查询文本' },
          top_k: { type: 'integer', description: '返回结果数量。参数名是 top_k，不是 limit/max_results。', default: 5, minimum: 1, maximum: 20 },
        },
        required: ['query'],
      },
    },
  ],
};
