/**
 * 间隔重复与今日冲刺复习计划技能组
 *
 * 调用后端 FSRS 智能间隔重复与今日冲刺调度服务，支持查看空间冲刺就绪度、
 * 编排可执行今日冲刺队列、查询到期题目复习、为错题/题目安排复习计划、
 * 提交复习结果、查看复习统计，以及为精读笔记设定到期复习日期。
 *
 * @see docs/design/Skills渐进披露架构设计.md
 */

import type { SkillDefinition } from '../types';

export const reviewPlanningSkill: SkillDefinition = {
  id: 'review-planning',
  name: 'review-planning',
  description:
    '间隔重复与今日冲刺复习能力组（FSRS 记忆调度）：查看学习空间考期就绪度与预算、生成可一键启动的今日冲刺队列（含闪卡、错题与思维导图挖空）、查询到期题目复习项、为题目集/错题安排复习计划、提交复习评分、查看复习统计，以及设置或清除笔记到期复习日期。当用户说“安排复习/今天该复习什么/开始今日冲刺/帮我制定复习计划/记不住”时使用。',
  version: '1.1.0',
  author: 'Deep Student',
  priority: 7,
  location: 'builtin',
  sourcePath: 'builtin://review-planning',
  isBuiltin: true,
  disableAutoInvoke: false,
  skillType: 'standalone',
  content: `# 间隔重复与今日冲刺复习技能

系统基于 **FSRS 自适应间隔重复模型**估算每个学习条目的记忆稳定性与难度，在即将遗忘的临界点动态安排下次复习时间（每次调度的真实间隔与下次复习日期以工具返回值为准，严禁向用户承诺固定的硬编码天数序列）。同时提供跨题型**今日冲刺（Daily Sprint）**编排能力，按目标考期与每日时长预算统一筛选高收益闪卡、到期错题与思维导图薄弱节点。

## 核心概念

- **今日冲刺（Daily Sprint）**：结合学习空间的考期与每日时长预算，筛选最高收益的闪卡、错题与导图挖空节点；调用 \`builtin-daily_sprint_build\` 会生成真实的 \`planSessionId\`，并在消息卡片下方提供「开始今日冲刺」按钮，直接打开同一份预编排队列
- **exam_id（题目集 ID）**：即 qbank 工具返回的 \`session_id\`，一个题目集对应一批题目
- **question_id / card_id**：题目的两种 ID；qbank_batch_import 返回 \`new_card_ids\`（card_id），
  review 工具两种都接受
- **plan_id**：单题复习计划 ID，来自 review_get_due / review_schedule 的返回
- **quality（0-5 评分）**：0=完全不记得，1-2=错误，3=勉强正确，4=良好，5=完美回忆；提交后 FSRS 会根据历史表现返回真实的 \`new_interval_days\` 与 \`next_review_date\`
- **笔记到期复习日期（study_review_date）**：通过 \`builtin-note_set_review_date\` 设置在笔记属性上，驱动笔记待复习视图提醒；注意它本身不会自动把笔记变成今日冲刺条目，只有 \`builtin-daily_sprint_build\` 实际返回的条目才属于今日冲刺队列

## 工具选择指南

### 今日冲刺与考前就绪度（优先用于“今天练什么 / 考前冲刺”）
- **builtin-daily_sprint_get**: 查看当前或指定学习空间的生效考期、每日冲刺时长预算、预测提取率与待复习构成（Low，只读）
- **builtin-daily_sprint_build**: 按生效考期与时长预算生成真实的今日冲刺队列（返回 \`planSessionId\`、预计分钟数、入选与顺延数量，并在界面渲染一键启动按钮；常规预览默认关闭实时变式生成 \`enable_ai_variants=false\`）

### 安排题目复习（写操作）
- **builtin-review_schedule**: 为指定题目（question_ids 或 card_ids）创建 FSRS 复习计划
- **builtin-review_plan_generate**: 为整个题目集一键生成复习计划

### 执行单题复习（对话内问答）
- **builtin-review_get_due**: 查询今日/指定日期前到期的题目复习项（含题目内容预览）
- **builtin-review_submit**: 提交一次复习结果（0-5 评分），由 FSRS 计算并返回下次复习日期

### 笔记复习提醒（写操作）
- **builtin-note_set_review_date**: 为指定笔记设置或清除到期复习日期（\`YYYY-MM-DD\` 或 \`null\`），保留原有掌握度与自定义属性

### 统计概览
- **builtin-review_stats**: 题目复习统计（各状态数量、到期/逾期、正确率；可选日历热力图）

### 管理单个计划
- **builtin-review_suspend**: 暂停计划，之后不再出现在到期队列中
- **builtin-review_resume**: 恢复已暂停计划，并重新排到今天
- **builtin-review_delete**: 永久删除计划（High；必须先用 ask_user 明确确认）

## 典型工作流

### A. 今日冲刺规划与启动
1. 先调用 \`builtin-daily_sprint_get\` 查看学习空间的生效考期、每日预算与各题型待复习数量
2. 需要生成今日可执行队列时，调用 \`builtin-daily_sprint_build\`（默认不开启实时 AI 变式，除非用户明确要求）
3. 根据返回的真实 \`selectedCount\`、\`totalEstimatedMinutes\`、\`deferredCount\` 向用户说明今日安排：
   - 若 \`empty=false\`，引导用户直接点击消息下方的「开始今日冲刺」按钮进入练习
   - 若 \`empty=true\`，如实告知当前范围今日待复习已清零，并给出下一步建议（如导入新资料、从笔记生成卡片或调整学习空间范围）

### B. 错题入库后立刻安排复习（与 qbank-tools / essay-grading 衔接）
1. 上游产生错题：
   - 试卷分析/刷题错题 → \`builtin-qbank_batch_import\` 返回 \`session_id\` + \`new_card_ids\`
   - 作文批改（essay-grading）→ 把批改指出的错误点整理为改错题后同样经 qbank_batch_import 入库
2. \`builtin-review_schedule\`（exam_id=session_id, card_ids=new_card_ids）
3. 根据返回的 \`plans_preview\` 中的真实 \`next_review_date\` 告知用户首次复习时间，可随时问“今天该复习什么”

### C. 对话内逐题复习
1. \`builtin-review_get_due\` 查到期项（含题目预览）
2. 逐题向用户提问（需要完整题面时用 \`builtin-qbank_get_question\`）
3. 用户作答后按表现调用 \`builtin-review_submit\`（quality 0-5），并按返回的 \`next_review_date\` 反馈排期结果
4. 全部完成后用 \`builtin-review_stats\` 给出小结

### D. 停止或恢复单题复习
1. 从 \`review_get_due\` 的结果取得准确 \`plan_id\` 和 \`updatedAt\`
2. 临时停止时调用 \`builtin-review_suspend\`；之后使用暂停结果返回的新 \`updatedAt\` 调 \`builtin-review_resume\`
3. 永久删除时必须先 \`load_skills(["ask-user"])\`，再用 \`builtin-ask_user\` 列明计划并确认“永久删除”
4. 只有用户明确确认后才调用 \`builtin-review_delete\`；审批通过后不可恢复

## quality 评分指导（替用户判断时）

- 答案完全正确且流畅 → 5
- 正确但犹豫/耗时长 → 4
- 勉强正确或部分正确 → 3
- 错误但看到答案能想起来 → 2
- 错误且答案感觉陌生 → 1
- 完全没印象 → 0

## 注意事项

- review_schedule 对已有计划的题目自动跳过（幂等），可放心重复调用
- 临时停止优先 suspend，不要用 delete 代替；delete 是不可恢复的 High 操作
- submit/suspend/resume/delete 以及 note_set_review_date 都必须使用刚读取工具返回的准确 ID 与 \`updatedAt\`；不要猜测 ID 或复用过期版本
- 日期参数统一使用 YYYY-MM-DD 格式；空队列是合法结果，切勿虚构不存在的冲刺条目
`,
  allowedTools: [
    'builtin-review_get_due',
    'builtin-review_schedule',
    'builtin-review_plan_generate',
    'builtin-review_submit',
    'builtin-review_stats',
    'builtin-review_suspend',
    'builtin-review_resume',
    'builtin-review_delete',
    'builtin-daily_sprint_get',
    'builtin-daily_sprint_build',
    'builtin-note_set_review_date',
  ],
  embeddedTools: [
    {
      name: 'builtin-review_get_due',
      description:
        '查询到期复习项（默认今天，含题目预览与 plan_id）。拿到清单后逐题考察用户，作答后用 review_submit 提交评分。',
      inputSchema: {
        type: 'object',
        properties: {
          exam_id: { type: 'string', description: '题目集 ID，不传查所有题目集' },
          until_date: { type: 'string', description: '截止日期 YYYY-MM-DD，默认今天' },
          status: {
            type: 'array',
            items: { type: 'string' },
            description: '状态筛选：new/learning/reviewing/graduated/suspended',
          },
          difficult_only: { type: 'boolean', description: '只看困难题（连续失败 ≥3 次）' },
          limit: { type: 'integer', default: 20, minimum: 1, maximum: 100, description: '返回数量上限' },
          offset: { type: 'integer', default: 0, minimum: 0, description: '分页偏移量' },
        },
      },
    },
    {
      name: 'builtin-review_schedule',
      description:
        '为指定题目批量创建 FSRS 复习计划。question_ids 与 card_ids 至少传一项；已有计划的题目自动跳过，返回真实首次复习日期。错题入库后应立即调用形成复习闭环。',
      inputSchema: {
        type: 'object',
        properties: {
          exam_id: { type: 'string', description: '题目集 ID（即 qbank 返回的 session_id）' },
          question_ids: { type: 'array', items: { type: 'string' }, description: '题目 ID 列表' },
          card_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '卡片 ID 列表（qbank_batch_import 返回的 new_card_ids）',
          },
        },
        required: ['exam_id'],
      },
    },
    {
      name: 'builtin-review_plan_generate',
      description:
        '为整个题目集一键生成 FSRS 复习计划；已有计划的题目自动跳过。返回创建统计与今日到期数。',
      inputSchema: {
        type: 'object',
        properties: {
          exam_id: { type: 'string', description: '题目集 ID（即 qbank 返回的 session_id）' },
        },
        required: ['exam_id'],
      },
    },
    {
      name: 'builtin-review_submit',
      description:
        '提交一次复习结果，FSRS 根据回忆质量计算并返回下次复习日期。先读取计划并携带其 updatedAt 作 expected_updated_at；plan_id 与 question_id 二选一。',
      inputSchema: {
        type: 'object',
        properties: {
          plan_id: { type: 'string', description: '复习计划 ID（优先，来自 review_get_due）' },
          question_id: { type: 'string', description: '题目 ID（无 plan_id 时自动解析）' },
          quality: {
            type: 'integer',
            minimum: 0,
            maximum: 5,
            description: '评分：0=完全不记得, 1-2=错误, 3=勉强正确, 4=良好, 5=完美回忆',
          },
          expected_updated_at: {
            type: 'string',
            minLength: 1,
            description: '计划读取结果中的 updatedAt，防止覆盖并发更新',
          },
          user_answer: { type: 'string', description: '本次作答内容，记入复习历史' },
          time_spent_seconds: { type: 'integer', minimum: 0, description: '本次复习耗时秒数' },
        },
        required: ['quality', 'expected_updated_at'],
      },
    },
    {
      name: 'builtin-review_stats',
      description:
        '复习统计概览：各状态计划数、今日到期/逾期、困难题数、正确率；include_calendar=true 附带按日日历热力图。',
      inputSchema: {
        type: 'object',
        properties: {
          exam_id: { type: 'string', description: '题目集 ID，不传返回全局统计' },
          include_calendar: { type: 'boolean', default: false, description: '是否附带日历热力图数据' },
          start_date: { type: 'string', description: '日历起始日期 YYYY-MM-DD' },
          end_date: { type: 'string', description: '日历结束日期 YYYY-MM-DD' },
        },
      },
    },
    {
      name: 'builtin-review_suspend',
      description:
        '暂停复习计划（Medium），之后不再进入到期队列，可用 review_resume 恢复。参数须来自刚读取的计划。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          plan_id: { type: 'string', minLength: 1, description: '复习计划 ID（来自 review_get_due）' },
          expected_updated_at: { type: 'string', minLength: 1, description: '读取计划时返回的 updatedAt' },
        },
        required: ['plan_id', 'expected_updated_at'],
      },
    },
    {
      name: 'builtin-review_resume',
      description:
        '恢复已暂停的复习计划（Medium）并重新排到今天；参数须用 suspend/get_due 返回的准确值。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          plan_id: { type: 'string', minLength: 1, description: '已暂停的复习计划 ID' },
          expected_updated_at: { type: 'string', minLength: 1, description: '读取计划时返回的 updatedAt' },
        },
        required: ['plan_id', 'expected_updated_at'],
      },
    },
    {
      name: 'builtin-review_delete',
      description:
        '永久删除复习计划（High，不可恢复）。调用前必须经 builtin-ask_user 取得明确确认，并携带读取计划时的 updatedAt。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          plan_id: { type: 'string', minLength: 1, description: '要永久删除的复习计划 ID' },
          expected_updated_at: { type: 'string', minLength: 1, description: '读取计划时返回的 updatedAt' },
        },
        required: ['plan_id', 'expected_updated_at'],
      },
    },
    {
      name: 'builtin-daily_sprint_get',
      description:
        '查看今日冲刺就绪度与生效配置（Low，只读）：返回目标考期、每日冲刺时长预算、预测提取率，以及闪卡、到期错题、思维导图薄弱节点的待复习数量。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          space_id: {
            anyOf: [{ type: 'string' }, { const: null }],
            description: '学习空间 ID（group_xxx）；省略时使用当前会话所在学习空间，传 null 查看全局汇总',
          },
          root_folder_id: {
            type: 'string',
            description: '可选：限定统计的资源库根文件夹 ID（fld_xxx）',
          },
          exam_date: {
            type: 'string',
            description: '可选：临时覆盖考期测算（YYYY-MM-DD，不修改已保存设置）',
          },
          sprint_budget_minutes: {
            type: 'integer',
            minimum: 5,
            maximum: 120,
            description: '可选：临时覆盖每日冲刺时长预算（5–120 分钟）',
          },
          default_deck_id: {
            type: 'string',
            description: '可选：限定记忆卡组 ID',
          },
        },
      },
    },
    {
      name: 'builtin-daily_sprint_build',
      description:
        '按生效考期与每日预算生成真实的今日冲刺队列（默认 Low；enable_ai_variants=true 时为 Medium）。返回真实 planSessionId、预计分钟数、入选/顺延数量，并在聊天卡片中提供一键启动同一份预编排队列的按钮。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          space_id: {
            anyOf: [{ type: 'string' }, { const: null }],
            description: '学习空间 ID（group_xxx）；省略时使用当前会话所在学习空间，传 null 跨全部空间编排',
          },
          root_folder_id: {
            type: 'string',
            description: '可选：限定冲刺范围的根文件夹 ID（fld_xxx）',
          },
          exam_date: {
            type: 'string',
            description: '可选：本次冲刺临时使用的考期（YYYY-MM-DD）',
          },
          sprint_budget_minutes: {
            type: 'integer',
            minimum: 5,
            maximum: 120,
            description: '可选：本次冲刺时长预算（5–120 分钟）',
          },
          default_deck_id: {
            type: 'string',
            description: '可选：限定记忆卡组 ID',
          },
          enable_ai_variants: {
            type: 'boolean',
            default: false,
            description: '是否为高频错题实时生成变式题（默认 false，仅在用户明确要求变式训练时开启）',
          },
          max_live_variants: {
            type: 'integer',
            minimum: 0,
            maximum: 10,
            description: '实时变式题数量上限',
          },
        },
      },
    },
    {
      name: 'builtin-note_set_review_date',
      description:
        '设置或清除精读笔记的到期复习日期（Medium）。须先读取笔记获取最新 updatedAt 作 expected_updated_at；自动保留掌握度与自定义属性。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          note_id: {
            type: 'string',
            minLength: 1,
            description: '笔记 ID（note_xxx）',
          },
          date: {
            anyOf: [{ type: 'string' }, { const: null }],
            description: '下次复习日期 YYYY-MM-DD；传 null 清除到期复习提醒',
          },
          expected_updated_at: {
            type: 'string',
            minLength: 1,
            description: '读取笔记时返回的最新 updatedAt，用于防止覆盖并发修改',
          },
        },
        required: ['note_id', 'date', 'expected_updated_at'],
      },
    },
  ],
};
