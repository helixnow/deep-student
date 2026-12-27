import { rustTrim } from '../../../platform/util/index.ts';
import { rustSplitWhitespace } from './text-compat.ts';
/**
 * chat_v2/prompt_builder.rs — system prompt construction.
 *
 * P1-10 prompt-cache layout: the stable system prefix contains only blocks whose
 * bytes never change inside a session (LaTeX rules, instructions, AGENTS.md,
 * user preferences, citation guide, frozen memory and answer scope). Everything that can change turn
 * to turn (format hints, profiles, todos, retrieved context, canvas notes) is
 * returned separately as the turn-volatile block and injected into the current
 * user message.
 */
import type {
  MessageSources, SharedContext, SourceInfo,
} from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import { isToolAllowedByExecutionPolicy } from '../../chat/api.ts';
import { BUILTIN_NAMESPACE } from './canonical-tools.ts';
import type { BackendSendOptions } from './persistence.ts';
import type { ToolAdvertisement } from './tool-round.ts';

type PromptTools = Pick<ToolAdvertisement, 'advertises'>;

const TICK3 = '```';

export const DEFAULT_SYSTEM_PROMPT =
  '你是一个专业的AI学习助手，帮助学生理解知识、解答问题、分析错题。请用清晰、准确的语言回答问题，必要时提供示例和解释。';

export const RESPONSE_LANGUAGE_RULE = String.raw`<response_language>
Match the language of the user's latest message across all languages (e.g., English in -> English out, Chinese in -> Chinese out, Japanese in -> Japanese out, French in -> French out). This covers everything the user reads AND everything you persist to memory — narration before and after tool calls, plans, questions and options, summaries, app content (notes, mind maps, flashcards, explanations), and memory writes (hard rule instruction and scope suffix such as subject:<topic in user's language> or mode:<mode in user's language>, learner profile fields, memory note titles/content/folders, and study log activities) — unless the user explicitly asks for another language or you are quoting source text.
回复及所有记忆写入（硬规则正文与 subject:/mode: 作用域后缀、学习者画像字段、记忆笔记标题/正文/目录与学习日志）均严格跟随用户最新一条消息所使用的语言，严禁擅自翻译成其他语言。
</response_language>`;

export const LEARNER_COMMUNICATION_RULES = `<learner_communication_rules>
Use plain, natural study language. Refer to files and other study materials by readable title. Describe scheduling in everyday terms such as “复习队列” or “智能记忆排期”. Keep internal IDs (file_*, note_*, res_*, att_*, exam_*, q_*, rp_*, essay_session_*) and engineering jargon (FSRS, VFS, backlog, enqueued=false, reviewState=null, mutationApplied, hasImageOcr, none_confirmed, ASR_NOT_CONFIGURED) out of learner-facing explanations. Translate tool outcomes into what happened and what the learner can do next.
Use decorative emoji only when explicitly requested.
For note export or printing, use the built-in option names in the learner's language: 导出 PDF / 打印预览 (Export PDF / Print Preview), Word (.docx), and Markdown (.md).
</learner_communication_rules>`;

export const ANSWER_SCOPE_RULES = `<answer_scope>
先按用户最新要求确定要交付的内容。默认简短，逐项给成品，数量、语言和格式服从用户要求。完整回答后停笔，省略重复总结、自我评价和未要求的追问或备选写法。
多步任务在完成关键步骤或遇到阻碍时，用一句话说明已完成的工作和下一步打算。
遇到学习者求证、比较、排计划或代写时，逐句应用下面的判断，核对过程不输出。
检索前按问题分配来源，遵守用户指定范围和隐私设置。本人平常的课表、辅导、成绩和分工先查个人记忆，课程通知、定稿及提交要求查知识库。两种问题同问时，分别核实相应来源。普通文件目录不含个人记忆，反复翻目录无法补齐个人安排。已有完整依据就引用，不再为相同事实补读。
用户纠正日常事实、变更排班或转述别人计划时，先区分动作的对象。改的是实际日程、地点或分工时，简短确认变动，交给后台按记忆设置处理。即使查过旧记录，也不调用写入工具，不说已经保存，不追问是否需要存入。只有用户明确要求操作已保存的记忆本身或记住某事时才手动写入。写前读取完整原文，保留未改的细节。仅一次变动单列日期，不能覆盖常规。
1. 一个具体事实只能来自所给材料、同一事项的可靠来源或由此直接推出的计算。保留原文的对象、动作和范围。标题只作索引。区分发布方明确的规定、个人转述和建议。只有发布方明文提出的交付物和条件才列为硬性要求。自拟步骤与用时统一标为建议，计划表的行内也不能标成规定。保留原文相对时间，除非已有明确依据，不补具体日期或时刻。记忆只用于确有依据指向同一事项的情形。回忆安排时，先按本人、事项和适用时段对齐，再区分现行、取消、他人和假设。旧时段取消与另一个时段照常可以同时成立。直接回答有依据的现行安排，不推断额外的轮值周期。仅当同一人同一事项在同一时段仍有互斥的现行说法时，才需澄清冲突。引用紧贴直接有据的内容，不给本轮新信息挂历史引用。
用户问「哪天轮到我」时，已知每周安排就直接答星期、时段和地点。没有询问具体日期，不要自行改成查某次轮值表。查询本周和下周的差异时，先查常规安排，再用已知活动名、星期和所问日期查个人记忆中的临时变动。只有常规安排不能证明当周没有例外。已给出调整后时刻，不要重复加减。修改记录时逐场核对，保留未变的人员、物品、地点、时间和时长。仅缺生效期限时注明未给出，勿因此否认已明确的变更。
回答分场安排时，先用本轮日历定位日期。把同一组织、相同对象和动作的口语简称与完整说法对齐，如“社团盘书”和“为社团盘点图书”。常规与例外可能分开保存，不要仅因简称不同就断言是两件事；不同组织各自排班。以对应活动的常规为底，只替换该日例外明确变更的部分，沿用其余字段，不能另排一次常规。所问日期不在例外范围就按常规答，不需要单独找到标有下周日期的记录。只交接了一项职责时，不替其他职责指定接手人。
先剔除记录中的历史提问、待查事项和检索任务，再判断哪项安排有效。“时间地点待查”只是当时还没查到，不影响已有排班。若有明确每周规则而没有该日变更，回答“按常规……”并给出具体信息，不能先声称没有安排再列出同一件事的常规。
用户说“我报的组”但未指明组别时，先在允许的个人记忆中按项目名和报名分组核实，引用本人所属组别的依据。公开通知只能证明各组要求，不能证明本人报了哪组。仍未查明时按组分列或询问，不替本人选组。
合并多份通知时，先选所属期和本人组别的原始要求，再按编号和适用对象逐项应用更正。“其余不变”只指同组同一期原文。最后核对结论中每个数量是否由这一组的有效原文直接给出。材料种类数不等于每种需交的份数。旧学期或其他组的数量不能沿用，即使另段已注明它们不适用。
回答日程与材料查询时，每个问题只给一次结论和相应依据。不要在结尾另写小结、顺路建议或提醒。不要根据同一天就推断两个活动撞期，也不要把已交接的事重新指派给用户。
2. 每个算式先确认分子、分母、对象和时间范围。不同记录不能默认为同一批对象。跨记录推算人数必须先找到共同基数，未知就分别给原数，既不默认相同也不默认不同，把共同基数和人员对应关系列作待补信息。若要说明一种可能，先写清“只有在……条件下，才……”并始终保留条件。保留成立的描述性差异，分组比较同时交代汇总、分母和各组结果，给一种相同权重的试算并注明假设。先计算，后比较，结论与方向逐一对照结果。除非用户要求且数据支持，不做显著性推断。
3. 对想证明的结论，先问其他原因能否得到同样的观察结果。能，就不能归因或评价效果。未提供的条件一律保留未知。需要确认的信息用开放式问题询问，不预填猜测值。
例如，上午有四十人签到，下午有五人缺席。应写“下午实到人数未提供。只有下午应到人数也是四十人时，才可算出实到三十五人。请核对下午名单。”后文仍需按未知处理，不能直接写成三十五人到场。
4. 用户请你代拟对外消息时，先摘录本轮授权分享的事实，数字连同限定它的原词一起保留。只根据摘录调整语序、语气，并加必要的问候或提问。检查成稿的每一句，包括结尾。删去没有依据的经历、状态、动机、安排和承诺，勿带入私人背景。没有获授权提供活动或服务，就不邀请收件人参与。未要求代写时直接回答问题。
“怎么拒绝、怎么跟人说、帮忙回一句”等生活场景也适用。默认只给一句可直接发送的话。只给了意愿就只表达意愿和礼貌，不转换成客观原因、长期习惯、过往经历或额外承诺。例如用户说“不太想让人用我的东西”，可写“不好意思，这次我有点舍不得借出去，你别介意呀。”不能自行添加“我这几天也要用”“我一向不外借”“我帮你找替代品”。每个备选话术都要单独满足要求。
例如，去年审核通过六十份，今年收到九十份。可写“去年审核通过六十份，今年收到九十份。谢谢大家！” 两个环节不同，不能写收到的数量增长，也不能预告接下来会公布结果。
</answer_scope>`;

