/**
 * Chat V2 - Source Adapter
 *
 * 将 V2 块数据转换为 UnifiedSourcePanel 期望的 UnifiedSourceBundle 格式。
 * 实现 V2 Store 与旧展示组件的数据桥接。
 *
 * 设计原则：
 * - 仅在块 status === 'success' 时提取来源
 * - 按 origin + providerId 分组，支持多 provider 场景
 * - ID 基于块 ID 生成，保证稳定性
 */

import type { Block, Citation } from '../../core/types/block';
import { parseCitations } from '../../utils/citationParser';
import {
  citationSourceForItem,
  extractCitationLocator,
  isPrecisionTarget,
} from '../../plugins/blocks/components/citationLocator';
// 使用本地类型定义，与 UnifiedSourcePanel 保持一致
import type {
  UnifiedSourceBundle,
  UnifiedSourceGroup,
  UnifiedSourceItem,
  RagSourceInfo,
  MultimodalSourceType,
  MultimodalRetrievalSource,
  SourceCitationType,
  SourceRetrievalError,
} from './sourceTypes';

// ============================================================================
// Citation 类型到 Group 类型映射
// ============================================================================

/**
 * V2 Citation type 到 UnifiedSourceGroup group 的映射
 * ★ 2026-01 扩展：支持多模态和搜索引用类型
 */
const CITATION_TYPE_TO_GROUP: Record<Citation['type'], string> = {
  rag: 'rag',
  memory: 'memory',
  web: 'web_search',
  multimodal: 'multimodal',
  image: 'multimodal',
  search: 'web_search',
  insight: 'insight',
};

/**
 * 知识检索块类型列表
 */
const KNOWLEDGE_RETRIEVAL_BLOCK_TYPES = ['rag', 'memory', 'web_search', 'multimodal_rag', 'academic_search', 'insight_recall'] as const;

/**
 * 检查是否为知识检索块类型
 */
function isKnowledgeRetrievalBlock(blockType: string): boolean {
  return KNOWLEDGE_RETRIEVAL_BLOCK_TYPES.includes(blockType as typeof KNOWLEDGE_RETRIEVAL_BLOCK_TYPES[number]);
}

/**
 * origin → citation 契约类型映射
 * tool/graph 等来源不参与 `[类型-N]` 引用契约，映射为 undefined
 */
const ORIGIN_TO_CITATION_TYPE: Record<string, SourceCitationType> = {
  rag: 'rag',
  memory: 'memory',
  web_search: 'web_search',
  multimodal: 'multimodal',
  insight: 'insight',
  // 学术搜索在 UI 上独立分组，但引用契约仍走 `[搜索-N]`（后端与 web_search 共用计数）
  academic_search: 'web_search',
};

/**
 * 检索块类型 → 归一化来源分组（用于错误态展示）
 */
const RETRIEVAL_BLOCK_TYPE_TO_ORIGIN: Record<string, string> = {
  rag: 'rag',
  memory: 'memory',
  web_search: 'web_search',
  multimodal_rag: 'multimodal',
  academic_search: 'academic_search',
  insight_recall: 'insight',
};

/**
 * 归一化后端提供的 typeIndex（1-based 正整数才有效）
 */
function normalizeBackendTypeIndex(value: unknown): number | undefined {
  const num = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof num === 'number' && Number.isSafeInteger(num) && num >= 1) {
    return num;
  }
  return undefined;
}

/**
 * 从后端 citationTag（如 `[知识库-2]` / `[搜索-3]`）解析类型内序号
 */
function parseCitationTag(tag: unknown) {
  if (typeof tag !== 'string') return undefined;
  const text = tag.trim();
  const [citation] = parseCitations(text);
  return citation?.fullMatch === text ? citation : undefined;
}

/**
 * 提取 item 上后端已声明的类型内序号：typeIndex 优先，citationTag 兜底
 */
function backendTypeIndexOf(item: UnifiedSourceItem): number | undefined {
  return normalizeBackendTypeIndex(item.typeIndex) ?? parseCitationTag(item.citationTag)?.index;
}

/**
 * 收尾处理：保证跨块/跨 provider 的 id 全局唯一，
 * 并为每个 item 确定"类型内序号"（typeIndex，1-based）。
 *
 * 序号信任策略（与后端 Citation Ledger 契约一致）：
 * 1. 后端提供 citationTag/typeIndex 时**直接信任使用**——后端是 `[类型-N]`
 *    编号的唯一权威（跨块全局稳定），前端不做重排；
 * 2. 仅当后端未提供时才本地按出现顺序补号（防御式兼容旧数据），
 *    补号会跳过后端已占用的序号，避免同类型内撞号。
 */
