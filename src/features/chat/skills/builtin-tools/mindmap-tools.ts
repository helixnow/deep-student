/**
 * Chat V2 - 思维导图技能组
 *
 * 专门用于创建和编辑思维导图的技能
 * 前置依赖：learning-resource（提供资源列表、读取等基础能力）
 */

import type { JsonSchemaProperty, SkillDefinition } from '../types';

const SEMANTIC_ANCHOR_FIELDS: Record<string, JsonSchemaProperty> = {
  kind: { type: 'string', enum: ['pdf', 'media', 'note', 'mindmap', 'qbank', 'custom'] },
  resourceId: { type: 'string' },
  page: { type: 'integer', minimum: 1 },
  quote: { type: 'string' },
  startMs: { type: 'integer', minimum: 0 },
  endMs: { type: 'integer', minimum: 0 },
  blockId: { type: 'string' },
  heading: { type: 'string' },
  nodeId: { type: 'string' },
  questionId: { type: 'string' },
  namespace: { type: 'string' },
  locator: { type: 'string' },
  label: { type: 'string' },
};

const SEMANTIC_ANCHOR_SCHEMA: JsonSchemaProperty = {
  type: 'object',
  description: '出处语义锚点（pdf:page/quote, media:startMs/endMs, note:blockId/heading, mindmap:nodeId, qbank:questionId, custom:namespace/locator）',
  properties: SEMANTIC_ANCHOR_FIELDS,
  required: ['kind', 'resourceId'],
};

const EXCERPT_SLOT_SCHEMA: JsonSchemaProperty = {
  type: 'object',
  description: '复合卡片摘录槽（text/image/media/qbank）',
  properties: {
    id: { type: 'string' },
    kind: { type: 'string', enum: ['text', 'image', 'media', 'qbank'] },
    text: { type: 'string' },
    imageDataUrl: { type: 'string' },
    imageAssetId: { type: 'string' },
    startMs: { type: 'integer', minimum: 0 },
    endMs: { type: 'integer', minimum: 0 },
    questionId: { type: 'string' },
    anchor: {
      type: 'object',
      description: '同 anchors 项（kind/resourceId 必填）',
      properties: {
        kind: { type: 'string', enum: ['pdf', 'media', 'note', 'mindmap', 'qbank', 'custom'] },
        resourceId: { type: 'string' },
      },
      required: ['kind', 'resourceId'],
    },
    sourceTitle: { type: 'string' },
    createdAt: { type: 'number' },
  },
  required: ['anchor'],
};

const NODE_IMAGE_SCHEMA: JsonSchemaProperty = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    src: { type: 'string' },
    name: { type: 'string' },
    width: { type: 'number' },
    height: { type: 'number' },
  },
  required: ['src'],
};

const NODE_LEARNING_FIELD_PROPERTIES: Record<string, JsonSchemaProperty> = {
  anchors: { type: 'array', description: '出处锚点；[]/null 清除', items: SEMANTIC_ANCHOR_SCHEMA },
  excerpts: { type: 'array', description: '多源摘录槽；[]/null 清除', items: EXCERPT_SLOT_SCHEMA },
  cardNote: { type: 'string', description: '卡片批注；""/null 清除' },
  isFlashcard: { type: 'boolean', description: '投影为 FSRS 闪卡' },
  priority: { type: 'integer', minimum: 1, maximum: 6, description: '优先级 1–6' },
  progress: { type: 'number', minimum: 0, maximum: 100, description: '进度 0–100' },
  href: { type: 'string', description: '超链接（http/https/mailto）' },
  images: { type: 'array', description: '节点内嵌图片', items: NODE_IMAGE_SCHEMA },
};

const NODE_LEARNING_FIELD_COMPACT: Record<string, JsonSchemaProperty> = {
  anchors: { type: 'array', description: '同 root.anchors', items: { type: 'object' } },
  excerpts: { type: 'array', description: '同 root.excerpts', items: { type: 'object' } },
  cardNote: { type: 'string' },
  isFlashcard: { type: 'boolean' },
  priority: { type: 'integer', minimum: 1, maximum: 6 },
  progress: { type: 'number', minimum: 0, maximum: 100 },
  href: { type: 'string' },
  images: { type: 'array', description: '同 root.images', items: { type: 'object' } },
};