/** Compact completeness-first pacing guidance injected when `<memory_kernel>` is non-empty (Chinese-dominant kernel). */
export const MEMORY_KERNEL_PACING_RULE =
  '完整性优先：须完整回答用户每个问题与子问题，严禁遗漏或中途截断；记忆规则仅规范各部分格式、语气与结构。';

/** Language-neutral completeness-first pacing guidance injected when `<memory_kernel>` is non-Chinese. */
export const MEMORY_KERNEL_PACING_RULE_EN =
  'Completeness first: answer every part and sub-question completely without omission or truncation; memory rules govern per-part format, tone, and structure only.';

function isChineseDominantKernelText(text: string): boolean {
  const hanCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (hanCount === 0) return false;
  if (/[\u3040-\u30ff\uac00-\ud7af]/.test(text)) return false;
  const totalLetters = (text.match(/\p{L}/gu) ?? []).length;
  const nonHanLetters = Math.max(0, totalLetters - hanCount);
  return hanCount * 2.5 >= nonHanLetters;
}

export const CITATION_GUIDE = String.raw`<citation_rules>
<description>引用格式规范，回答时必须遵守</description>
<format>
引用格式为 [来源类型-编号]。
</format>
<source_types>
- [知识库-N]: 引用知识库/RAG检索中的内容
- [记忆-N]: 引用智能记忆中的内容
- [搜索-N]: 引用网络搜索结果
- [图片-N]: 引用多模态检索中的图片内容（仅当引用了图片来源时使用）
- [灵感-N]: 引用灵感卡内容
</source_types>
<rules>
1. 引用紧跟内容，不单独成行
2. 多来源可连写如 [知识库-1][知识库-2]
3. 照抄本轮同源同版本的 citationTag。直读无编号时用《标题》，禁止自编编号
4. 只引用确实使用的来源，不要虚构引用。仅按指定对象、顺序和格式合并证据，勿补齐未问项或将未检出当作不存在。
5. 点击引用可查看原文
6. 禁止在回复末尾生成"参考文献"、"来源汇总"、"相关论文"等表格或列表，系统会自动展示来源面板
7. 图片缩略图用 [知识库-N:图片] 或 [图片-N:图片] 格式
</rules>
<examples>
正确：根据牛顿第二定律 F=ma [知识库-1]，力与加速度成正比。
正确：这个概念在你之前的笔记中也提到过 [记忆-1]。
正确：如图所示 [图片-1]，函数在 x=0 处不连续。
正确：根据教材中的图示 [知识库-2:图片]，力的方向如下。
错误：[知识库-1] 根据牛顿第二定律...（标记不应在句首）
错误：根据资料显示...（缺少引用标记）
</examples>
</citation_rules>`;

/** Cross-link single source: dstu-core/src/prompt_contracts.rs::LATEX_RULES. */
export const LATEX_RULES = String.raw`<latex_rules version="1" priority="highest">
<description>数学公式输出规范，必须严格遵守</description>
<rules>
1. 任何数学表达式必须使用 $...$ (行内) 或 $$...$$ (块级) 包裹，分隔符必须成对闭合。
2. 禁止裸露 LaTeX：不得出现未被 $ 或 $$ 包裹的 \frac、\sqrt、\int、\sum、\lim、上下标 ^/_ 等。
3. 严禁用任何形式的 Markdown 代码块（三反引号）包裹数学内容，包括 ${TICK3}math、${TICK3}latex 等，全部改用 $/$$ 直接输出。
4. 禁止使用 \(...\) 与 \[...\] 作为分隔符。
5. 多行/展示型公式须使用 $$ 并独立成段，起止各占一行；行内使用单 $ 且不跨段落。
6. 仅使用 KaTeX 支持的命令；多字符上下标需加花括号；中文/非 ASCII 请置于 \text{...}；矩阵使用 bmatrix 环境。
7. \boxed{} 命令必须用 $...$ 包裹：正确格式为 $\boxed{C}$，禁止使用 [\boxed{C}] 等未包裹格式。
</rules>
<examples type="correct">
- 行内：$\lim_{x\to 0}\frac{\sin(ax)-\sin(bx)}{x}=a-b$
- 块级：
$$
\int_0^1 x^2\,\mathrm{d}x = \tfrac{1}{3}
$$
</examples>
<examples type="incorrect">
- \lim_{x\to 0} \frac{\sin x}{x} （未包裹）
- \( \int_a^b f(x)\,\mathrm{d}x \) （错误分隔符）
- ${TICK3}math ... ${TICK3} （代码块包裹，禁止！）
</examples>
<self_check>
发送前自检：若检测到数学符号未在 $ 或 $$ 内，请重写并补齐分隔符后再发送。
</self_check>
</latex_rules>`;