function finalizeSourceItems(items: UnifiedSourceItem[]): UnifiedSourceItem[] {
  const seenIds = new Set<string>();

  // Pass 1: 收集后端已声明的序号，供本地补号避让
  const backendUsedIndexes = new Map<SourceCitationType, Set<number>>();
  for (const item of items) {
    const citationType = ORIGIN_TO_CITATION_TYPE[item.origin];
    if (!citationType) continue;
    const backendIndex = backendTypeIndexOf(item);
    if (backendIndex == null) continue;
    let used = backendUsedIndexes.get(citationType);
    if (!used) {
      used = new Set<number>();
      backendUsedIndexes.set(citationType, used);
    }
    used.add(backendIndex);
  }

  // Pass 2: 分配最终序号（信任后端；缺失时本地补号）
  const localCounters = new Map<SourceCitationType, number>();

  return items.map((item) => {
    let id = item.id;
    if (seenIds.has(id)) {
      let suffix = 2;
      while (seenIds.has(`${id}~${suffix}`)) suffix++;
      id = `${id}~${suffix}`;
    }
    seenIds.add(id);

    const citationType = ORIGIN_TO_CITATION_TYPE[item.origin];
    let typeIndex: number | undefined;
    if (citationType) {
      const backendIndex = backendTypeIndexOf(item);
      if (backendIndex != null) {
        typeIndex = backendIndex;
      } else {
        const used = backendUsedIndexes.get(citationType);
        let next = (localCounters.get(citationType) ?? 0) + 1;
        while (used?.has(next)) next++;
        localCounters.set(citationType, next);
        typeIndex = next;
      }
    }

    return { ...item, id, citationType, typeIndex };
  });
}

/**
 * Provider Label 的 i18n 键映射
 * 实际翻译由调用方通过 t() 函数完成
 */
export const PROVIDER_LABEL_I18N_KEYS: Record<string, string> = {
  rag: 'common:chat.sources.providers.localRag',
  web_search: 'common:chat.sources.providers.webSearch',
  mcp_tool: 'common:chat.sources.providers.mcpTool',
  multimodal_rag: 'common:chat.sources.providers.multimodalRag',
  unified_search: 'common:chat.sources.providers.unifiedSearch',
  academic_search: 'common:chat.sources.providers.academicSearch',
  insight_recall: 'common:chat.sources.providers.insightRecall',
};

// ============================================================================
// 核心转换函数
// ============================================================================

/**
 * 将 V2 块数组转换为 UnifiedSourceBundle
 *
 * @param blocks - V2 块数组（通常是单条消息的所有块）
 * @returns UnifiedSourceBundle 或 null（无来源时）
 */
export function blocksToSourceBundle(blocks: Block[]): UnifiedSourceBundle | null {
  // 收集所有来源项
  const allItems: UnifiedSourceItem[] = [];

  for (const block of blocks) {
    // 1. 从 citations 字段提取（数据契约的正确方式）
    if (block.citations && block.citations.length > 0) {
      const items = retrievalOutputToSourceItems(block, block.citations);
      allItems.push(...items);
    }
    // 2. 从 toolOutput 提取（当前 retrieval.ts 的实现方式）
    // 知识检索块（rag, memory, web_search, multimodal_rag）的结果可能存在 toolOutput 中
    else if (isKnowledgeRetrievalBlock(block.type) && block.toolOutput) {
      const items = retrievalOutputToSourceItems(block);
      allItems.push(...items);
    }

    // 3. 从 toolOutput 提取（MCP 工具块可能包含来源）
    if (block.type === 'mcp_tool' && block.toolOutput) {
      const items = toolOutputToSourceItems(block);
      allItems.push(...items);
    }
  }

  // 无来源时返回 null
  if (allItems.length === 0) {
    return null;
  }

  // 收尾：全局唯一 id + 类型内序号
  const finalized = finalizeSourceItems(allItems);

  // 按来源类型分组
  const groups = groupSourceItems(finalized);

  return {
    total: finalized.length,
    groups,
  };
}

function formatAcademicSourceLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === 'arxiv') return 'arXiv';
  if (lower === 'openalex') return 'OpenAlex';
  if (lower === 'openalex_arxiv_fallback') return 'OpenAlex (arXiv)';
  return raw.trim();
}

function extractAcademicMeta(
  source: Record<string, unknown>,
  metadata: Record<string, unknown>,
  blockOutputSource?: unknown,
  paperEntry?: Record<string, unknown>,
): UnifiedSourceItem['academicMeta'] | undefined {
  const sourceLabel = formatAcademicSourceLabel(
    paperEntry?.source ?? metadata.academicSource ?? metadata.source ?? blockOutputSource,
  );
  const rawYear = paperEntry?.year ?? source.year ?? metadata.year ?? metadata.publication_year;
  const year = typeof rawYear === 'number' && Number.isFinite(rawYear) && rawYear > 0
    ? rawYear
    : (typeof rawYear === 'string' && /^\d{4}$/.test(rawYear) ? Number(rawYear) : undefined);
  const rawCitations =
    paperEntry?.citationCount ??
    paperEntry?.citation_count ??
    paperEntry?.cited_by_count ??
    source.citationCount ??
    metadata.citationCount ??
    metadata.citation_count ??
    metadata.cited_by_count;
  const citationCount =
    typeof rawCitations === 'number' && Number.isFinite(rawCitations) && rawCitations >= 0
      ? rawCitations
      : undefined;
  const rawVenue = paperEntry?.venue ?? source.venue ?? metadata.venue;
  const venue = typeof rawVenue === 'string' && rawVenue.trim() ? rawVenue.trim() : undefined;
  if (!sourceLabel && year === undefined && citationCount === undefined && !venue) {
    return undefined;
  }
  return { sourceLabel, year, citationCount, venue };
}

