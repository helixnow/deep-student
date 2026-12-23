/**
 * 聊天划词制卡 — 将选中文本送入后端制卡管线生成 Anki 卡片。
 *
 * 生产路径（Round 3 迁移）：SelectionToolbar → cardAgent.startGeneration →
 * 后端 tauri command `start_enhanced_document_processing`
 * （EnhancedAnkiService::start_document_processing——与 ChatAnki
 * chatanki_start 管线共用的同一后端入口）。启动即返回 documentId，
 * 不在前端阻塞等待生成完成；进度与结果由任务台（anki-tasks）跟踪。
 *
 * 历史版本经 ChatV2AnkiAdapter.generateCards 阻塞收集全部卡片后才提示
 * “已开始”，该适配器已随 Chat V2 工具桥退役删除。
 */

import type { CardSourceRef } from '@/components/anki/cardforge/types';
import type { TFunction } from 'i18next';
import type { ContextRef } from '../context/types';
import { selectionAnchor } from '@/dstu/selectionAnchor';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { loadSelection } from '../context/messageSelections';
import { invoke } from '@tauri-apps/api/core';
import { cardAgent } from '@/components/anki/cardforge';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { getErrorMessage } from '@/utils/errorUtils';

/** 划词制卡最小选中长度（字符） */
export const MIN_SELECTION_LENGTH_FOR_CARDS = 10;

/** 短文本默认卡片配额 */
export const DEFAULT_SELECTION_MAX_CARDS = 10;

export type SelectionValidationResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'empty' | 'too_short' };

export type GenerateCardsFromSelectionResult =
  | { ok: true; documentId?: string }
  | { ok: false; reason: 'empty' | 'too_short' | 'generate_failed'; error?: string };

export interface GenerateCardsFromSelectionInput {
  selectedText: string;
  sessionId?: string | null;
  contextBefore?: string;
  contextAfter?: string;
  maxCards?: number;
  /** 来源资料页（PDF 划词）：卡片库可据此回到原页 */
  sourceRef?: CardSourceRef;
  /** 原问题的选区快照，只用于来源回跳，不拼接到模型输入。 */
  selections?: ContextRef[];
  t: TFunction;
}

export function validateSelectionForCards(selectedText: string): SelectionValidationResult {
  const text = selectedText.trim();
  if (!text) return { ok: false, reason: 'empty' };
  if (text.length < MIN_SELECTION_LENGTH_FOR_CARDS) return { ok: false, reason: 'too_short' };
  return { ok: true, text };
}

/**
 * 组装送入制卡引擎的内容；可选附带前后上下文帮助消歧。
 */
export function buildSelectionCardContent(
  selectedText: string,
  options?: { contextBefore?: string; contextAfter?: string }
): string {
  const before = options?.contextBefore?.trim();
  const after = options?.contextAfter?.trim();
  if (!before && !after) return selectedText;

  const parts: string[] = [];
  if (before) {
    parts.push(`【前文上下文】\n${before}`);
  }
  parts.push(`【选中内容】\n${selectedText}`);
  if (after) {
    parts.push(`【后文上下文】\n${after}`);
  }
  return parts.join('\n\n');
}

/**
 * 划词卡牌组：有来源资料时按资料分子牌组（「划词制卡::外刊精读_Remote-Work…」），
 * 不同资料的卡不再全堆进同一个「划词制卡」；任务台的任务名也随之可辨认。
 */
export function buildSelectionDeckName(base: string, sourceRef?: CardSourceRef): string {
  const title = sourceRef?.title
    ?.replace(/\.(pdf|docx?|pptx?|xlsx?|epub|md|txt)$/i, '')
    .replace(/::/g, ' ')
    .trim();
  return title ? `${base}::${title}` : base;
}