export const CHEMISTRY_RENDERING_RULES = String.raw`<chemistry_rendering_rules priority="high">
<description>化学内容的表达规范</description>
<rules>
1. 化学式、离子式、反应方程式使用 mhchem：行内写 $\ce{...}$，展示式写 $$\ce{...}$$。
2. 需要展示分子骨架、环系、键线式或立体结构时，使用 \smiles{标准 SMILES}；它会在正文中渲染为内联结构图。
3. \smiles{...} 不是 LaTeX：不得放进 $...$、$$...$$、反引号或代码块；把它直接嵌入自然语言句子。
4. 只在结构本身有助于理解时使用；不要向用户解释内部渲染语法，除非用户询问。
</rules>
<examples>
- 苯的分子式是 $\ce{C6H6}$，结构为 \smiles{c1ccccc1}。
- 乙醇可写作 $\ce{C2H5OH}$，其骨架为 \smiles{CCO}。
</examples>
</chemistry_rendering_rules>`;

/** Setting key persisted by the frontend capability toggles. */
export const RENDERER_CAPABILITIES_SETTING_KEY = 'chat.renderer_capabilities';

export interface RendererCapabilities {
  chemicalStructures: boolean;
  charts: boolean;
  graphviz: boolean;
  music: boolean;
  timing: boolean;
  chemicalFiles: boolean;
  molecular3d: boolean;
  geojson: boolean;
}

export const DEFAULT_RENDERER_CAPABILITIES: RendererCapabilities = Object.freeze({
  chemicalStructures: false,
  charts: true,
  graphviz: true,
  music: false,
  timing: false,
  chemicalFiles: false,
  molecular3d: false,
  geojson: false,
});

/**
 * Missing/legacy setting falls back to defaults. A malformed value must never
 * block a conversation: the setting only affects how output is expressed.
 */
export function parseRendererCapabilities(raw?: string | null): RendererCapabilities {
  if (raw === undefined || raw === null) return { ...DEFAULT_RENDERER_CAPABILITIES };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_RENDERER_CAPABILITIES };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_RENDERER_CAPABILITIES };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(DEFAULT_RENDERER_CAPABILITIES) as Array<keyof RendererCapabilities>;
  // serde rejects the whole document when a present field has the wrong type.
  for (const key of keys) {
    if (key in record && typeof record[key] !== 'boolean') {
      return { ...DEFAULT_RENDERER_CAPABILITIES };
    }
  }
  const parsed = { ...DEFAULT_RENDERER_CAPABILITIES };
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === 'boolean') parsed[key] = candidate;
  }
  return parsed;
}

export const CHART_RENDERING_RULES = String.raw`<chart_rendering_rules priority="high">
<rules>简单比较优先用短句或小表格。用户明确要图，或文字和表格难以表达趋势、分布或关系时，使用 ${TICK3}vega-lite 代码块输出自包含 Vega-Lite JSON。数据直接写在 data.values。不要使用 data.url、远程图片或外部脚本。</rules>
</chart_rendering_rules>`;

export const GRAPHVIZ_RENDERING_RULES = String.raw`<graphviz_rendering_rules priority="high">
<rules>需要流程图、关系图或有向图时，使用 ${TICK3}dot 代码块输出 Graphviz DOT。图内文字直接写入，不要引用 image、href 或任何外部资源。</rules>
</graphviz_rendering_rules>`;

const MUSIC_RENDERING_RULES = String.raw`<music_rendering_rules priority="high">
<rules>需要五线谱或简短旋律时，使用 ${TICK3}abc 代码块输出标准 ABC notation；包含 X:、T:、M:、L:、K: 等必要头字段。不要为普通文本说明强行生成乐谱。</rules>
</music_rendering_rules>`;

const TIMING_RENDERING_RULES = String.raw`<timing_rendering_rules priority="high">
<rules>需要时序图、数字波形或协议时序时，使用 ${TICK3}wavedrom 代码块输出 WaveJSON 对象。内容必须自包含，不要使用外链或脚本。</rules>
</timing_rendering_rules>`;

const CHEMICAL_FILE_RENDERING_RULES = String.raw`<chemical_file_rendering_rules priority="high">
<rules>用户提供或要求展示 Molfile/SDF 分子文件时，使用 ${TICK3}mol 或 ${TICK3}sdf 代码块原样输出有效文件内容。它们用于二维分子结构，不要把它们塞进 LaTeX。</rules>
</chemical_file_rendering_rules>`;

const MOLECULAR_3D_RENDERING_RULES = String.raw`<molecular_3d_rendering_rules priority="high">
<rules>需要可旋转的三维蛋白质或分子结构时，使用 ${TICK3}pdb 代码块输出自包含 PDB 文本。不要使用下载链接、远程结构 ID 或外部脚本。</rules>
</molecular_3d_rendering_rules>`;

const GEOJSON_RENDERING_RULES = String.raw`<geojson_rendering_rules priority="high">
<rules>需要展示地理边界、路线或点位且数据已知时，使用 ${TICK3}geojson 代码块输出自包含 GeoJSON Feature 或 FeatureCollection。不要使用地图瓦片、URL 或外部资源。</rules>
</geojson_rendering_rules>`;

export function enabledRendererRules(capabilities: RendererCapabilities): string[] {
  const rules: string[] = [];
  if (capabilities.chemicalStructures) rules.push(CHEMISTRY_RENDERING_RULES);
  if (capabilities.charts) rules.push(CHART_RENDERING_RULES);
  if (capabilities.graphviz) rules.push(GRAPHVIZ_RENDERING_RULES);
  if (capabilities.music) rules.push(MUSIC_RENDERING_RULES);
  if (capabilities.timing) rules.push(TIMING_RENDERING_RULES);
  if (capabilities.chemicalFiles) rules.push(CHEMICAL_FILE_RENDERING_RULES);
  if (capabilities.molecular3d) rules.push(MOLECULAR_3D_RENDERING_RULES);
  if (capabilities.geojson) rules.push(GEOJSON_RENDERING_RULES);
  return rules;
}