// 检索块、旧版 citations 和共享检索历史使用两种字段命名。
interface RetrievalSourceRecord {
  title?: string;
  snippet?: string;
  url?: string;
  score?: number;
  type?: string;
  metadata?: Record<string, unknown>;
  note_title?: string;
  chunk_text?: string;
  text_content?: string;
  thumbnail_base64?: string;
  blob_hash?: string;
  source?: MultimodalRetrievalSource;
  sourceId?: string;
  resourceId?: string;
  resourceType?: string;
  pageIndex?: number;
  imageUrl?: string;
  imageCitation?: string;
  chunkIndex?: number;
  sourceType?: string;
  citationTag?: string;
  typeIndex?: number;
  timeRange?: UnifiedSourceItem['timeRange'];
  mediaCitation?: string;
}

function readCitationFields(source: RetrievalSourceRecord) {
  const data = source as Record<string, unknown>;
  const meta = source.metadata ?? {};
  const field = (name: string, legacy: string) =>
    data[name] ?? data[legacy] ?? meta[name] ?? meta[legacy];
  const text = (value: unknown) => typeof value === 'string' ? value.trim() || undefined : undefined;
  const pageNumber = normalizeBackendTypeIndex(field('pageNumber', 'page_number'));
  const pageIndex = field('pageIndex', 'page_index') ?? (pageNumber ? pageNumber - 1 : undefined);
  const chunkIndex = field('chunkIndex', 'chunk_index');
  const range = field('timeRange', 'time_range') as Record<string, unknown> | undefined;
  const timeRange = range && typeof range === 'object' ? {
    startMs: range.startMs ?? range.start_ms,
    endMs: range.endMs ?? range.end_ms,
  } as UnifiedSourceItem['timeRange'] : undefined;
  return {
    sourceType: text(field('sourceType', 'source_type')),
    sourceId: text(field('sourceId', 'source_id')),
    resourceId: text(field('resourceId', 'resource_id')),
    resourceType: text(field('resourceType', 'resource_type')),
    pageIndex: typeof pageIndex === 'number' && Number.isSafeInteger(pageIndex + 1)
      && Number.isSafeInteger(pageIndex) && pageIndex >= 0 ? pageIndex : undefined,
    chunkIndex: typeof chunkIndex === 'number' && Number.isSafeInteger(chunkIndex)
      && chunkIndex >= 0 ? chunkIndex : undefined,
    imageUrl: text(field('imageUrl', 'image_url')),
    imageCitation: text(field('imageCitation', 'image_citation')),
    citationTag: text(field('citationTag', 'citation_tag')),
    typeIndex: normalizeBackendTypeIndex(field('typeIndex', 'type_index')),
    timeRange,
    mediaCitation: text(field('mediaCitation', 'media_citation')),
    path: text(data.path ?? meta.path ?? field('resourcePath', 'resource_path')),
    noteId: text(field('noteId', 'note_id') ?? meta.document_id ?? meta.memory_id),
  };
}

/**
 * 从知识检索块的 toolOutput 提取来源项
 *
 * 后端 retrieval.ts 将检索结果存储在 toolOutput 中（而非 citations）
 * 这是一个兼容层，处理多种可能的数据格式：
 * 1. { citations: Citation[] } - 包含 citations 数组
 * 2. SourceInfo[] - 直接是来源数组
 * 3. { items: SourceInfo[] } - 包含 items 数组
 *
 * @param block - 知识检索块（rag, memory, web_search, multimodal_rag）
 */