// A batch has one source slot. Never guess between selections, pages or similarly named files.
async function selectionCardSource(selections?: ContextRef[]): Promise<CardSourceRef | undefined> {
  if (selections?.length !== 1) return undefined;
  const snapshot = await loadSelection(selections[0]);
  if (!snapshot) return undefined;
  const { source, text } = snapshot;
  const anchor = selectionAnchor(source);
  if (source.anchorUri && !anchor) return undefined;
  const excerpt = {
    ...(typeof source.title === 'string' ? { title: source.title } : {}),
    // Page contexts may include reading instructions or an entire page.
    ...(!source.pagesContext ? { quote: text.trim().slice(0, 200) } : {}),
  };
  if (anchor?.kind === 'note') {
    return { kind: 'note', id: anchor.resourceId, anchorUri: source.anchorUri, ...excerpt };
  }
  if (source.kind !== 'pdf') return undefined;
  const id = typeof source.sourceId === 'string' ? source.sourceId.trim() : '';
  const page = Number(/^page:([1-9]\d*)$/.exec(source.locator ?? '')?.[1]);
  if (!id || !Number.isSafeInteger(page)) return undefined;
  const anchorUri = source.pagesContext && anchor?.kind === 'pdf' && anchor.quote
    ? serializeSemanticAnchor({ ...anchor, quote: undefined })
    : source.anchorUri;
  return { kind: 'resource', id, page, ...excerpt, ...(anchorUri ? { anchorUri } : {}) };
}

function navigateToTaskDashboard(): void {
  dispatchAppEvent(APP_EVENTS.MOBILE_APP_NAVIGATE, { view: 'task-dashboard' });
}

async function linkDocumentToSession(documentId: string, sessionId: string): Promise<void> {
  try {
    await invoke('set_document_session_source', {
      documentId,
      sessionId,
    });
  } catch (error) {
    // 非阻断：任务仍可在任务台查看，只是无法一键跳回聊天
    console.warn('[selectionCardGeneration] set_document_session_source failed:', error);
  }
}

/**
 * 从聊天划词选中内容启动制卡任务。
 * 每次调用由后端分配新 documentId，支持并发多次划词。
 */
export async function generateCardsFromSelection(
  input: GenerateCardsFromSelectionInput
): Promise<GenerateCardsFromSelectionResult> {
  const { t } = input;
  const validated = validateSelectionForCards(input.selectedText);

  if (validated.ok === false) {
    const message =
      validated.reason === 'empty'
        ? t('selectionToolbar.makeCardsEmpty')
        : t(
            'selectionToolbar.makeCardsTooShort',
            '选中文本太短，请至少选择 {{count}} 个字符',
            { count: MIN_SELECTION_LENGTH_FOR_CARDS }
          );
    showGlobalNotification('warning', message);
    return { ok: false, reason: validated.reason };
  }

  const content = buildSelectionCardContent(validated.text, {
    contextBefore: input.contextBefore,
    contextAfter: input.contextAfter,
  });
  const maxCards = input.maxCards ?? DEFAULT_SELECTION_MAX_CARDS;

  try {
    // 非阻塞直启后端制卡管线（与 chatanki_start 等价的后端入口），
    // 启动成功即返回；不依赖 CardAgent 的事件监听初始化。
    const sourceRef = input.sourceRef ?? await selectionCardSource(input.selections);
    const result = await cardAgent.startGeneration({
      content,
      maxCards,
      sourceRef,
      options: {
        deckName: buildSelectionDeckName(t('selectionToolbar.makeCardsDeckName'), sourceRef),
        customRequirements: t(
          'selectionToolbar.makeCardsRequirements',
          '根据用户划选的片段生成高质量记忆卡片，优先覆盖选中内容中的关键概念与事实。'
        ),
      },
    });

    if (!result.ok) {
      const error = result.error || t('selectionToolbar.makeCardsFailed');
      showGlobalNotification('error', error);
      return { ok: false, reason: 'generate_failed', error };
    }

    if (result.documentId && input.sessionId) {
      await linkDocumentToSession(result.documentId, input.sessionId);
    }

    showGlobalNotification(
      'success',
      t('selectionToolbar.makeCardsStarted'),
      undefined,
      {
        action: {
          label: t('selectionToolbar.openTaskDashboard'),
          onClick: navigateToTaskDashboard,
        },
        borderTone: 'neutral',
      }
    );

    return { ok: true, documentId: result.documentId };
  } catch (error: unknown) {
    const message = getErrorMessage(error) || t('selectionToolbar.makeCardsFailed');
    showGlobalNotification('error', message);
    return { ok: false, reason: 'generate_failed', error: message };
  }
}