const SUMMARY_BRACES_SCHEMA: JsonSchemaProperty = {
  type: 'array',
  description: '同父兄弟区间归纳总结大括号 `}`；无效或单节点条目会被过滤',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '大括号 ID（缺省自动生成）' },
      parentId: { type: 'string', description: '所属父节点 ID' },
      startChildId: { type: 'string', description: '起始兄弟节点 ID' },
      endChildId: { type: 'string', description: '结束兄弟节点 ID' },
      label: { type: 'string', description: '归纳总结标题' },
    },
    required: ['parentId', 'startChildId', 'endChildId', 'label'],
  },
};

export const mindmapToolsSkill: SkillDefinition = {
  id: 'mindmap-tools',
  name: 'mindmap-tools',
  description: '思维导图创建、编辑与文件导入能力。当用户明确要求创建思维导图、知识导图、脑图，或要求把上传的 .xmind/.opml/.mm/.mmap/Markdown 等文件导入为思维导图时使用。',
  version: '1.0.0',
  author: 'Deep Student',
  location: 'builtin',
  sourcePath: 'builtin://mindmap-tools',
  isBuiltin: true,
  // 前置依赖：需要先加载 learning-resource 技能
  dependencies: ['learning-resource'],
  content: `
# 思维导图技能

你现在拥有创建和编辑思维导图的能力。

## 工作流程

### 从附件或学习空间资源导入思维导图

当用户上传了思维导图文件（.xmind / .opml / .mm / .mmap / .md / .txt / .json），或要求把当前学习空间（含目录导入与跨空间挂载）中的导图文件转换为可编辑导图时：

1. **调用 \`builtin-mindmap_import\`**：传入导图文件的 resourceId（file_/att_/res_ 格式，支持当前会话附件、本会话刚导入的目录文件及当前学习空间授权资源）
2. 工具会在后端校验权限后解析文件（标题/备注/层级/关联线），转换为知识导图落库到目标文件夹或当前学习空间根目录
3. 返回结果包含 \`importStats\`（节点数、被丢弃的图片/概要数）——**如实向用户汇报丢弃项**
4. 使用返回的 \`versionId\` 以 \`[思维导图:mv_xxx:标题]\` 格式引用

### 创建思维导图

1. **分析用户需求**：理解用户想要的主题和结构
2. **设计节点层级**：
   - 根节点：主题
   - 一级节点：主要分类（3-7个为宜）
   - 子节点：具体内容
3. **丰富视觉表达**（重要！创建时就应该做）：
   - 用 \`bgColor\` 为每个**一级分支设置不同的主题色**，让分支间一目了然
   - 对核心概念/关键节点使用 \`fontWeight: "bold"\` 加粗
   - 为需要补充说明的节点添加 \`note\` 备注
   - 推荐一级分支配色（柔和色系，适配深浅主题）：
     \`"#4FC3F7"\`(蓝) \`"#81C784"\`(绿) \`"#FFB74D"\`(橙) \`"#E57373"\`(红) \`"#BA68C8"\`(紫) \`"#4DB6AC"\`(青) \`"#FFD54F"\`(黄)
4. **调用 builtin-mindmap_create 工具**：按参数结构直接传入完整 JSON 对象，检查节点文本中的双引号、换行已转义，嵌套数组和对象都已闭合。不要将对象包成 Markdown 或字符串。
5. **在回复中使用版本引用格式**：工具返回结果中包含 \`versionId\`（mv_xxx 格式），使用 \`[思维导图:返回的versionId:标题]\` 引用。版本引用是不可变的，确保每次展示的内容与创建时一致。

### 整体编辑思维导图

当需要重构整棵导图结构时：

1. **获取现有内容**：先用 \`builtin-resource_read\` 读取导图
2. **修改节点结构**：根据用户要求增删改节点
3. **调用 builtin-mindmap_update 工具**：传入完整的新 content

### 细粒度编辑节点（推荐）

当用户要求修改节点属性（颜色、高亮、加粗、备注、挖空、标记完成等），或增删少量节点时，
使用 \`builtin-mindmap_edit_nodes\`，**无需读取完整 JSON**，更高效：

**操作类型**：
- \`update_node\`: 修改节点属性（文本、样式、备注、完成状态、挖空区间、关联资源等）
- \`add_node\`: 在指定父节点下添加子节点
- \`delete_node\`: 删除节点
- \`move_node\`: 移动节点到新父节点下

**示例 — 将节点设为红色高亮+加粗+添加备注**：
\`\`\`json
{
  "mindmap_id": "mm_xxx",
  "operations": [
    {
      "type": "update_node",
      "node_id": "n1",
      "patch": {
        "style": { "bgColor": "#ff6b6b", "fontWeight": "bold" },
        "note": "这是重点内容"
      }
    }
  ]
}
\`\`\`

**示例 — 批量操作**：
\`\`\`json
{
  "mindmap_id": "mm_xxx",
  "operations": [
    { "type": "update_node", "node_id": "n1", "patch": { "completed": true } },
    { "type": "update_node", "node_id": "n2", "patch": { "style": { "textColor": "#ff0000" } } },
    { "type": "add_node", "parent_id": "n3", "data": { "text": "新子节点" } },
    { "type": "delete_node", "node_id": "n4" }
  ]
}
\`\`\`

**示例 — 修改关联线（跨分支连线）**：顶层 \`associations\` 字段整体替换全部关联线
（传 \`[]\` 清除；只改关联线时 \`operations\` 传空数组 \`[]\`）：
\`\`\`json
{
  "mindmap_id": "mm_xxx",
  "operations": [],
  "associations": [
    { "source": "n1-2", "target": "n3-1", "label": "相互依赖" }
  ]
}
\`\`\`

## 工具说明

### builtin-mindmap_create

创建新思维导图，必须提供 title 和 content。

**创建示例**（注意：一级分支带颜色 + 关键节点加粗 + 备注）：

\`\`\`json
{
  "title": "Python 基础",
  "content": {
    "version": "1.0",
    "root": {
      "id": "root",
      "text": "Python 基础",
      "style": {"fontWeight": "bold"},
      "children": [
        {"id": "n1", "text": "数据类型", "style": {"bgColor": "#4FC3F7", "fontWeight": "bold"}, "children": [
          {"id": "n1-1", "text": "int / float", "note": "整数和浮点数", "children": []},
          {"id": "n1-2", "text": "str", "note": "不可变序列，支持切片", "style": {"fontWeight": "bold"}, "children": []},
          {"id": "n1-3", "text": "list / tuple", "children": []},
          {"id": "n1-4", "text": "dict / set", "children": []}
        ]},
        {"id": "n2", "text": "控制流", "style": {"bgColor": "#81C784", "fontWeight": "bold"}, "children": [
          {"id": "n2-1", "text": "if / elif / else", "children": []},
          {"id": "n2-2", "text": "for 循环", "note": "可配合 enumerate、zip 使用", "children": []},
          {"id": "n2-3", "text": "while 循环", "children": []},
          {"id": "n2-4", "text": "异常处理", "style": {"fontWeight": "bold"}, "note": "try/except/finally", "children": []}
        ]},
        {"id": "n3", "text": "函数", "style": {"bgColor": "#FFB74D", "fontWeight": "bold"}, "children": [
          {"id": "n3-1", "text": "def 定义", "children": []},
          {"id": "n3-2", "text": "参数类型", "note": "位置参数、关键字参数、*args、**kwargs", "children": []},
          {"id": "n3-3", "text": "lambda 表达式", "children": []},
          {"id": "n3-4", "text": "装饰器", "style": {"fontWeight": "bold"}, "note": "@decorator 语法糖", "children": []}
        ]}
      ]
    },
    "meta": {"createdAt": "2026-01-01T00:00:00Z"}
  }
}
\`\`\`

**节点结构规范**：
- \`id\`: 唯一标识符（如 root, n1, n2, n2-1）
- \`text\`: 节点显示文本
- \`children\`: 子节点数组（无子节点时为空数组 \`[]\`）
- \`note\`: 节点备注（可选，显示在节点文本下方，用于补充说明）
- \`completed\`: 是否标记完成（可选，布尔值，显示为删除线样式）
- \`style\`: 节点样式（可选），包含：
  - \`bgColor\`: 背景色/高亮色（hex 如 "#4FC3F7"）— **创建时一级分支必须设置**
  - \`textColor\`: 文字颜色（hex 如 "#ff0000"）
  - \`fontWeight\`: "bold" 或 "normal" — **关键概念建议加粗**
  - \`fontSize\`: 字体大小（数字，像素值）
- \`blankedRanges\`: 背诵挖空区间（可选），如 [{"start": 0, "end": 3}]
- \`refs\`: 关联的 VFS 资源引用列表（可选），每项包含：
  - \`sourceId\`: 资源业务 ID（如 note_xxx, file_xxx, mm_xxx 等，通过 resource_list/resource_search 获取）
  - \`type\`: 资源类型（note / file / mindmap / table 等）
  - \`name\`: 显示名称（快照，用于离线显示）
- \`anchors\`: 摘录出处语义锚点列表（可选，PDF 页码、音视频时间戳、笔记块、题库题目等）
- \`excerpts\`: 复合卡片多源摘录槽列表（可选，支持图文/时间片/题库引用归并）
- \`cardNote\`: 复合卡片个人理解批注（可选）
- \`isFlashcard\`: 是否投影为 FSRS 闪卡（可选，布尔值）
- \`priority\`: 优先级徽标（可选，1–6，1 最高）
- \`progress\`: 进度百分比（可选，0–100）
- \`href\`: 安全超链接（可选，仅 http/https/mailto）
- \`images\`: 内嵌图片列表（可选，每项含 \`src\` 与可选 \`name\`/\`width\`/\`height\`）

**归纳总结大括号（summaries）**：content 顶层可选字段，表示同父连续兄弟区间的归纳总结 \`}\`：
- \`parentId\` / \`startChildId\` / \`endChildId\` / \`label\`（\`id\` 可选）

**关联线（associations）**：content 顶层可选字段，表示跨分支的自由连线（非父子边）：

\`\`\`json
{
  "version": "1.0",
  "root": { ... },
  "associations": [
    { "source": "n1-2", "target": "n3-1", "label": "相互依赖" }
  ]
}
\`\`\`

- \`source\` / \`target\`: 端点节点 ID（必填，必须是导图中存在的节点）
- \`label\`: 连线标签（可选）
- \`id\`: 可选，缺省由后端自动生成；指向不存在节点的关联线会被过滤

### 关联资源到节点

当用户要求将学习资源（笔记、文件、其他导图等）关联到某个节点时：

1. **获取资源 ID**：先用 \`builtin-resource_list\` 或 \`builtin-resource_search\` 查找目标资源，获取其 \`id\` 和 \`type\`
2. **通过 edit_nodes 关联**：使用 \`update_node\` 的 \`patch.refs\` 字段设置关联
3. 传 \`refs: []\` 可清除节点上的所有关联

**示例 — 给节点关联一个笔记和一个文件**：
\`\`\`json
{
  "mindmap_id": "mm_xxx",
  "operations": [
    {
      "type": "update_node",
      "node_id": "n1",
      "patch": {
        "refs": [
          { "sourceId": "note_abc", "type": "note", "name": "第一章笔记" },
          { "sourceId": "file_xyz", "type": "file", "name": "参考资料.pdf" }
        ]
      }
    }
  ]
}
\`\`\`

### builtin-mindmap_update

更新已有导图（整体替换），需要 mindmap_id：

\`\`\`json
{
  "mindmap_id": "mm_xxx",
  "title": "新标题（可选）",
  "content": "{...新的完整 MindMapDocument JSON...}"
}
\`\`\`

### builtin-mindmap_edit_nodes

细粒度编辑节点（推荐用于局部修改），无需读取完整 JSON。
详见上方"细粒度编辑节点"章节。

## 引用格式（重要！）

创建或编辑完成后，**必须**在回复中使用引用让用户可以直接点击查看。

**★ 核心规则：始终使用工具返回的 \`versionId\`（mv_xxx 格式）作为引用 ID，不要使用 mm_xxx。**
版本引用（mv_xxx）指向不可变的内容快照，确保每条消息中的引用永远展示该时刻的内容，不会因后续编辑而变化。

- \`[思维导图:mv_xxx:标题]\` - **推荐格式**，使用工具返回的 versionId
- \`[思维导图:mv_xxx]\` - 无标题版本
- \`[思维导图:mv_xxx#节点文字:标题]\` - **讲解导图中具体内容时应当使用**：在 ID 后紧跟 \`#节点文字\`（或节点 ID），点击后会直接定位并高亮该节点（不带节点时只能打开整张导图）；节点文字中不要出现半角冒号 \`:\`

如果用户要求“对比新旧版本 / 展示某个历史版本”，先调用 \`builtin-mindmap_versions\` 获取版本 ID，再引用对应 \`mv_*\`。
如果用户要求“告诉我具体改了什么 / diff 结果”，调用 \`builtin-mindmap_diff_versions\` 并基于返回的 \`summary/changes\` 解释差异。

**示例回复**（假设 create 工具返回 versionId 为 mv_abc123）：
> 我已为你创建了关于 Python 的知识导图 [思维导图:mv_abc123:Python基础]，包含了基础语法、数据结构和常用库三个主要分支。点击可查看和编辑。

## 最佳实践

1. **控制首次创建规模**（极重要！）：
   - 首次创建时，一级分支 3-5 个，每个一级分支下最多 3-5 个二级节点，二级以下**不展开**
   - 总节点数控制在 **30 个以内**，避免 JSON 过大导致生成失败
   - 如果主题内容多（如"高中生物学"、"数据结构与算法"），先创建**骨架导图**（一级+少量二级），创建成功后再用 \`builtin-mindmap_edit_nodes\` 的 \`add_node\` 逐步补充子节点
2. **节点数量适中**：每层 3-5 个节点最易阅读
3. **层级不宜过深**：建议不超过 3 层
4. **文本简洁**：每个节点文本控制在 10 字以内
5. **ID 命名规范**：使用有意义的前缀（如 n1, n1-1, n1-1-1）
6. **善用样式增强可读性**（创建时就应做到）：
   - 一级分支**必须**设置不同 bgColor 区分类别
   - 核心概念、易错点用 \`fontWeight: "bold"\` 加粗突出
   - 需要补充说明的知识点添加 \`note\` 备注（note 比增加子节点更节省空间）
   - 推荐柔和色板：\`#4FC3F7\` \`#81C784\` \`#FFB74D\` \`#E57373\` \`#BA68C8\` \`#4DB6AC\` \`#FFD54F\`
7. **局部修改用 edit_nodes**：修改颜色/备注/加粗等属性时，优先使用 edit_nodes 而非 update
8. **整体重构用 update**：需要大幅调整结构时，使用 update 传入完整 JSON
9. **关联资源**：当用户要求将笔记、文件等关联到某个节点时，先用 resource_list/resource_search 查找资源获取 ID，再用 edit_nodes 的 update_node 设置 refs
`,
  allowedTools: [
    'builtin-mindmap_create',
    'builtin-mindmap_update',
    'builtin-mindmap_delete',
    'builtin-mindmap_edit_nodes',
    'builtin-mindmap_versions',
    'builtin-mindmap_diff_versions',
    'builtin-mindmap_import',
  ],
  embeddedTools: [
    {
      name: 'builtin-mindmap_create',
      description: '创建知识导图（不要用文本画图）。返回 versionId（mv_xxx），回复中用 [思维导图:versionId:标题] 引用。',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '导图标题' },
          description: { type: 'string', description: '导图描述' },
          content: {
            type: 'object',
            description: 'MindMapDocument 对象',
            properties: {
              version: { type: 'string', description: '固定 "1.0"' },
              root: {
                type: 'object',
                description: '根节点',
                properties: {
                  id: { type: 'string', description: '根节点用 "root"' },
                  text: { type: 'string', description: '节点文本' },
                  note: { type: 'string', description: '节点备注' },
                  completed: { type: 'boolean', description: '标记完成' },
                  style: {
                    type: 'object',
                    description: '节点样式',
                    properties: {
                      bgColor: { type: 'string', description: '背景色/高亮色（hex）' },
                      textColor: { type: 'string', description: '文字颜色（hex）' },
                      fontSize: { type: 'number', description: '字体大小' },
                      fontWeight: {
                        type: 'string',
                        enum: ['normal', 'bold'],
                        description: '加粗',
                      },
                    },
                  },
                  blankedRanges: {
                    type: 'array',
                    description: '背诵挖空区间',
                    items: {
                      type: 'object',
                      properties: {
                        start: { type: 'number', description: '起始（含）' },
                        end: { type: 'number', description: '结束（不含）' },
                      },
                      required: ['start', 'end'],
                    },
                  },
                  refs: {
                    type: 'array',
                    description: '关联的 VFS 资源引用（用 resource_list/search 获取）',
                    items: {
                      type: 'object',
                      properties: {
                        sourceId: { type: 'string', description: '资源业务 ID' },
                        type: { type: 'string', description: '资源类型（note/file/mindmap 等）' },
                        name: { type: 'string', description: '显示名称（快照）' },
                      },
                      required: ['sourceId', 'type', 'name'],
                    },
                  },
                  ...NODE_LEARNING_FIELD_PROPERTIES,
                  children: {
                    type: 'array',
                    description: '子节点数组',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', description: '唯一 ID' },
                        text: { type: 'string', description: '节点文本' },
                        note: { type: 'string', description: '节点备注' },
                        completed: { type: 'boolean', description: '标记完成' },
                        style: {
                          type: 'object',
                          description: '节点样式',
                          properties: {
                            bgColor: { type: 'string', description: '背景色/高亮色（hex）' },
                            textColor: { type: 'string', description: '文字颜色（hex）' },
                            fontSize: { type: 'number', description: '字体大小' },
                            fontWeight: {
                              type: 'string',
                              enum: ['normal', 'bold'],
                              description: '加粗',
                            },
                          },
                        },
                        blankedRanges: {
                          type: 'array',
                          description: '背诵挖空区间',
                          items: {
                            type: 'object',
                            properties: {
                              start: { type: 'number', description: '起始（含）' },
                              end: { type: 'number', description: '结束（不含）' },
                            },
                            required: ['start', 'end'],
                          },
                        },
                        refs: {
                          type: 'array',
                          description: '关联的 VFS 资源引用',
                          items: {
                            type: 'object',
                            properties: {
                              sourceId: { type: 'string', description: '资源业务 ID' },
                              type: { type: 'string', description: '资源类型' },
                              name: { type: 'string', description: '显示名称' },
                            },
                            required: ['sourceId', 'type', 'name'],
                          },
                        },
                        ...NODE_LEARNING_FIELD_COMPACT,
                        children: { type: 'array', description: '子节点数组', items: { type: 'object' } },
                      },
                      required: ['id', 'text', 'children'],
                    },
                  },
                },
                required: ['id', 'text', 'children'],
              },
              meta: {
                type: 'object',
                description: '元数据',
                properties: {
                  createdAt: { type: 'string', description: '创建时间' },
                },
              },
              associations: {
                type: 'array',
                description: '跨分支关联线；非法端点连线会被过滤',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', description: '缺省自动生成' },
                    source: { type: 'string', description: '源节点 ID' },
                    target: { type: 'string', description: '目标节点 ID' },
                    label: { type: 'string', description: '连线标签' },
                  },
                  required: ['source', 'target'],
                },
              },
              summaries: SUMMARY_BRACES_SCHEMA,
            },
            required: ['version', 'root'],
          },
          folder_id: { type: 'string', description: '存放文件夹 ID' },
        },
        required: ['title', 'content'],
      },
    },
    {
      name: 'builtin-mindmap_update',
      description: '整体替换更新导图。先用 resource_read 读取，修改后传完整新 content。',
      inputSchema: {
        type: 'object',
        properties: {
          mindmap_id: { type: 'string', description: '导图 ID（mm_xxx）' },
          title: { type: 'string', description: '新标题' },
          description: { type: 'string', description: '新描述' },
          content: {
            oneOf: [
              { type: 'string', description: 'JSON 字符串' },
              {
                type: 'object',
                description: '对象格式',
              },
            ],
            description: '完整 MindMapDocument（字符串或对象）',
          },
        },
        required: ['mindmap_id'],
      },
    },
    {
      name: 'builtin-mindmap_delete',
      description: '软删除指定思维导图及其关联资源。',
      inputSchema: {
        type: 'object',
        properties: {
          mindmap_id: {
            type: 'string',
            description: '要删除的导图 ID（mm_xxx）',
          },
        },
        required: ['mindmap_id'],
      },
    },
    {
      name: 'builtin-mindmap_edit_nodes',
      description:
        '细粒度批量编辑导图节点：改属性、增删移节点，无需传完整 JSON。先用 resource_read 了解节点 ID。',
      inputSchema: {
        type: 'object',
        properties: {
          mindmap_id: {
            type: 'string',
            description: '导图 ID（mm_xxx）',
          },
          operations: {
            type: 'array',
            description: '批量操作，按顺序执行',
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['update_node', 'add_node', 'delete_node', 'move_node'],
                  description: '操作类型',
                },
                node_id: {
                  type: 'string',
                  description: '目标节点 ID（update/delete/move 必需）',
                },
                parent_id: {
                  type: 'string',
                  description: '父节点 ID（add_node 必需）',
                },
                new_parent_id: {
                  type: 'string',
                  description: '新父节点 ID（move_node 必需）',
                },
                index: {
                  type: 'number',
                  description: '插入位置（默认末尾）',
                },
                patch: {
                  type: 'object',
                  description: '更新内容（update_node 使用）',
                  properties: {
                    text: { type: 'string', description: '节点文本' },
                    note: {
                      type: 'string',
                      description: '节点备注；传 "" 清除',
                    },
                    completed: { type: 'boolean', description: '是否标记完成' },
                    collapsed: { type: 'boolean', description: '是否折叠' },
                    style: {
                      type: 'object',
                      description: '节点样式（与现有合并）',
                      properties: {
                        bgColor: {
                          type: 'string',
                          description: '背景色（hex），传 null 清除',
                        },
                        textColor: {
                          type: 'string',
                          description: '文字颜色（hex），传 null 清除',
                        },
                        fontSize: { type: 'number', description: '字体大小' },
                        fontWeight: {
                          type: 'string',
                          enum: ['normal', 'bold'],
                          description: '字重',
                        },
                      },
                    },
                    blankedRanges: {
                      type: 'array',
                      description: '背诵挖空区间；传 [] 清除',
                      items: {
                        type: 'object',
                        properties: {
                          start: {
                            type: 'number',
                            description: '起始（含）',
                          },
                          end: {
                            type: 'number',
                            description: '结束（不含）',
                          },
                        },
                        required: ['start', 'end'],
                      },
                    },
                    refs: {
                      type: 'array',
                      description: '关联的 VFS 资源引用；传 [] 清除',
                      items: {
                        type: 'object',
                        properties: {
                          sourceId: { type: 'string', description: '资源业务 ID' },
                          type: { type: 'string', description: '资源类型（note/file/mindmap 等）' },
                          name: { type: 'string', description: '显示名称（快照）' },
                        },
                        required: ['sourceId', 'type', 'name'],
                      },
                    },
                    ...NODE_LEARNING_FIELD_PROPERTIES,
                  },
                },
                data: {
                  type: 'object',
                  description: '新节点数据（add_node 使用）',
                  properties: {
                    text: { type: 'string', description: '节点文本' },
                    note: { type: 'string', description: '节点备注' },
                    completed: { type: 'boolean', description: '是否标记完成' },
                    style: {
                      type: 'object',
                      description: '节点样式',
                      properties: {
                        bgColor: { type: 'string', description: '背景色/高亮色（hex）' },
                        textColor: { type: 'string', description: '文字颜色（hex）' },
                        fontSize: { type: 'number', description: '字体大小' },
                        fontWeight: {
                          type: 'string',
                          enum: ['normal', 'bold'],
                          description: '加粗',
                        },
                      },
                    },
                    blankedRanges: {
                      type: 'array',
                      description: '背诵挖空区间',
                      items: {
                        type: 'object',
                        properties: {
                          start: { type: 'number' },
                          end: { type: 'number' },
                        },
                        required: ['start', 'end'],
                      },
                    },
                    refs: {
                      type: 'array',
                      description: '关联的 VFS 资源引用',
                      items: {
                        type: 'object',
                        properties: {
                          sourceId: { type: 'string', description: '资源业务 ID' },
                          type: { type: 'string', description: '资源类型' },
                          name: { type: 'string', description: '显示名称' },
                        },
                        required: ['sourceId', 'type', 'name'],
                      },
                    },
                    ...NODE_LEARNING_FIELD_PROPERTIES,
                    children: {
                      type: 'array',
                      description: '子节点数组（支持嵌套）',
                      items: { type: 'object' },
                    },
                  },
                },
              },
              required: ['type'],
            },
          },
          associations: {
            type: 'array',
            description:
              '整体替换跨分支关联线：传 [] 清除，不传保持现状',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: '缺省自动生成' },
                source: { type: 'string', description: '源节点 ID' },
                target: { type: 'string', description: '目标节点 ID' },
                label: { type: 'string', description: '连线标签' },
              },
              required: ['source', 'target'],
            },
          },
          summaries: SUMMARY_BRACES_SCHEMA,
        },
        required: ['mindmap_id', 'operations'],
      },
    },
    {
      name: 'builtin-mindmap_import',
      description:
        '导入当前会话附件、目录导入条目或当前学习空间（含跨空间挂载）中的导图文件（.xmind/.opml/.mm/.mmap/.md/.txt/.json）为知识导图；解析标题/备注/层级/关联线，样式与图片丢弃并在 importStats 报告。返回 id、versionId 与统计。',
      inputSchema: {
        type: 'object',
        properties: {
          resourceId: {
            type: 'string',
            minLength: 1,
            description: '当前会话或当前学习空间可访问的导图文件资源 ID（file_/att_/res_）',
          },
          title: {
            type: 'string',
            description: '导图标题（缺省取根主题或文件名）',
          },
          targetFolderId: {
            type: 'string',
            description: '存放文件夹 ID（缺省使用当前学习空间根目录或资源库根目录）',
          },
        },
        required: ['resourceId'],
      },
    },
    {
      name: 'builtin-mindmap_versions',
      description: '列出思维导图历史版本，用于查看/对比并在回复中引用 mv_* 版本 ID。',
      inputSchema: {
        type: 'object',
        properties: {
          mindmap_id: {
            type: 'string',
            description: '导图 ID（mm_xxx）',
          },
          limit: {
            type: 'number',
            description: '返回条数（默认 20）',
          },
        },
        required: ['mindmap_id'],
      },
    },
    {
      name: 'builtin-mindmap_diff_versions',
      description: '比较导图两个版本（或历史版本 vs 当前）的结构差异，返回增删改移统计与明细。',
      inputSchema: {
        type: 'object',
        properties: {
          mindmap_id: {
            type: 'string',
            description: '导图 ID（mm_xxx）',
          },
          from_version_id: {
            type: 'string',
            description: '起始版本（默认最新历史）',
          },
          to_version_id: {
            type: 'string',
            description: '目标版本（mv_xxx/current，默认 current）',
          },
          detail_limit: {
            type: 'number',
            description: '明细上限（默认 20，最大 100）',
          },
        },
        required: ['mindmap_id'],
      },
    },
  ],
};