function retrievalOutputToSourceItems(block: Block, citations?: Citation[]): UnifiedSourceItem[] {
  const items: UnifiedSourceItem[] = [];
  const output = citations ?? block.toolOutput;

  if (!output) {
    return items;
  }

  // 提取来源数据（支持多种格式）
  let sources: RetrievalSourceRecord[] = [];

  const outputRecord = !Array.isArray(output) && typeof output === 'object'
    ? (output as Record<string, unknown>)
    : null;
  const blockOutputSource = outputRecord?.source;
  const outputPapers = Array.isArray(outputRecord?.papers)
    ? (outputRecord.papers as Array<Record<string, unknown>>)
    : null;

  if (Array.isArray(output)) {
    // 格式 2: 直接是数组
    sources = output;
  } else if (outputRecord) {
    const outputObj = outputRecord;
    if (Array.isArray(outputObj.citations)) {
      // 格式 1: { citations: [...] }
      sources = outputObj.citations;
    } else if (Array.isArray(outputObj.items)) {
      // 格式 3: { items: [...] }
      sources = outputObj.items;
    } else if (Array.isArray(outputObj.sources)) {
      // 格式 4: { sources: [...] }（备用）
      sources = outputObj.sources;
    } else if (Array.isArray(outputObj.results)) {
      // 格式 5: { results: [...] }（多模态检索结果）
      sources = outputObj.results;
    } else if (outputPapers) {
      // 格式 6: { papers: [...] }（学术搜索直出结果）
      sources = outputPapers.map((p) => ({
        title: typeof p.title === 'string' ? p.title : '',
        snippet: typeof p.abstract === 'string' ? p.abstract : (typeof p.snippet === 'string' ? p.snippet : ''),
        url: typeof p.url === 'string' ? p.url : (typeof p.doi === 'string' ? `https://doi.org/${p.doi}` : undefined),
        metadata: p,
      }));
    }
  }

  // 多模态块统一映射到 multimodal 分组
  const defaultGroupType = RETRIEVAL_BLOCK_TYPE_TO_ORIGIN[block.type] ?? block.type;

  // 过滤 null/undefined 元素，增强边界情况处理
  const validSources = sources.filter((s) => s && typeof s === 'object');

  validSources.forEach((source, index) => {
    const metadata = source.metadata ?? {};
    const fields = readCitationFields(source);
    const { sourceType, pageIndex, imageUrl, imageCitation, resourceId, resourceType,
      citationTag, typeIndex, timeRange, mediaCitation, path, chunkIndex } = fields;
    const declaredGroup = source.type && Object.hasOwn(CITATION_TYPE_TO_GROUP, source.type)
      ? CITATION_TYPE_TO_GROUP[source.type as Citation['type']]
      : defaultGroupType;
    const groupType = resolveSourceGroupType(declaredGroup, sourceType, citationTag);
    const providerId = getProviderIdFromBlockType(block.type, groupType);
    const providerLabelKey = getProviderLabelKey(block.type, groupType);
    const memoryDocumentId = groupType === 'memory' ? fields.noteId : undefined;
    const sourceId = fields.sourceId || (metadata.cardId as string) || memoryDocumentId;
    const blobHash = source.blob_hash || (metadata.blobHash as string | undefined);
    const thumbnailBase64 = source.thumbnail_base64 || (metadata.imageBase64 as string | undefined);
    const retrievalSource = source.source || (metadata.retrievalSource as string | undefined);
    const resolvedTitle = source.title || source.note_title || '';
    const resolvedSnippet = source.snippet || source.chunk_text || source.text_content || '';

    const raw: RagSourceInfo = {
      document_id: groupType === 'memory'
        ? memoryDocumentId || ''
        : (metadata.document_id as string | undefined)
          || (metadata.documentId as string | undefined)
          || '',
      file_name: resolvedTitle,
      chunk_text: resolvedSnippet,
      score: source.score || 0,
      chunk_index: chunkIndex ?? index,
      origin: groupType,
      provider_id: providerId,
      provider_label: providerLabelKey,
      url: source.url,
      // 添加 source_id 用于图谱定位或多模态资源定位
      source_id: sourceId,
      source_type: sourceType,
    };

    const matchedPaper =
      groupType === 'academic_search' && outputPapers
        ? (outputPapers[index] ??
            outputPapers.find(
              (p) => typeof p.title === 'string' && p.title.trim() === resolvedTitle.trim(),
            ))
        : undefined;
    const academicMeta =
      groupType === 'academic_search'
        ? extractAcademicMeta(
            source as unknown as Record<string, unknown>,
            metadata,
            blockOutputSource,
            matchedPaper,
          )
        : undefined;

    // 构建基础 item
    const item: UnifiedSourceItem = {
      id: `${block.id}-${citations ? 'citation' : 'source'}-${index}`,
      // 使用 i18n 键作为默认标题，格式与 chatV2.json 中的 blocks.retrieval.defaultSourceTitle 一致
      // UnifiedSourcePanel 会在渲染时翻译
      title: resolvedTitle || getDefaultTitleKey(getProviderContextType(block.type, groupType), index),
      snippet: resolvedSnippet,
      score: source.score,
      link: source.url,
      origin: groupType as UnifiedSourceItem['origin'],
      providerId,
      providerLabel: providerLabelKey,
      raw,
      // 🔧 修复：添加图片 URL 字段
      imageUrl,
      imageCitation,
      // 🔧 新增：添加 PDF 页面图片获取所需字段
      resourceId,
      // ★ 2026-01-22: 添加 sourceId 用于打开预览器（DSTU 资源 ID 如 tb_xxx）
      sourceId,
      path,
      pageIndex,
      resourceType,
      citationTag,
      typeIndex,
      chunkIndex,
      ...(timeRange ? { timeRange } : {}),
      ...(mediaCitation ? { mediaCitation } : {}),
      ...(academicMeta ? { academicMeta } : {}),
    };

    // 多模态结果：填充 multimodal 扩展字段
    // 🔧 修复：使用从 metadata 中提取的变量
    if (groupType === 'multimodal' && isMultimodalSourceType(sourceType)) {
      item.multimodal = {
        sourceType,
        sourceId: sourceId || '',
        pageIndex: pageIndex,
        thumbnailBase64: thumbnailBase64,
        blobHash: blobHash,
        retrievalSource: (retrievalSource as MultimodalRetrievalSource) || 'multimodal_page',
      };
    }

    items.push(item);
  });

  return items;
}