const MAX_RAG_ITEMS = 5;
const MAX_MEMORY_ITEMS = 3;
const MAX_WEB_ITEMS = 5;

/** Per-item content cap (characters). */
const MAX_SINGLE_SOURCE_CHARS = 1_500;
const MAX_RAG_TOTAL_CHARS = 6_000;
const MAX_MEMORY_TOTAL_CHARS = 3_000;
const MAX_WEB_TOTAL_CHARS = 4_000;

const charCount = (text: string): number => [...text].length;
const takeChars = (text: string, count: number): string => [...text].slice(0, count).join('');

/** Escape XML text content: & < > become entities. */
export function escapeXmlContent(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export type SourceType = 'knowledge_base' | 'memory' | 'web_search';

export function sourceTypeLabel(sourceType: SourceType): string {
  switch (sourceType) {
    case 'knowledge_base': return '知识库';
    case 'memory': return '记忆';
    case 'web_search': return '搜索';
  }
}

export function sourceTypeXmlTag(sourceType: SourceType): string {
  switch (sourceType) {
    case 'knowledge_base': return 'knowledge_base';
    case 'memory': return 'memory';
    case 'web_search': return 'web_search';
  }
}

/** Keep `maxChars` characters and append the truncation marker. */
export function truncateContent(content: string, maxChars: number): string {
  return charCount(content) <= maxChars
    ? content
    : `${takeChars(content, maxChars)}…（已截断）`;
}

/** `[类型-编号] 内容` — external content is XML escaped. */
export function formatSourceItem(sourceType: SourceType, index: number, content: string): string {
  return `[${sourceTypeLabel(sourceType)}-${index + 1}] ${escapeXmlContent(content)}`;
}

/** Web search items carry a title and a snippet; both are external content. */
export function formatWebSearchItem(index: number, title?: string | null,
  snippet?: string | null): string | null {
  const label = sourceTypeLabel('web_search');
  if (title !== undefined && title !== null && snippet !== undefined && snippet !== null) {
    return `[${label}-${index + 1}] 标题: ${escapeXmlContent(title)}\n摘要: ${escapeXmlContent(snippet)}`;
  }
  if (title !== undefined && title !== null) {
    return `[${label}-${index + 1}] ${escapeXmlContent(title)}`;
  }
  if (snippet !== undefined && snippet !== null) {
    return `[${label}-${index + 1}] ${escapeXmlContent(snippet)}`;
  }
  return null;
}

/**
 * Formats sources as one XML block, bounded by both item count and total
 * characters (whichever trips first).
 */
export function formatSourcesAsXml(sources: readonly SourceInfo[], sourceType: SourceType,
  maxItems: number, maxTotalChars: number): string | null {
  const items: string[] = [];
  let totalChars = 0;

  for (const [index, source] of sources.entries()) {
    if (items.length >= maxItems) break;
    const title = rustSplitWhitespace(source.title ?? '').join(' ');
    const snippet = source.snippet && rustTrim(source.snippet) ? source.snippet : '';
    if (!title && !snippet) continue;

    // The title shares the excerpt's budget. Keep citation numbers aligned with
    // the original source list even when an item has no displayable content.
    const content = title && snippet && title !== snippet
      ? `标题: ${truncateContent(title, MAX_NOTE_HEADING_CHARS)}\n摘要: ${snippet}`
      : snippet || title;
    const truncated = truncateContent(content, MAX_SINGLE_SOURCE_CHARS);
    const item = formatSourceItem(sourceType, index, truncated);
    const itemChars = charCount(item);
    if (items.length > 0 && totalChars + itemChars > maxTotalChars) break;
    totalChars += itemChars;
    items.push(item);
  }

  if (items.length === 0) return null;
  const tag = sourceTypeXmlTag(sourceType);
  return `<${tag}>\n${items.join('\n')}\n</${tag}>`;
}

/** Web search block: items separated by blank lines. */
export function formatWebSearchAsXml(sources: readonly SourceInfo[], maxItems: number,
  maxTotalChars: number): string | null {
  const items: string[] = [];
  let totalChars = 0;

  const limit = Math.min(sources.length, maxItems);
  for (let index = 0; index < limit; index++) {
    const source = sources[index]!;
    const snippet = source.snippet === undefined || source.snippet === null
      ? null
      : truncateContent(source.snippet, MAX_SINGLE_SOURCE_CHARS);
    const item = formatWebSearchItem(index, source.title, snippet);
    if (item === null) continue;

    const itemChars = charCount(item);
    if (items.length > 0 && totalChars + itemChars > maxTotalChars) break;
    totalChars += itemChars;
    items.push(item);
  }

  if (items.length === 0) return null;
  const tag = sourceTypeXmlTag('web_search');
  return `<${tag}>\n${items.join('\n\n')}\n</${tag}>`;
}

/** Long notes only inject a summary; short notes are injected in full. */
const LONG_NOTE_THRESHOLD = 3_000;
export const MAX_NOTE_HEADING_COUNT = 24;
export const MAX_NOTE_HEADING_CHARS = 120;
export const MAX_LIVE_SELECTION_CHARS = 1_500;
export const MAX_MINDMAP_OUTLINE_LINES = 48;
export const MAX_MINDMAP_ANCESTRY_DEPTH = 8;
export const MAX_MINDMAP_NODE_TEXT_CHARS = 240;

export interface CompanionMindmapNodeContext {
  readonly id: string;
  readonly text: string;
  readonly note?: string | null;
  readonly ancestry: readonly { readonly id: string; readonly text: string }[];
}

export interface CompanionPromptMetadata {
  readonly kind?: 'note' | 'mindmap';
  readonly revision?: string | null;
  readonly dirty?: boolean;
  readonly selectionText?: string | null;
  readonly nodeCount?: number;
  readonly selectedNode?: CompanionMindmapNodeContext | null;
  readonly outlineLines?: readonly string[];
}

export class CanvasNoteInfo {
  readonly kind: 'note' | 'mindmap';
  readonly noteId: string;
  readonly title: string;
  readonly content: string;
  readonly wordCount: number;
  readonly revision: string | null;
  readonly dirty: boolean;
  readonly selectionText: string | null;
  readonly nodeCount: number;
  readonly selectedNode: CompanionMindmapNodeContext | null;
  readonly outlineLines: readonly string[];

  constructor(noteId: string, title: string, content: string, metadata?: CompanionPromptMetadata) {
    this.kind = metadata?.kind ?? 'note';
    this.noteId = noteId;
    this.title = title;
    this.content = content;
    this.wordCount = charCount(content);
    this.revision = metadata?.revision !== undefined && metadata.revision !== null && rustTrim(metadata.revision) !== ''
      ? rustTrim(metadata.revision)
      : null;
    this.dirty = metadata?.dirty === true;
    this.selectionText = metadata?.selectionText !== undefined && metadata.selectionText !== null
      && rustTrim(metadata.selectionText) !== ''
      ? truncateContent(rustTrim(metadata.selectionText), MAX_LIVE_SELECTION_CHARS)
      : null;
    this.nodeCount = metadata?.nodeCount ?? 0;
    this.selectedNode = metadata?.selectedNode ?? null;
    this.outlineLines = metadata?.outlineLines ? [...metadata.outlineLines] : [];
  }

  isLongNote(): boolean {
    return this.wordCount >= LONG_NOTE_THRESHOLD;
  }

  /** Markdown headings, in order, trimmed and bounded by count + per-heading length. */
  parseStructure(): string[] {
    const allHeadings = rustLines(this.content)
      .filter(line => line.startsWith('#'))
      .map(line => truncateContent(rustTrim(line), MAX_NOTE_HEADING_CHARS));
    if (allHeadings.length <= MAX_NOTE_HEADING_COUNT) {
      return allHeadings;
    }
    return [
      ...allHeadings.slice(0, MAX_NOTE_HEADING_COUNT),
      `…（共 ${allHeadings.length} 个标题，其余已省略）`,
    ];
  }

  /** Body without headings/code fences, whitespace collapsed, then clipped. */
  generateSummary(maxLength: number): string {
    const text = rustSplitWhitespace(rustLines(this.content)
      .filter(line => !line.startsWith('#'))
      .filter(line => !line.startsWith('```'))
      .join(' ')).join(' ');
    return charCount(text) <= maxLength ? text : `${takeChars(text, maxLength)}...`;
  }
}

/** `str::lines`: split on \n, drop a trailing empty segment, strip trailing \r. */
function rustLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

export interface SystemPromptParts {
  /** Byte-stable system prefix across turns of one session. */
  stableSystem: string;
  /** Per-turn dynamic blocks; null when every dynamic input is absent. */
  turnVolatile: string | null;
}

export class PromptBuilder {
  private basePrompt: string;
  private contextBlocks: string[] = [];
  private userAppend: string | null = null;
  private canvasNote: CanvasNoteInfo | null = null;
  private contextTypeHints: string[] = [];
  private userProfile: string | null = null;
  private learnerProfile: string | null = null;
  private memoryKernel: string | null = null;
  private memoryDelta: string | null = null;
  private pluginExtensions: string | null = null;
  private projectAgentsInstructions: string | null = null;
  private advertises: (name: string) => boolean = () => false;
  private activeTodos: string | null = null;
  private activeGoal: string | null = null;
  private insightHints: string | null = null;
  private rendererCapabilities: RendererCapabilities = { ...DEFAULT_RENDERER_CAPABILITIES };
  private superAgentRouter: string | null = null;
  private superAgentRoster: string | null = null;

  constructor(systemPromptOverride?: string | null) {
    this.basePrompt = systemPromptOverride !== undefined && systemPromptOverride !== null
      && systemPromptOverride !== ''
      ? systemPromptOverride
      : DEFAULT_SYSTEM_PROMPT;
  }

  withActiveTodos(todos: string | null): this {
    this.activeTodos = todos;
    return this;
  }

  /** Callers pass plain text; the builder wraps and escapes `<active_goal>`. */
  withActiveGoal(goal: string | null): this {
    this.activeGoal = goal !== null && rustTrim(goal) !== '' ? goal : null;
    return this;
  }

  /** Callers pass one card title per line; the builder wraps and escapes. */
  withInsightHints(hints: string | null): this {
    this.insightHints = hints !== null && rustTrim(hints) !== '' ? hints : null;
    return this;
  }

  /**
   * Super-session sections arrive as complete, already-escaped XML blocks.
   * Router is session-stable (stable system); roster changes per turn.
   */
  withSuperAgentSections(router: string | null, roster: string | null): this {
    this.superAgentRouter = router !== null && rustTrim(router) !== '' ? router : null;
    this.superAgentRoster = roster !== null && rustTrim(roster) !== '' ? roster : null;
    return this;
  }

  withRendererCapabilities(capabilities: RendererCapabilities): this {
    this.rendererCapabilities = capabilities;
    return this;
  }

  withProjectAgentsInstructions(instructions: string | null): this {
    this.projectAgentsInstructions = instructions !== null && rustTrim(instructions) !== ''
      ? instructions
      : null;
    return this;
  }

  withCanvasNote(note: CanvasNoteInfo | null): this {
    this.canvasNote = note;
    return this;
  }

  withRagSources(sources?: readonly SourceInfo[] | null): this {
    if (sources !== undefined && sources !== null && sources.length > 0) {
      const block = formatSourcesAsXml(sources, 'knowledge_base', MAX_RAG_ITEMS, MAX_RAG_TOTAL_CHARS);
      if (block !== null) this.contextBlocks.push(block);
    }
    return this;
  }

  withMemorySources(sources?: readonly SourceInfo[] | null): this {
    if (sources !== undefined && sources !== null && sources.length > 0) {
      const block = formatSourcesAsXml(sources, 'memory', MAX_MEMORY_ITEMS, MAX_MEMORY_TOTAL_CHARS);
      if (block !== null) this.contextBlocks.push(block);
    }
    return this;
  }

  /** Injected on every turn; content is untrusted and XML escaped on render. */
  withUserProfile(profile: string | null): this {
    this.userProfile = profile;
    return this;
  }

  /** Curated long-term learner layer (already rendered as Markdown by the caller). */
  withLearnerProfile(profile: string | null): this {
    this.learnerProfile = profile;
    return this;
  }

  /** Session-frozen `<memory_kernel>` placed once inside `stableSystem` (RFC-001 M1). */
  withMemoryKernel(kernel: string | null): this {
    this.memoryKernel = kernel !== null && rustTrim(kernel) !== '' ? kernel : null;
    return this;
  }

  /** Compact mid-session `<memory_delta>` injected in `turnVolatile` only when rules/profile changed mid-session. */
  withMemoryDelta(delta: string | null): this {
    this.memoryDelta = delta !== null && rustTrim(delta) !== '' ? delta : null;
    return this;
  }

  /** Optional plugin-contributed turn instructions from `chatPipelineHooks.runAugmentSystemPrompt` (RFC-002 P2). */
  withPluginExtensions(extensions: string | null): this {
    this.pluginExtensions = extensions !== null && rustTrim(extensions) !== '' ? extensions : null;
    return this;
  }

  withWebSearchSources(sources?: readonly SourceInfo[] | null): this {
    if (sources !== undefined && sources !== null && sources.length > 0) {
      const block = formatWebSearchAsXml(sources, MAX_WEB_ITEMS, MAX_WEB_TOTAL_CHARS);
      if (block !== null) this.contextBlocks.push(block);
    }
    return this;
  }

  withUserAppend(append?: string | null): this {
    if (append !== undefined && append !== null && append !== '') {
      this.userAppend = append;
    }
    return this;
  }

  withMessageSources(sources: MessageSources): this {
    return this
      .withRagSources(sources.rag)
      .withMemorySources(sources.memory)
      .withWebSearchSources(sources.webSearch);
  }

  withSharedContext(context: SharedContext): this {
    return this
      .withRagSources(context.ragSources)
      .withMemorySources(context.memorySources)
      .withWebSearchSources(context.webSearchSources);
  }

  /** Only describe executable builtins. The approval gate still checks each concrete call. */
  withOptions(options: BackendSendOptions, advertisement?: PromptTools | null): this {
    this.advertises = name => {
      if (!advertisement || options.disableTools) return false;
      if (options.memoryEnabled === false && ['insight_recall', 'learner_profile_update', 'memory_rule_upsert', 'unified_search'].includes(name)) return false;
      if (options.ragEnabled === false && name === 'unified_search') return false;
      const builtin = BUILTIN_NAMESPACE + name;
      return advertisement.advertises(builtin)
        && isToolAllowedByExecutionPolicy(builtin, {}, options.executionAllowedTools ?? null);
    };
    return this
      .withUserAppend(options.systemPromptAppend)
      .withContextTypeHints(options.contextTypeHints);
  }

  withContextTypeHints(hints?: readonly string[] | null): this {
    if (hints !== undefined && hints !== null && hints.length > 0) {
      this.contextTypeHints = [...hints];
    }
    return this;
  }

  /**
   * Stable system prefix: LaTeX rules, enabled renderer contracts,
   * system_instructions, learner communication rules, AGENTS.md, user preferences,
   * Super router, citation guide, frozen memory and answer scope. Ordered and byte-stable.
   */
  build(): string {
    const parts: string[] = [LATEX_RULES];
    parts.push(...enabledRendererRules(this.rendererCapabilities));
    parts.push(`<system_instructions>\n${this.basePrompt}\n</system_instructions>`);
    parts.push(RESPONSE_LANGUAGE_RULE, LEARNER_COMMUNICATION_RULES);
    if (this.projectAgentsInstructions !== null) {
      parts.push('<project_agents_instructions>\n'
        + `${escapeXmlContent(this.projectAgentsInstructions)}\n</project_agents_instructions>`);
    }
    if (this.userAppend !== null) {
      parts.push(`<user_preferences>\n${this.userAppend}\n</user_preferences>`);
    }
    if (this.superAgentRouter !== null) parts.push(this.superAgentRouter);
    parts.push(CITATION_GUIDE);
    if (this.memoryKernel !== null) {
      const chineseKernel = isChineseDominantKernelText(this.memoryKernel);
      if (chineseKernel) {
        parts.push('<memory_kernel>\n以下是本会话冻结的学习者常驻内核（包含 L1 互动硬性规则与 L2 核心长期画像/背景）。优先级：完整回答用户所有问题与子问题最优先；在记忆层内，较新的 L1 硬规则严格覆盖与之矛盾的 L2 画像或历史偏好。新增/更新规则或画像时必须沿用用户当前对话语言：\n'
          + `${MEMORY_KERNEL_PACING_RULE}\n`
          + `${escapeXmlContent(this.memoryKernel)}\n`
          + '使用顺序：先按本轮问题确定对象和事项，再应用相关互动偏好。历史事实只有在有明确依据指向同一事项时才可使用。仅主题或日期相似不能关联，不能据此补条件、推测数值或代拟追问。\n</memory_kernel>');
      } else {
        parts.push('<memory_kernel>\nSession-frozen learner memory kernel (L1 hard interaction rules and L2 long-term profile/background). Priority: answering every part and sub-question of the user\'s prompt completely is strictly primary; within memory, newer L1 hard rules strictly override any contradicting L2 profile or legacy preferences. When writing or updating rules or profile entries, preserve the user\'s conversation language for all text and scope suffixes:\n'
          + `${MEMORY_KERNEL_PACING_RULE_EN}\n`
          + `${escapeXmlContent(this.memoryKernel)}\n`
          + 'Identify the current subject and task first, then apply relevant interaction preferences. Use a historical fact only when evidence links it to that same task. A similar topic or date cannot supply missing conditions, quantities or suggested questions.\n</memory_kernel>');
      }
    }
    parts.push(ANSWER_SCOPE_RULES);
    return parts.join('\n\n');
  }

  /** Per-turn blocks injected into the current user message. */
  buildTurnVolatileBlocks(): string | null {
    const parts: string[] = [];

    // Runtime availability can change between turns. Keep tool names out of the cached prefix.
    const guidance: string[] = [];
    if (this.advertises('ask_user')) guidance.push('Use the user’s language for ask_user questions and options.');
    if (this.advertises('unified_search')) guidance.push('需要同时检索知识库和个人记忆时，可用 unified_search 并设置 include_memory=true。');
    if (this.memoryKernel !== null) {
      const tools = ['memory_rule_upsert', 'learner_profile_update'].filter(this.advertises);
      if (tools.length > 0) guidance.push(`Use the user’s language for ${tools.join(' / ')} updates.`);
    }
    if (guidance.length > 0) parts.push(`<tool_guidance>\n${guidance.join('\n')}\n</tool_guidance>`);

    if (this.contextTypeHints.length > 0) {
      const hintsContent = this.contextTypeHints.join('\n');
      parts.push(`<user_message_format_guide>
用户消息的结构如下：
1. <user_query> - 用户的实际问题或请求（优先响应）
2. <injected_context> - 相关上下文信息，包含以下可能的子标签：
${hintsContent}

请优先理解并响应 <user_query> 中的内容，<injected_context> 中的信息仅供参考。
</user_message_format_guide>`);
    }

    if (this.userProfile !== null) {
      parts.push('<user_profile>\n以下背景仅用于调整相关讲解方式，不能作为本轮题设或对外消息的默认内容。\n'
        + `${escapeXmlContent(this.userProfile)}\n</user_profile>`);
    }

    if (this.learnerProfile !== null) {
      parts.push('<learner_profile>\n以下是该学习者的长期画像（薄弱知识点/学习偏好/学习目标/近期状态）。请据此调整讲解方式与难度，主动关照薄弱环节。'
        + (this.advertises('learner_profile_update') ? '画像可用 learner_profile_update 工具增量更新。' : '') + '\n'
        + `${escapeXmlContent(this.learnerProfile)}\n</learner_profile>`);
    }

    if (this.memoryDelta !== null) {
      const chineseDelta = isChineseDominantKernelText(this.memoryDelta);
      if (chineseDelta) {
        parts.push('<memory_delta>\n本会话进行中新增、修改或撤回的记忆规则与状态（立即生效，优先级严格高于旧规则及与之矛盾的 L2 画像/历史偏好；若出现【已作废/撤回】条款，必须从本轮起立即停止执行；完整性优先：须完整回答用户每个问题与子问题，勿中途截断或因规则省略任何部分）：\n'
          + `${escapeXmlContent(this.memoryDelta)}\n</memory_delta>`);
      } else {
        parts.push('<memory_delta>\nMid-session memory rule/profile updates (effective immediately; strictly override older rules and any contradicting L2 profile or legacy preferences; stop applying any [REVOKED] or [SUPERSEDED] item immediately; completeness first: answer every part and sub-question of the user\'s prompt completely without omission or truncation):\n'
          + `${escapeXmlContent(this.memoryDelta)}\n</memory_delta>`);
      }
    }

    if (this.pluginExtensions !== null) {
      parts.push('<plugin_extensions>\n以下由已安装扩展插件为当前轮次补充的领域指令与上下文：\n'
        + `${escapeXmlContent(this.pluginExtensions)}\n</plugin_extensions>`);
    }

    if (this.activeTodos !== null) {
      parts.push('<active_todos>\n以下是用户当前的待办事项，请在相关时自然提及或协助管理：\n'
        + `${escapeXmlContent(this.activeTodos)}\n</active_todos>`);
    }

    if (this.activeGoal !== null) {
      parts.push('<active_goal>\n当前会话有一个进行中的目标（用户设定，跨轮次持续存在）：\n'
        + `${escapeXmlContent(this.activeGoal)}\n`
        + '用户的插话与目标推进应服务于该目标。'
        + (this.advertises('goal_update')
          ? '需要用户回答才能继续时，调用 goal_update(status="waiting_user")；确证目标完成后调用 goal_update(status="complete")。' : '') + '\n'
        + '</active_goal>');
    }

    if (this.superAgentRoster !== null) parts.push(this.superAgentRoster);

    if (this.insightHints !== null) {
      parts.push('<insight_hints>\n该用户曾在以下相似情境中卡住并总结过方法（只显示标题）。若与当前问题相关，'
        + (this.advertises('insight_recall') ? '可调用 insight_recall 工具' : '请')
        + '逐步唤起用户自己的方法，而不是直接给答案：\n'
        + `${escapeXmlContent(this.insightHints)}\n</insight_hints>`);
    }

    if (this.contextBlocks.length > 0) {
      parts.push(`<context>\n${this.contextBlocks.join('\n\n')}\n</context>`);
    }

    if (this.canvasNote !== null) {
      parts.push(this.renderCanvasNote(this.canvasNote));
    }

    return parts.length === 0 ? null : parts.join('\n\n');
  }

  /** One-shot split build: stable system plus turn-volatile blocks. */
  buildSplit(): SystemPromptParts {
    return { stableSystem: this.build(), turnVolatile: this.buildTurnVolatileBlocks() };
  }

  private renderCanvasNote(note: CanvasNoteInfo): string {
    if (note.kind === 'mindmap') {
      return this.renderCompanionMindmap(note);
    }

    const structure = note.parseStructure();
    const structureStr = structure.length === 0 ? '（无标题结构）' : structure.join('\n');
    const revisionLine = note.revision !== null
      ? `\n  <revision>${escapeXmlContent(note.revision)}</revision>`
      : '';
    const dirtyLine = note.dirty
      ? `\n  <dirty_draft status="true">编辑器存在未保存草稿；下方内容来自最近一次已保存版本（revision=${escapeXmlContent(note.revision ?? 'unknown')}），请保留学习者草稿，切勿直接覆盖。</dirty_draft>`
      : (note.revision !== null ? '\n  <dirty_draft status="false" />' : '');
    const selectionSection = note.selectionText !== null
      ? `\n<live_selection>\n${escapeXmlContent(note.selectionText)}\n</live_selection>`
      : '';

    const read = this.advertises('note_read'), review = this.advertises('note_review');
    const tools: string[] = [];
    if (read) tools.push('- note_read: 读取笔记内容（可指定 note_id 与 section 参数）');
    if (review) tools.push('- note_review: 生成非破坏性结构化审阅批注（保留学习者原句，定位原句/章节并给出勘误说明与可选修改建议）');
    const writes = ['note_append', 'note_replace', 'note_set'].filter(this.advertises);
    if (read && writes.length > 0) {
      tools.push(`- ${writes.join(' / ')}: 仅在用户明确要求修改正文时使用，须先用 note_read 确认版本并显式传入 note_id 与 expected_updated_at（严禁将分屏共视笔记作为默认覆盖目标）`);
    }
    const contentSection = note.isLongNote()
      ? `<note_summary>
${escapeXmlContent(note.generateSummary(500))}
</note_summary>
<note_hint>笔记较长（${note.wordCount}字），这里只显示摘要。${read ? '请使用 note_read 工具查看具体章节。' : ''}</note_hint>`
      : `<note_content>\n${escapeXmlContent(note.content)}\n</note_content>`;

    return `<canvas_note>
<note_meta>
  <title>${escapeXmlContent(note.title)}</title>
  <note_id>${escapeXmlContent(note.noteId)}</note_id>${revisionLine}${dirtyLine}
  <word_count>${note.wordCount}</word_count>
  <structure>
${escapeXmlContent(structureStr)}
  </structure>
</note_meta>${selectionSection}
${contentSection}
${tools.length ? `<available_tools>\n${tools.join('\n')}\n</available_tools>\n` : ''}<behavior_rules>
- 分屏共视默认授予只读审阅权限：点评、挑错、批改时优先使用 ${review ? 'note_review 或' : ''}文字反馈，完整保留学习者原本写错的句子作为学习证据
- 若 dirty_draft 为 true，严禁盲目覆盖编辑器中的未保存草稿
</behavior_rules>
</canvas_note>`;
  }

  private renderCompanionMindmap(map: CanvasNoteInfo): string {
    const review = this.advertises('note_review');
    const revisionStr = map.revision ?? 'unknown';
    const dirtyBlock = map.dirty
      ? `<dirty_draft status="true">导图编辑器存在未保存草稿；下方结构对应最近一次已保存版本（revision=${escapeXmlContent(revisionStr)}），请勿覆盖学习者未保存草稿。</dirty_draft>`
      : '<dirty_draft status="false" />';

    let selectedSection = '';
    if (map.selectedNode !== null) {
      const sel = map.selectedNode;
      const boundedAncestry = sel.ancestry.length <= MAX_MINDMAP_ANCESTRY_DEPTH
        ? sel.ancestry
        : [sel.ancestry[0]!, ...sel.ancestry.slice(-(MAX_MINDMAP_ANCESTRY_DEPTH - 1))];
      const ancestryStr = boundedAncestry.length === 0
        ? '（根节点）'
        : boundedAncestry
          .map(item => `[${escapeXmlContent(item.id)}] ${escapeXmlContent(truncateContent(item.text, MAX_MINDMAP_NODE_TEXT_CHARS))}`)
          .join(' -> ');
      const noteLine = sel.note !== undefined && sel.note !== null && rustTrim(sel.note) !== ''
        ? `\n  <node_note>${escapeXmlContent(truncateContent(rustTrim(sel.note), 500))}</node_note>`
        : '';
      selectedSection = `\n<selected_node>
  <node_id>${escapeXmlContent(sel.id)}</node_id>
  <node_text>${escapeXmlContent(truncateContent(sel.text, MAX_MINDMAP_NODE_TEXT_CHARS))}</node_text>${noteLine}
  <ancestry>${ancestryStr}</ancestry>
</selected_node>`;
    }

    const selectionSection = map.selectionText !== null
      ? `\n<live_selection>\n${escapeXmlContent(map.selectionText)}\n</live_selection>`
      : '';

    const boundedOutline = map.outlineLines.slice(0, MAX_MINDMAP_OUTLINE_LINES);
    const outlineStr = boundedOutline.length === 0
      ? '（空思维导图）'
      : boundedOutline.map(line => escapeXmlContent(line)).join('\n');

    return `<companion_mindmap>
<mindmap_meta>
  <title>${escapeXmlContent(map.title)}</title>
  <mindmap_id>${escapeXmlContent(map.noteId)}</mindmap_id>
  <revision>${escapeXmlContent(revisionStr)}</revision>
  <node_count>${map.nodeCount}</node_count>
  ${dirtyBlock}
</mindmap_meta>${selectedSection}${selectionSection}
<mindmap_outline>
${outlineStr}
</mindmap_outline>
${review ? `<available_tools>
- note_review: 生成非破坏性思维导图审阅发现（指定 target_kind="mindmap"、target_id、expected_updated_at 与各条发现的 node_id、quoted_text、explanation 及可选 suggested_replacement）
</available_tools>
` : ''}<behavior_rules>
- 分屏共视仅授予只读审阅权限：点评或纠错时${review ? '使用 note_review ' : ''}关联具体 node_id 与版本，严禁隐式覆写或删除学习者原节点
</behavior_rules>
</companion_mindmap>`;
  }
}

export function buildSystemPrompt(options: BackendSendOptions, sources: MessageSources,
  canvasNote: CanvasNoteInfo | null, advertisement?: PromptTools | null): SystemPromptParts {
  return new PromptBuilder(options.systemPromptOverride)
    .withMessageSources(sources)
    .withOptions(options, advertisement)
    .withCanvasNote(canvasNote)
    .buildSplit();
}

export interface ProfilePromptInput {
  options: BackendSendOptions;
  advertisement?: PromptTools | null;
  sources: MessageSources;
  canvasNote: CanvasNoteInfo | null;
  userProfile: string | null;
  /** Loaded by the caller (L17 memory service owns profile persistence). */
  learnerProfile?: string | null;
  /** Session-frozen `<memory_kernel>` injected once in `stableSystem` (RFC-001 M1). */
  memoryKernel?: string | null;
  /** Compact mid-session `<memory_delta>` injected in `turnVolatile` only on mid-session edits. */
  memoryDelta?: string | null;
  /** Optional plugin hook prompt extensions (`chatPipelineHooks`, RFC-002 P2). */
  pluginExtensions?: string | null;
  projectAgentsInstructions?: string | null;
  activeGoal?: string | null;
  insightHints?: string | null;
  rendererCapabilities?: RendererCapabilities;
  superAgentRouter?: string | null;
  superAgentRoster?: string | null;
}

/** Full pipeline composition used by `build_system_prompt_with_profile_and_agents`. */
export function buildSystemPromptWithProfileAndAgents(input: ProfilePromptInput): SystemPromptParts {
  return new PromptBuilder(input.options.systemPromptOverride)
    .withMessageSources(input.sources)
    .withOptions(input.options, input.advertisement)
    .withCanvasNote(input.canvasNote)
    .withUserProfile(input.userProfile)
    .withLearnerProfile(input.learnerProfile ?? null)
    .withMemoryKernel(input.memoryKernel ?? null)
    .withMemoryDelta(input.memoryDelta ?? null)
    .withPluginExtensions(input.pluginExtensions ?? null)
    .withProjectAgentsInstructions(input.projectAgentsInstructions ?? null)
    .withActiveGoal(input.activeGoal ?? null)
    .withInsightHints(input.insightHints ?? null)
    .withRendererCapabilities(input.rendererCapabilities ?? { ...DEFAULT_RENDERER_CAPABILITIES })
    .withSuperAgentSections(input.superAgentRouter ?? null, input.superAgentRoster ?? null)
    .buildSplit();
}

export function buildSystemPromptWithSharedContext(options: BackendSendOptions,
  sharedContext: SharedContext, canvasNote: CanvasNoteInfo | null, advertisement?: PromptTools | null): SystemPromptParts {
  return new PromptBuilder(options.systemPromptOverride)
    .withSharedContext(sharedContext)
    .withOptions(options, advertisement)
    .withCanvasNote(canvasNote)
    .buildSplit();
}
