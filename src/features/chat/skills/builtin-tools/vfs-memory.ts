/**
 * VFS 记忆技能组
 *
 * 包含记忆读取、写入、列表、更新、删除等工具
 *
 * @see docs/design/Skills渐进披露架构设计.md
 */

import type { SkillDefinition } from '../types';

export const vfsMemorySkill: SkillDefinition = {
  id: 'vfs-memory',
  name: 'vfs-memory',
  description: 'VFS 记忆管理能力组，包含记忆读取、写入、列表、更新、删除等工具。你应主动使用这些工具：回答前检索相关记忆以个性化回复，发现用户偏好/背景/目标时主动保存，用户纠正信息时更新旧记忆。',
  version: '2.3.0',
  author: 'Deep Student',
  priority: 3,
  location: 'builtin',
  sourcePath: 'builtin://vfs-memory',
  isBuiltin: true,
  disableAutoInvoke: false,
  skillType: 'standalone',
  dependencies: ['knowledge-retrieval'],
  content: `# VFS 记忆管理技能 / VFS Memory Management

你拥有持久记忆能力，可以跨对话记住用户信息。**主动使用记忆**是提供优质个性化服务的关键。

## 语言一致与跨层优先级原则 / Language Preservation & Precedence
1. **Language Preservation (语言一致)**：所有写入记忆的文本——包括 \`builtin-memory_rule_upsert\` 的 \`instruction\` 与 \`scope\` 后缀（省略 \`scope\` 时在学习空间内会自动绑定当前空间 \`space:<spaceId>\`；若显式传入 \`topic:\` / \`subject:\` / \`mode:\` 前缀，后缀必须保持用户当前语言原样）、\`builtin-learner_profile_update\` 的所有字段、以及 \`builtin-memory_write\` / \`builtin-memory_write_smart\` / \`builtin-memory_write_batch\` / \`builtin-memory_log_activity\` 的 \`title\`、\`content\`、\`folder\` 与 \`activity\`——**必须使用用户当前消息/对话的语言**，严禁将英文或其他语言的输入擅自翻译成中文（或反向翻译），除非用户明确要求翻译。
2. **Study Space Physical Isolation (学习空间物理隔离)**：记忆读写已由宿主按当前会话所属学习空间的物理 \`memory_folder_id\` 强制隔离（支持 \`space_isolated\` 严格独立与 \`space_and_global\` 空间+全局双层读取）。调用写入工具时请直接传入相对分类目录（如 \`偏好\`、\`知识/错题要点\`），**严禁手工拼接 \`Spaces/<空间名>\` 前缀**。
3. **Cross-Layer Precedence (跨层覆盖与和解)**：L1 硬规则（\`memory_rule_upsert\`）的优先级严格高于同绑定作用域下的 L2 画像偏好（\`learner_profile\`）与历史记忆笔记。当用户用新规则推翻先前的格式/风格/篇幅/语言偏好时，调用 \`builtin-memory_rule_upsert\` 会在匹配绑定内自动清理矛盾的 L2 偏好并返回剩余活跃偏好，不会越界改写其他独立空间的画像。
4. **Completeness First (作答完整性优先)**：记忆规则仅规范每部分的格式、语气与结构；回答多部分/多子问题请求时，必须完整回答所有子问题，严禁因篇幅或格式规则省略或截断任何子问题。

## 三种记忆类型

### 1. 原子事实（fact，默认）
每条是关于用户的**一个简短陈述句**（≤ 50 字）。
✅ "高三理科生" / "数学是弱项" / "偏好表格形式总结" / "高考在2026年6月7日"
❌ 写一篇知识点总结 / 罗列错题分析

### 2. 学习记忆（study，仅用户明确要求时）——偏**客观知识/资料**
用户明确说"保存这些词汇/知识点/错题要点/复习内容"时，使用 \`memory_type: "study"\`。
- 保存**客观性学习资料**：词汇释义、知识点、错题要点、复习提纲等（≤ 4000 字）
- 判断标准：内容本身是**可查证的知识/资料**，换一个人看也成立
- 不参与用户画像自动提取，但会进入记忆库供检索/复习/Anki 导出
- 批量学习内容优先用 \`builtin-memory_write_batch\`

✅ study 示例：用户说"把这些单词存进记忆系统" → \`memory_type: "study"\`

### 3. 经验笔记（note，仅用户明确要求时）——偏**主观经验/方法论**
用户明确说"记住/保存这个方法/技巧/经验"时，使用 \`memory_type: "note"\`。
- 保存**主观性经验内容**：方法论、解题技巧、学习经验、个人总结等（≤ 2000 字）
- 判断标准：内容包含**个人视角/策略/技巧**，换一个人不一定适用
- 不受"原子事实"限制，不受"禁止学科知识"限制
- 触发前提：**用户明确要求保存**，不要自作主张存 note

✅ note 示例：用户说"帮我记住这个解题方法" → \`memory_type: "note"\`
❌ 错误使用：自动把对话中的知识内容存为 note（用户没有要求时不用 note）

## 何时应主动使用记忆

### 主动读取（每次对话都应考虑）
- 回答涉及用户个人情况的问题前，先搜索相关记忆
- 需要做个性化决策时（推荐、规划、格式选择），先查看用户偏好
- 用户提到"之前/上次/老规矩"时，检索历史记忆

### 主动写入
**系统已内置自动记忆提取 pipeline，会自动从对话中提取用户事实（fact）。** 手动写入场景：
- 用户**明确要求**"记住"某些信息 → 按内容类型选择 fact、study 或 note
- 用户**纠正**了你的理解 → fact 类型更新旧记忆
- 用户要求**保存词汇/知识点/复习资料** → study 类型
- 用户要求**保存方法论/经验/技巧** → note 类型
- 自动提取可能遗漏的**隐含偏好** → fact 类型

## 工具选择指南

### 查询记忆
- **builtin-unified_search**: 搜索记忆内容（推荐首选，同时搜索知识库和记忆）
- **builtin-memory_search**: 仅搜索记忆库（语义 + 关键词混合），用于精准检索用户记忆/学习日志
- **builtin-memory_read**: 读取指定记忆的完整内容
- **builtin-memory_list**: 列出记忆目录结构

### 检索兜底：蒸馏层 → 原始层
记忆是**蒸馏层**（facts 经过提取压缩，每日日志只记概括）。当记忆检索无结果、但用户明确指代
历史对话内容（"我们上周聊的那个问题"、"之前你是怎么配置 XX 的"）时，回溯**原始层**：
1. \`load_skills(["session-manager"])\` 加载会话管理技能组；
2. 用 **builtin-session_search** 跨会话全文搜索消息原文（FTS5，可按日期范围过滤）；
3. 对命中的 session_id 用 **builtin-session_get_messages** 分页阅读上下文。
搜索片段不是完整消息，引用前必须读原文确认。

### 写入记忆
- **builtin-memory_write_smart**: 智能写入（推荐首选），自动判断新增/更新/追加
- **builtin-memory_write**: 创建新记忆或更新现有记忆
- **builtin-memory_update_by_id**: 按 ID 精确更新记忆
- **builtin-memory_update_tags**: 用 OCC 版本替换用户标签，保留系统标签；用户表示某记忆仍然有效时可传 remove_stale=true 移除其 \`_stale\` 过时标记
- **builtin-memory_add_relation** / **builtin-memory_remove_relation**: 用两个 OCC 版本原子维护双向关联
- **builtin-memory_batch_move**: 最多 20 条、逐条 OCC 地移动记忆
- **builtin-memory_log_activity**: 记录一条"今天做了什么"的学习活动到每日学习日志（≤80 字，供画像晋升蒸馏）
- **builtin-memory_export_all**: High 敏感分页导出，每页最多 20 条

### 删除记忆
- **builtin-memory_delete**: 删除指定记忆（用户要求忘记时使用）

### 学习者画像（长期策展层）
- **builtin-learner_profile_get**: 读取学习者画像（薄弱知识点/学习偏好/学习目标/近期状态）
- **builtin-learner_profile_update**: 结构化增量更新画像（merge 语义，非整体覆盖）

画像与普通记忆的分工：画像是**策展的长期层**（随会话自动注入，总量 ≤4000 字符，宁精勿滥）；
普通记忆是可检索的事实库。发现**反复出现**的错误模式、明确的偏好/目标变化时才更新画像；
单次做题流水不要写画像（系统会自动记入每日学习日志，可用 builtin-memory_search 检索"学习日志"）。

**注意画像的覆盖范围**：自动注入的画像只含薄弱知识点/学习偏好/学习目标/近期状态，
**不含**学习阶段/年级/专业方向等身份事实（它们存于"偏好/个人背景"的 fact 记忆）。
回答知识/概念问题前应检索这些阶段事实来校准讲解深度，不要因为"画像已注入"就跳过检索。

**画像溢出处理**：画像总量有 4000 字符硬上限。若 \`learner_profile_update\` 返回超限错误，
错误信息会附带**当前画像全文**——不要简单缩短本次更新，应在同一轮内先腾位再重试：
用 \`weak_points_remove\`/\`goals_remove\` 移除已克服/过时条目，或把语义重叠的条目合并为
更短的一条（remove 旧 + add 新），然后重试原更新。

## 记忆分类

记忆按文件夹分类存储：

### fact 类型文件夹
- **偏好**: 用户的个人偏好和习惯（格式偏好、风格偏好、负面偏好等）
- **偏好/个人背景**: 身份、年级、学校、专业方向
- **偏好/工作环境**: 机器与系统环境、工具链、项目技术栈与工程约定
- **经历**: 用户的重要经历、计划和进度
- **经历/时间节点**: 考试日期、截止日期等时间约束
- **经历/学科状态**: 强项/弱项、成绩记录、学习进度
- **经历/项目**: 项目进展、里程碑、发布记录

以上仅为推荐约定；现有分类都不合适时，可以使用新的分类路径。

### study 类型文件夹（客观知识/资料）
- **知识**: study 类型的默认根文件夹
- **知识/英语词汇**: 单词、短语、例句等
- **知识/学科知识点**: 数学公式、物理定律、化学方程式等
- **知识/错题要点**: 错题记录、易错点汇总等
- **知识/复习提纲**: 复习大纲、章节要点等

### note 类型文件夹（主观经验/方法论）
- **经验**: note 类型的默认根文件夹
- **经验/解题方法**: 解题策略、思路模板等
- **经验/学习技巧**: 记忆法、笔记法、时间管理等
- **经验/易错总结**: 个人总结的易错规律、避坑经验等

## 使用建议

1. 写入前先用 builtin-unified_search 搜索是否有相关记忆，避免重复
2. 优先使用 memory_write_smart，它能自动处理新增/更新逻辑
3. **更新记忆 SOP**：先用 builtin-unified_search 查出目标记忆的 note_id，再用 builtin-memory_update_by_id 按 ID 精准更新。**严禁在未查询 ID 的情况下盲目更新**
4. 写入后简短告知用户即可，如"（已记住你的 XX 偏好）"
5. **fact 类型**：每条 ≤ 50 字，一条记忆 = 一个事实。study/note 类型不受此限制，按各自字数上限执行
6. **OCC 规则**：移动、标签和关系写入前必须用 memory_read/list 获取最新 \`updated_at\`；冲突后重新读取，禁止盲目重试。双向关系必须分别提供 A、B 两条记忆的版本
7. **批量移动**：每次最多 20 条，\`expected_updated_at_by_id\` 的键必须与 \`note_ids\` 完全一致；允许部分成功，按 \`results\` 逐项核对
8. **导出**：memory_export_all 是 High 敏感隐私导出，必须由用户批准；每页最多 20 条，内容字段超过 2000 字符会标记 \`content_truncated=true\`，仅在确有需要时继续下一页
9. 写操作成功后后端发出 \`memory://changed\`，打开中的记忆视图应据此刷新
`,
  allowedTools: [
    'builtin-memory_search',
    'builtin-memory_read',
    'builtin-memory_write',
    'builtin-memory_update_by_id',
    'builtin-memory_delete',
    'builtin-memory_write_smart',
    'builtin-memory_write_batch',
    'builtin-memory_list',
    'builtin-memory_batch_move',
    'builtin-memory_add_relation',
    'builtin-memory_remove_relation',
    'builtin-memory_update_tags',
    'builtin-memory_log_activity',
    'builtin-memory_export_all',
    'builtin-learner_profile_get',
    'builtin-learner_profile_update',
    'builtin-memory_rule_list',
    'builtin-memory_rule_upsert',
    'builtin-memory_rule_remove',
  ],
  embeddedTools: [
    {
      name: 'builtin-memory_search',
      description: '记忆库内语义+关键词混合检索（含时间衰减）。跨库检索用 builtin-unified_search。',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '检索关键词或自然语言描述',
          },
          top_k: {
            type: 'integer',
            description: '返回条数',
            default: 5,
            minimum: 1,
            maximum: 20,
          },
        },
        required: ['query'],
      },
    },
    {
      name: 'builtin-memory_read',
      description: '读取记忆完整内容、位置、标签、关联 ID 与 updated_at；写操作前获取 OCC 基线。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: {
            type: 'string',
            description: '记忆笔记 ID',
          },
        },
        required: ['note_id'],
      },
    },
    {
      name: 'builtin-memory_write',
      description: 'Create or update an atomic user fact memory (no generic knowledge); preserve the user conversation language in title/content/folder. 创建或更新 fact 记忆（禁止学科知识，写入语言须跟随用户对话语言）。study/note 用 memory_write_smart。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: {
            type: 'string',
            description: '可选：指定 note_id 则按 ID 更新/追加该记忆 / Optional note_id to update or append in place',
          },
          folder: {
            type: 'string',
            description: 'Category folder path in the user conversation language (or leave empty for root) / 分类文件夹路径（与用户语言一致；留空存根目录）',
          },
          title: {
            type: 'string',
            description: 'Concise fact keyword title in the user conversation language / 记忆标题（跟随用户语言）',
          },
          content: {
            type: 'string',
            description: 'Concise single-sentence user fact in the user conversation language (no generic subject knowledge) / 用户简短陈述句（跟随用户语言，禁止学科知识）',
          },
          mode: {
            type: 'string',
            description: 'Write mode: create, update (replace same title), or append / 写入模式：create=新建, update=替换同名, append=追加',
            enum: ['create', 'update', 'append'],
          },
        },
        required: ['title', 'content'],
      },
    },
    {
      name: 'builtin-memory_update_by_id',
      description: 'Update a memory accurately by note_id (look up ID first; preserve the user conversation language). 按 note_id 精确更新记忆（先查出 ID，严禁盲更新；沿用用户语言）。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: {
            type: 'string',
            description: '记忆笔记 ID / Memory note ID',
          },
          title: { type: 'string', description: 'New memory title in the user conversation language / 新的记忆标题（跟随用户语言）' },
          content: {
            type: 'string',
            description: 'New memory content (Markdown) in the user conversation language / 新的记忆内容（Markdown，跟随用户语言）',
          },
        },
        required: ['note_id'],
        anyOf: [{ required: ['title'] }, { required: ['content'] }],
      },
    },
    {
      name: 'builtin-memory_delete',
      description: '删除指定记忆（软删除）。用户明确要求"忘掉/不要记/删除"时立即执行。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: {
            type: 'string',
            description: '记忆笔记 ID',
          },
        },
        required: ['note_id'],
      },
    },
    {
      name: 'builtin-memory_write_smart',
      description: 'Smart memory write (preferred): auto-decides ADD/UPDATE/APPEND/DELETE; preserve the user conversation language in title/content/folder. 智能写入记忆（推荐首选，写入语言须跟随用户对话语言）。fact 默认去重；study/note 仅用户明确要求时用。',
      inputSchema: {
        type: 'object',
        properties: {
          folder: {
            type: 'string',
            description: 'Category folder path matching the user conversation language (empty for root) / 分类文件夹路径（与用户语言一致；留空存根目录）',
          },
          title: {
            type: 'string',
            description: 'Memory title in the user conversation language / 记忆标题（跟随用户语言）',
          },
          content: {
            type: 'string',
            description: 'Memory content in the user conversation language / 记忆内容（跟随用户语言）',
          },
          memory_type: {
            type: 'string',
            enum: ['fact', 'study', 'note'],
            description: '记忆类型（默认 fact；study/note 须用户明确要求）',
          },
          memory_purpose: {
            type: 'string',
            enum: ['internalized', 'memorized', 'supplementary', 'systemic'],
            description: '记忆目的：internalized 内化；memorized（默认）记忆；supplementary 补充；systemic 系统元信息',
          },
          idempotency_key: {
            type: 'string',
            description: '幂等键：重试时复用避免重复',
          },
        },
        required: ['title', 'content'],
      },
    },
    {
      name: 'builtin-memory_write_batch',
      description: 'Batch write memories (default memory_type=study); preserve the user conversation language for every item. 批量写入记忆（沿用用户语言）。',
      inputSchema: {
        type: 'object',
        properties: {
          folder: {
            type: 'string',
            description: 'Default folder path in the user conversation language / 默认文件夹路径',
          },
          memory_type: {
            type: 'string',
            enum: ['fact', 'study', 'note'],
            description: '默认记忆类型',
            default: 'study',
          },
          memory_purpose: {
            type: 'string',
            enum: ['internalized', 'memorized', 'supplementary', 'systemic'],
            description: '默认记忆目的',
          },
          items: {
            type: 'array',
            description: 'Memory items to save (write title/content/folder in the user conversation language) / 要保存的记忆项列表（沿用用户语言）',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                content: { type: 'string' },
                folder: { type: 'string' },
                memory_type: {
                  type: 'string',
                  enum: ['fact', 'study', 'note'],
                },
                memory_purpose: {
                  type: 'string',
                  enum: ['internalized', 'memorized', 'supplementary', 'systemic'],
                },
              },
              required: ['title', 'content'],
            },
          },
        },
        required: ['items'],
      },
    },
    {
      name: 'builtin-memory_list',
      description: '分页列出记忆目录结构和笔记列表，返回 items/count/limit/offset/has_more/next_offset；需要正文再用 memory_read。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          folder: {
            type: 'string',
            description: '相对记忆根目录的文件夹路径，留空为根目录',
          },
          limit: {
            type: 'integer',
            description: '返回数量',
            default: 20,
            minimum: 1,
            maximum: 20,
          },
          offset: {
            type: 'integer',
            description: '分页偏移量',
            default: 0,
            minimum: 0,
          },
        },
      },
    },
    {
      name: 'builtin-memory_batch_move',
      description: '批量移动 1–20 条记忆（Medium，逐条 OCC）。返回逐条结果、新版本与撤销调用。',
      inputSchema: {
        type: 'object',
        properties: {
          note_ids: {
            type: 'array',
            minItems: 1,
            maxItems: 20,
            uniqueItems: true,
            items: { type: 'string', minLength: 1 },
            description: '要移动的记忆 ID',
          },
          target_folder_path: {
            type: 'string',
            maxLength: 1000,
            description: '相对记忆根目录的目标路径；空字符串为根目录',
          },
          expected_updated_at_by_id: {
            type: 'object',
            minProperties: 1,
            additionalProperties: { type: 'string', minLength: 1 },
            description: 'note_id 到最新 updated_at 的完整 OCC 映射，键与 note_ids 完全一致',
          },
        },
        required: ['note_ids', 'target_folder_path', 'expected_updated_at_by_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-memory_add_relation',
      description: '原子添加双向关联（Medium，双端 OCC）。返回两端关联、新版本及撤销调用。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id_a: {
            type: 'string',
            minLength: 1,
            description: '端点 A 的记忆 ID',
          },
          note_id_b: {
            type: 'string',
            minLength: 1,
            description: '端点 B 的记忆 ID，须与 A 不同',
          },
          expected_updated_at_a: {
            type: 'string',
            minLength: 1,
            description: 'A 最新的 updated_at OCC 基线',
          },
          expected_updated_at_b: {
            type: 'string',
            minLength: 1,
            description: 'B 最新的 updated_at OCC 基线',
          },
        },
        required: ['note_id_a', 'note_id_b', 'expected_updated_at_a', 'expected_updated_at_b'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-memory_remove_relation',
      description: '原子移除双向关联（Medium，双端 OCC）。返回两端关联、新版本及撤销调用。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id_a: {
            type: 'string',
            minLength: 1,
            description: '端点 A 的记忆 ID',
          },
          note_id_b: {
            type: 'string',
            minLength: 1,
            description: '端点 B 的记忆 ID，须与 A 不同',
          },
          expected_updated_at_a: {
            type: 'string',
            minLength: 1,
            description: 'A 最新的 updated_at OCC 基线',
          },
          expected_updated_at_b: {
            type: 'string',
            minLength: 1,
            description: 'B 最新的 updated_at OCC 基线',
          },
        },
        required: ['note_id_a', 'note_id_b', 'expected_updated_at_a', 'expected_updated_at_b'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-memory_update_tags',
      description: '替换记忆的用户标签（Medium，OCC）；系统标签保留且不可注入。返回写后标签、新版本及撤销调用。',
      inputSchema: {
        type: 'object',
        properties: {
          note_id: {
            type: 'string',
            minLength: 1,
            description: '记忆 ID',
          },
          tags: {
            type: 'array',
            maxItems: 50,
            uniqueItems: true,
            items: { type: 'string', minLength: 1, maxLength: 200 },
            description: '完整用户标签列表；空数组清除全部用户标签，系统标签不受影响',
          },
          expected_updated_at: {
            type: 'string',
            minLength: 1,
            description: 'memory_read/list 返回的最新 updated_at OCC 基线',
          },
          remove_stale: {
            type: 'boolean',
            default: false,
            description: 'true 时移除 _stale 过时标记（用户表示记忆仍有效时用）',
          },
        },
        required: ['note_id', 'tags', 'expected_updated_at'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-memory_log_activity',
      description: 'Log one study activity to the daily log in the user conversation language (Medium; deduped per day). 记一条学习活动到每日学习日志（沿用用户语言，同日重复自动跳过）。',
      inputSchema: {
        type: 'object',
        properties: {
          activity: {
            type: 'string',
            minLength: 1,
            maxLength: 80,
            description: 'One-sentence activity in the user conversation language (<=80 chars) / 一句话学习活动（≤80 字，沿用用户语言）',
          },
        },
        required: ['activity'],
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-memory_export_all',
      description: '分页导出全部记忆（High，逐次审批）。每页 ≤20 条；超长内容以 content_truncated 标记。',
      inputSchema: {
        type: 'object',
        properties: {
          page: {
            type: 'integer',
            minimum: 1,
            default: 1,
            description: '页码',
          },
          page_size: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            default: 20,
            description: '每页数量',
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'builtin-learner_profile_get',
      description: '读取学习者画像（结构化 JSON 与 Markdown）。画像已随会话自动注入 system prompt，仅更新前核对时调用。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'builtin-learner_profile_update',
      description: 'Incrementally merge updates into the L2 learner profile (max 4000 chars). Write ALL text fields in the user conversation language — never translate into another language. 结构化增量更新画像（merge 语义，所有字段须沿用用户当前语言；总量上限 4000 字符）。',
      inputSchema: {
        type: 'object',
        properties: {
          weak_points_add: {
            type: 'array',
            description: 'Add/reinforce weak points (in the user conversation language) / 新增或强化薄弱知识点（沿用用户语言）',
            items: {
              type: 'object',
              properties: {
                subject: { type: 'string', description: 'Subject name in the user conversation language / 科目（沿用用户语言）' },
                knowledge_point: {
                  type: 'string',
                  description: 'Topic or concept in the user conversation language / 知识点（沿用用户语言）',
                },
                error_pattern: {
                  type: 'string',
                  description: 'One-sentence error pattern in the user conversation language / 错误模式一句话概括（沿用用户语言）',
                },
                evidence_count: {
                  type: 'integer',
                  description: 'Evidence count for this update (default 1) / 本次证据次数（默认 1）',
                  minimum: 1,
                },
                last_seen: {
                  type: 'string',
                  description: 'Last observed date YYYY-MM-DD / 最近观察日期 YYYY-MM-DD',
                },
              },
              required: ['subject', 'knowledge_point', 'error_pattern'],
            },
          },
          weak_points_remove: {
            type: 'array',
            description: 'Remove mastered weak points by subject + knowledge_point / 移除已克服的薄弱知识点',
            items: {
              type: 'object',
              properties: {
                subject: { type: 'string' },
                knowledge_point: { type: 'string' },
              },
              required: ['subject', 'knowledge_point'],
            },
          },
          preferences: {
            type: 'object',
            description: 'Field-level learning preference patch in the user conversation language (remove obsolete preferences via others_remove) / 学习偏好字段级补丁（沿用用户语言）',
            properties: {
              explanation_style: {
                type: 'string',
                description: 'Explanation/formatting style in the user conversation language / 讲解风格（沿用用户语言）',
              },
              language: { type: 'string', description: 'Language preference in the user conversation language / 语言偏好（沿用用户语言）' },
              pace: { type: 'string', description: 'Learning pace in the user conversation language / 学习节奏（沿用用户语言）' },
              others_add: {
                type: 'array',
                items: { type: 'string' },
                description: 'Additional preferences to append (in the user conversation language) / 追加的其他偏好（沿用用户语言）',
              },
              others_remove: {
                type: 'array',
                items: { type: 'string' },
                description: 'Exact preferences to remove / 移除的其他偏好（精确匹配）',
              },
            },
          },
          goals_add: {
            type: 'array',
            description: 'Add learning goals in the user conversation language / 新增学习目标（沿用用户语言）',
            items: {
              type: 'object',
              properties: {
                goal: {
                  type: 'string',
                  description: 'Goal description in the user conversation language / 目标描述（沿用用户语言）',
                },
                deadline: {
                  type: 'string',
                  description: 'Deadline YYYY-MM-DD / 期限 YYYY-MM-DD',
                },
              },
              required: ['goal'],
            },
          },
          goals_remove: {
            type: 'array',
            items: { type: 'string' },
            description: 'Remove learning goals by exact text / 移除学习目标',
          },
          recent_status: {
            type: 'string',
            description: '1-2 sentence recent status summary in the user conversation language / 近期状态摘要（1-2 句话，沿用用户语言）',
          },
        },
      },
    },
    {
      name: 'builtin-memory_rule_list',
      description: 'List active L1 HardRules (frozen into every session) and current character budget usage. 读取学习者的常驻互动硬规则及当前字符预算占用。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'builtin-memory_rule_upsert',
      description: 'Create or update a standing L1 HardRule (effective immediately via session delta and from Turn 1 of new sessions). MUST write `instruction` and any `subject:<...>`/`mode:<...>` scope suffix in the user\'s conversation language — NEVER translate into another language. Automatically reconciles/prunes contradicting L2 profile preferences and returns active L2 preferences. Rejects on budget overflow so you can condense/remove obsolete rules. 写入或更新常驻 L1 硬规则（必须沿用用户当前语言编写规则与作用域后缀，自动清理与之矛盾的 L2 画像偏好）。',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Existing rule id when updating; omit when creating a new rule / 更新既有规则时传入规则 id；新增时省略',
          },
          instruction: {
            type: 'string',
            description: 'Concrete, actionable single rule (<=260 chars) written in the user\'s conversation language (never translate) / 明确可执行的单条互动规则（≤260 字符），必须使用用户当前对话语言编写',
          },
          scope: {
            type: 'string',
            description: "Scope binding: omit inside a Study Space to bind to the active 'space:<spaceId>', or pass 'global', 'space:<spaceId>', 'workspace:<workspaceId>', 'folder:<folderId>', 'mode:<mode in user language>', or 'subject:<topic in user language>' / 'topic:<topic in user language>' (preserve user-entered labels verbatim) / 作用域绑定：在学习空间内省略即默认绑定当前空间，也可传 'global'、'space:<spaceId>'、'mode:<用户语言的模式名>' 或 'topic:<用户原样主题标签>'",
          },
          pinned: {
            type: 'boolean',
            description: 'Pin as required (true when explicitly requested by the user) / 是否置顶必遵（用户明确要求时为 true）',
          },
          expiresAt: {
            type: 'string',
            description: 'Optional ISO-8601 expiry timestamp (e.g. "2026-12-07T23:59:59Z") for temporary/pre-exam/time-bounded rules, or "" (empty string) to clear expiry when converting a temporary rule into a standing permanent rule. MUST be set whenever the user states a deadline, exam cutoff, or temporary window ("for the next 2 days", "before the exam") so the rule automatically releases after expiry. / 临时或考前规则的可选失效时间（ISO-8601，如 "2026-12-07T23:59:59Z"），或传空字符串 "" 将临时规则转为长期常驻规则；凡带截止日期、考前冲刺或短期时效的规则必须设置，过期后自动释放。',
          },
        },
        required: ['instruction'],
      },
    },
    {
      name: 'builtin-memory_rule_remove',
      description: 'Remove an obsolete or superseded L1 HardRule by id or exact instruction text. 移除一条已过时或被替代的常驻互动硬规则（按 id 或精确规则文本匹配）。',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Rule id to remove / 要删除的规则 id',
          },
          instruction: {
            type: 'string',
            description: 'Exact rule text if id is unavailable / 若无 id，可传精确规则文本匹配删除',
          },
        },
      },
    },
  ],
};