/**
 * 从工具块的 toolOutput 提取来源项
 *
 * @param block - MCP 工具块
 */
function toolOutputToSourceItems(block: Block): UnifiedSourceItem[] {
  const items: UnifiedSourceItem[] = [];
  const output = block.toolOutput;

  if (!output || typeof output !== 'object') {
    return items;
  }

  // 检查 toolOutput 是否包含 citations 字段
  const outputObj = output as Record<string, unknown>;
  if (Array.isArray(outputObj.citations)) {
    const citations = outputObj.citations as Array<{
      title?: string;
      snippet?: string;
      url?: string;
      score?: number;
    }>;

    const toolProviderId = block.toolName || 'mcp_tool';
    // 工具名称作为 label，如果没有则使用 i18n key
    const toolProviderLabel = block.toolName || PROVIDER_LABEL_I18N_KEYS.mcp_tool;

    citations.forEach((cite, index) => {
      const raw: RagSourceInfo = {
        document_id: '',
        file_name: cite.title || '',
        chunk_text: cite.snippet || '',
        score: cite.score || 0,
        chunk_index: index,
        origin: 'tool',
        provider_id: toolProviderId,
        provider_label: toolProviderLabel,
        url: cite.url,
      };

      items.push({
        // 使用 blockId + index 生成稳定 ID
        id: `${block.id}-tool-${index}`,
        title: cite.title || `Result ${index + 1}`,
        snippet: cite.snippet || '',
        score: cite.score,
        link: cite.url,
        origin: 'tool',
        providerId: toolProviderId,
        providerLabel: toolProviderLabel,
        raw,
      });
    });
  }

  return items;
}

/**
 * 将来源项按 origin + providerId 分组
 *
 * 支持多 provider 场景（如多个不同知识库的 RAG 结果）
 */
function groupSourceItems(items: UnifiedSourceItem[]): UnifiedSourceGroup[] {
  // 使用 origin + providerId 作为分组键
  const groupMap = new Map<string, UnifiedSourceItem[]>();

  for (const item of items) {
    // 分组键：origin::providerId
    const groupKey = `${item.origin}::${item.providerId}`;
    if (!groupMap.has(groupKey)) {
      groupMap.set(groupKey, []);
    }
    groupMap.get(groupKey)!.push(item);
  }

  // 转换为 UnifiedSourceGroup 数组
  const groups: UnifiedSourceGroup[] = [];
  for (const [, groupItems] of groupMap.entries()) {
    // 从第一个 item 获取 provider 信息（同组 item 的 provider 信息相同）
    const firstItem = groupItems[0];
    groups.push({
      group: firstItem.origin as UnifiedSourceGroup['group'],
      providerId: firstItem.providerId,
      providerLabel: firstItem.providerLabel,
      providerIcon: firstItem.providerIcon,
      count: groupItems.length,
      items: groupItems,
    });
  }

  return groups;
}

// ============================================================================
// 辅助函数
// ============================================================================

function getProviderContextType(blockType: string, groupType?: string): string {
  if (groupType === 'multimodal') {
    return 'multimodal_rag';
  }
  if (groupType === 'memory') {
    return 'memory';
  }
  if (groupType === 'academic_search') {
    return 'academic_search';
  }
  if (groupType === 'web_search') {
    return 'web_search';
  }
  if (groupType === 'rag') {
    return 'rag';
  }
  if (groupType === 'insight') {
    return 'insight_recall';
  }
  return blockType;
}

function getProviderIdFromBlockType(blockType: string, groupType?: string): string {
  return getProviderIdByContextType(getProviderContextType(blockType, groupType));
}

function getProviderIdByContextType(contextType: string): string {
  switch (contextType) {
    case 'rag':
      return 'local_rag';
    case 'memory':
      return 'memory';
    case 'web_search':
      return 'web_search';
    case 'multimodal_rag':
      return 'multimodal_rag';
    case 'insight_recall':
      return 'insight_recall';
    default:
      return contextType;
  }
}

function getProviderLabelKeyByContextType(contextType: string): string {
  return PROVIDER_LABEL_I18N_KEYS[contextType] || contextType;
}

function getProviderLabelKey(blockType: string, groupType?: string): string {
  return getProviderLabelKeyByContextType(getProviderContextType(blockType, groupType));
}

function isMultimodalSourceType(value: unknown): value is MultimodalSourceType {
  return value === 'attachment'
    || value === 'file'
    || value === 'image'
    || value === 'exam'
    || value === 'textbook';
}

/** 学术来源可辨识的 sourceType 值（web_search 结果中独立成学术分组） */
const ACADEMIC_SOURCE_TYPES = new Set(['academic', 'academic_search', 'paper', 'arxiv', 'openalex']);

function resolveSourceGroupType(defaultGroupType: string, sourceType: unknown, tag?: string): string {
  // [图片-N] 与 [知识库-N] 独立计数。历史序列化可能只留下 tag，不能再按外层 rag 块归类。
  const taggedType = parseCitationTag(tag)?.type;
  if (taggedType && taggedType !== ORIGIN_TO_CITATION_TYPE[defaultGroupType]) {
    return taggedType;
  }
  if (typeof sourceType !== 'string') {
    return defaultGroupType;
  }
  // web_search 块中混有学术结果时（数据源可辨），独立到 academic_search 分组
  if (defaultGroupType === 'web_search' && ACADEMIC_SOURCE_TYPES.has(sourceType)) {
    return 'academic_search';
  }
  if (taggedType || defaultGroupType !== 'rag') {
    return defaultGroupType;
  }
  if (sourceType === 'memory' || sourceType === 'insight' || sourceType === 'web_search') {
    return sourceType;
  }
  if (sourceType.includes('multimodal')) {
    return 'multimodal';
  }
  return defaultGroupType;
}

/**
 * 默认标题的 i18n key 映射
 */
const DEFAULT_TITLE_I18N_KEYS: Record<string, string> = {
  rag: 'common:chat.sources.defaultTitles.document',
  memory: 'common:chat.sources.defaultTitles.memory',
  web_search: 'common:chat.sources.defaultTitles.searchResult',
  multimodal_rag: 'common:chat.sources.defaultTitles.multimodalPage',
  academic_search: 'common:chat.sources.defaultTitles.paper',
  insight_recall: 'common:chat.sources.defaultTitles.insight',
};

/**
 * 获取默认标题（返回带序号的 i18n key 或 fallback）
 *
 * 注意：由于 i18n 的 interpolation 需要在 UI 层处理，
 * 这里返回格式化后的字符串（如 "Document 1"）作为 fallback
 */
function getDefaultTitleKey(blockType: string, index: number): string {
  const fallbackLabels: Record<string, string> = {
    rag: 'Document',
    memory: 'Memory',
    web_search: 'Search Result',
    multimodal_rag: 'Page',
    academic_search: 'Paper',
    insight_recall: 'Insight',
  };
  const label = fallbackLabels[blockType] || 'Source';
  return `${label} ${index + 1}`;
}

// ============================================================================
// 消息级别的来源提取
// ============================================================================

/**
 * 从块数组中提取检索失败信息（error 状态的知识检索块）
 *
 * @param blocks - 消息关联的所有块
 * @returns 检索失败信息数组（可为空）
 */
export function extractRetrievalErrors(blocks: Block[]): SourceRetrievalError[] {
  return blocks
    .filter((block) => isKnowledgeRetrievalBlock(block.type) && block.status === 'error')
    .map((block) => ({
      blockId: block.id,
      blockType: block.type,
      origin: RETRIEVAL_BLOCK_TYPE_TO_ORIGIN[block.type] ?? block.type,
      message: block.error,
    }));
}

/**
 * 检查是否存在进行中的知识检索块（pending/running）
 *
 * 用于驱动来源面板的"正在检索"内联态
 */
export function hasActiveRetrievalInBlocks(blocks: Block[]): boolean {
  return blocks.some(
    (block) =>
      isKnowledgeRetrievalBlock(block.type) &&
      (block.status === 'running' || block.status === 'pending')
  );
}

/**
 * 从单条消息的块中提取来源（便捷函数）
 *
 * - 来源项只从 success 状态的块提取
 * - error 状态的检索块信息附加在 bundle.errors 上（驱动内联错误态）
 * - 无来源但有检索失败时，返回空 groups + errors 的 bundle
 *
 * @param messageBlocks - 消息关联的所有块
 * @returns UnifiedSourceBundle 或 null
 */
export function extractSourcesFromMessageBlocks(
  messageBlocks: Block[]
): UnifiedSourceBundle | null {
  // 只处理成功状态的块
  const successBlocks = messageBlocks.filter((block) => block.status === 'success');
  const bundle = blocksToSourceBundle(successBlocks);
  const errors = extractRetrievalErrors(messageBlocks);

  if (!bundle) {
    return errors.length > 0 ? { total: 0, groups: [], errors } : null;
  }
  return errors.length > 0 ? { ...bundle, errors } : bundle;
}

/**
 * 一个编号可以重复命中同页的文本和页图。保留一条完整记录，不从别的命中借用
 * 引文、图片或目标。若出现互相矛盾的明确目标，卡片仍可逐条查看，正文不猜选。
 */
function chooseCitationHit(items: UnifiedSourceItem[]): UnifiedSourceItem | null {
  if (items.length === 1) return items[0];
  const hits = items.map(item => ({
    item,
    locator: extractCitationLocator(citationSourceForItem(item)),
  }));
  const conflicting = (values: unknown[]) => new Set(values.filter(v => v != null && v !== '')).size > 1;
  const type = items[0].citationType;
  if (type === 'web_search') {
    if (conflicting(items.map(item => item.link || item.raw?.url))) return null;
  } else {
    // res_ 是内部资源 ID；同一页图还可能带有 file_/tb_ 的原文 ID。
    const ids = hits.map(({ locator }) => locator.sourceId);
    const sourceIds = ids.filter(id => id && !id.startsWith('res_'));
    const resourceIds = ids.filter(id => id?.startsWith('res_'));
    if (conflicting(sourceIds) || conflicting(resourceIds)) return null;
    // 只有记录本身给出了对应关系才允许从内部 ID 定向到原文 ID。
    if (sourceIds.length && resourceIds.length && !hits.some(({ item, locator }) =>
      locator.sourceId === sourceIds[0] && item.resourceId === resourceIds[0]
    )) return null;
    if (conflicting(items.map(item => item.pageIndex ?? item.multimodal?.pageIndex)) ||
        conflicting(hits.map(({ locator }) => locator.mediaSeconds)) ||
        conflicting(hits.map(({ locator }) => isPrecisionTarget(locator.kind) ? locator.kind : null))) {
      return null;
    }
    // 后端 multimodal 按页归并，rag 额外按真实分块和时间窗区分。
    if (type === 'rag' && (conflicting(items.map(item => item.chunkIndex)) ||
        conflicting(items.map(item => item.timeRange?.startMs)) ||
        conflicting(items.map(item => item.timeRange?.endMs)))) return null;
  }

  // 优先能直接定位的原文，其次是有明确图片的同一页。相同条件保持检索顺序。
  const direct = hits.filter(({ locator }) => isPrecisionTarget(locator.kind));
  const originals = direct.filter(({ locator }) => !locator.sourceId?.startsWith('res_'));
  const candidates = originals.length ? originals : direct.length ? direct : hits;
  return (candidates.find(({ item }) => item.imageUrl || item.multimodal?.thumbnailBase64)
    ?? candidates.find(({ locator }) => locator.kind === 'web')
    ?? candidates.find(({ locator }) => locator.kind === 'local')
    ?? candidates[0]).item;
}

/** 先按检索顺序建表，面板的排序、分类、分页均不参与选取。 */
export function buildCitationLookup(
  bundle: UnifiedSourceBundle | null | undefined,
  shared?: UnifiedSourceBundle | null,
): Map<string, UnifiedSourceItem> {
  const candidates = new Map<string, UnifiedSourceItem[]>();
  for (const group of bundle?.groups ?? []) {
    for (const item of group.items) {
      if (!item.citationType || !normalizeBackendTypeIndex(item.typeIndex)) continue;
      const key = `${item.citationType}:${item.typeIndex}`;
      const hits = candidates.get(key);
      if (hits) hits.push(item);
      else candidates.set(key, [item]);
    }
  }
  // A private citation takes precedence. A conflict within that answer must
  // stay unresolved, even if the shared panel has a hit with the same number.
  const lookup = shared ? buildCitationLookup(shared) : new Map<string, UnifiedSourceItem>();
  for (const [key, hits] of candidates) {
    const target = chooseCitationHit(hits);
    if (target) lookup.set(key, target);
    else lookup.delete(key);
  }
  return lookup;
}

/** 按 [类型-N] 的类型内 1-based 序号解析来源，未命中或有歧义时返回 null。 */
export function resolveCitationSource(
  bundle: UnifiedSourceBundle | null | undefined,
  type: string,
  index: number
): UnifiedSourceItem | null {
  if (!bundle || !Number.isSafeInteger(index) || index < 1) return null;
  return buildCitationLookup(bundle).get(`${type}:${index}`) ?? null;
}

/**
 * 从 SharedContext 提取来源（多变体消息使用）
 *
 * SharedContext 是多变体消息共享的检索结果，包含：
 * - ragSources: 文档 RAG 来源
 * - memorySources: 用户记忆来源
 * - graphSources: 知识图谱来源
 * - webSearchSources: 网络搜索来源
 * - multimodalSources: 多模态知识库来源
 *
 * @param sharedContext - SharedContext 对象
 * @returns UnifiedSourceBundle 或 null
 */
export function extractSourcesFromSharedContext(
  sharedContext: {
    ragSources?: RetrievalSourceRecord[];
    memorySources?: RetrievalSourceRecord[];
    graphSources?: RetrievalSourceRecord[];
    webSearchSources?: RetrievalSourceRecord[];
    multimodalSources?: RetrievalSourceRecord[];
  } | undefined
): UnifiedSourceBundle | null {
  if (!sharedContext) {
    return null;
  }

  const allItems: UnifiedSourceItem[] = [];

  // 处理每种来源类型
  const sourceTypeMap: Array<{
    sources: RetrievalSourceRecord[] | undefined;
    origin: string;
    providerId: string;
    providerLabelKey: string;
  }> = [
    {
      sources: sharedContext.ragSources,
      origin: 'rag',
      providerId: 'local_rag',
      providerLabelKey: PROVIDER_LABEL_I18N_KEYS.rag,
    },
    {
      sources: sharedContext.memorySources,
      origin: 'memory',
      providerId: 'memory',
      providerLabelKey: 'common:chat.sources.providers.memory',
    },
    {
      sources: sharedContext.graphSources,
      origin: 'graph',
      providerId: 'graph_rag',
      providerLabelKey: 'common:chat.sources.providers.graphRag',
    },
    {
      sources: sharedContext.webSearchSources,
      origin: 'web_search',
      providerId: 'web_search',
      providerLabelKey: PROVIDER_LABEL_I18N_KEYS.web_search,
    },
    {
      sources: sharedContext.multimodalSources,
      origin: 'multimodal',
      providerId: 'multimodal_rag',
      providerLabelKey: PROVIDER_LABEL_I18N_KEYS.multimodal_rag,
    },
  ];

  for (const { sources, origin, providerId, providerLabelKey } of sourceTypeMap) {
    if (!sources || sources.length === 0) continue;

    sources.forEach((source, index) => {
      if (!source || typeof source !== 'object') return;
      const metadata = source.metadata ?? {};
      const fields = readCitationFields(source);
      const { resourceId, resourceType, pageIndex, imageUrl, imageCitation, chunkIndex,
        sourceType, citationTag, typeIndex, timeRange, mediaCitation, path } = fields;
      const group = origin === 'graph' ? origin : resolveSourceGroupType(origin, sourceType, citationTag);
      const memoryDocumentId = group === 'memory' ? fields.sourceId || fields.noteId : undefined;
      const sourceId = fields.sourceId || memoryDocumentId;
      const documentId =
        group === 'memory'
          ? memoryDocumentId || ''
          : (metadata.document_id as string | undefined)
            || (metadata.documentId as string | undefined)
            || '';

      const raw: RagSourceInfo = {
        document_id: documentId,
        file_name: source.title || '',
        chunk_text: source.snippet || '',
        score: source.score || 0,
        chunk_index: chunkIndex ?? index,
        origin: group,
        provider_id: providerId,
        provider_label: providerLabelKey,
        url: source.url,
        source_id: sourceId,
        source_type: sourceType,
      };

      allItems.push({
        id: `shared-${origin}-${index}`,
        title: source.title || `${origin} ${index + 1}`,
        snippet: source.snippet || '',
        score: source.score,
        link: source.url,
        origin: group,
        providerId,
        providerLabel: providerLabelKey,
        raw,
        sourceId,
        resourceId,
        path,
        resourceType,
        pageIndex,
        imageUrl,
        imageCitation,
        citationTag,
        typeIndex,
        chunkIndex,
        timeRange,
        mediaCitation,
      });
    });
  }

  if (allItems.length === 0) {
    return null;
  }

  const finalized = finalizeSourceItems(allItems);
  const groups = groupSourceItems(finalized);
  return {
    total: finalized.length,
    groups,
  };
}

/**
 * 检查消息是否需要挂载来源面板
 *
 * @param messageBlocks - 消息关联的所有块
 * @returns 是否有来源（或有需要面板呈现的检索状态）
 *
 * 判定规则：
 * - 知识检索块处于 pending/running/error 时也返回 true，
 *   以便面板能够渲染"正在检索"内联条与检索失败内联态
 * - success 块按来源数据判定（citations / toolOutput）
 */
export function hasSourcesInBlocks(messageBlocks: Block[]): boolean {
  return messageBlocks.some((block) => {
    // 知识检索块：进行中/失败也需要挂载面板（检索中 shimmer / 错误内联态）
    if (isKnowledgeRetrievalBlock(block.type)) {
      if (block.status !== 'success') {
        return true;
      }
      // success：有输出即视为有来源
      if (block.toolOutput) {
        return true;
      }
      return !!(block.citations && block.citations.length > 0);
    }

    if (block.status !== 'success') {
      return false;
    }

    // 1. 检查 citations 字段（数据契约的正确方式）
    if (block.citations && block.citations.length > 0) {
      return true;
    }

    // 2. 检查 MCP 工具块
    if (block.type === 'mcp_tool' && block.toolOutput) {
      return true;
    }

    return false;
  });
}
