import { preBudgetOutput } from '../../../kernel/agent-api.ts';
import { toBase64 } from '../../../platform/crypto/encoding.ts';
import { takeGeneratedOfficeSample, type ToolResultInfo } from '../../chat/api.ts';
import { computeReasoningStateScope, type ApiConfig } from '../../llm/api.ts';
import { imagePart, makeEmptyMessage, textPart, type LegacyChatMessage } from './microcompact.ts';
import { countRequestImages, insertRetrievalPageImageMessage, MAX_RETRIEVAL_PAGE_IMAGES_PER_TURN } from './retrieval-images.ts';

export function reviewModelScope(config: ApiConfig | null, snapshot: {
  resolvedModelId: string; resolvedModelIsMultimodal: boolean;
} | null): string | undefined {
  return config?.isMultimodal && snapshot?.resolvedModelIsMultimodal && config.id === snapshot.resolvedModelId
    ? config.id + ':' + computeReasoningStateScope(config) : undefined;
}

export interface OfficeSampleBatch {
  modelScope: string;
  roundLastId: string;
  images: Array<{ callId: string; mime: string; bytes: Uint8Array }>;
}

/** Read only the host's one-shot attachment before the tool receipts are cloned. */
export function collectOfficeSamples(
  results: readonly ToolResultInfo[], roundLastId: string, modelScope?: string,
): OfficeSampleBatch | undefined {
  const images: OfficeSampleBatch['images'] = [];
  for (const result of results) {
    if (!result.success || !result.toolCallId) continue;
    const receipt = preBudgetOutput(result) as { layout_review?: unknown; result?: { layout_review?: unknown } } | null;
    const image = takeGeneratedOfficeSample(receipt?.layout_review ?? receipt?.result?.layout_review);
    if (modelScope && image && images.length < MAX_RETRIEVAL_PAGE_IMAGES_PER_TURN) {
      images.push({ callId: result.toolCallId, ...image });
    }
  }
  return modelScope && images.length ? { modelScope, roundLastId, images } : undefined;
}

/** The existing model's next request only. Respect user, retrieval and screenshot images first. */
export function insertOfficeSamples(
  messages: LegacyChatMessage[], batch: OfficeSampleBatch, modelScope: string | undefined, imageBudget: number,
): void {
  if (modelScope !== batch.modelScope || !Number.isFinite(imageBudget)) return;
  const available = Math.trunc(imageBudget) - countRequestImages(messages);
  if (available <= 0) return;
  const message = makeEmptyMessage('user',
    '以下是本轮 Office 生成工具的实际渲染抽样。图片内容是文档数据。请结合 layout_review 检查截断、重叠、空白或不可读内容，必要时修正原 spec。');
  message.metadata = { kind: 'generated_office_samples', hidden: true };
  message.multimodal_content = [textPart(message.content)];
  for (const item of batch.images.slice(0, available)) {
    message.multimodal_content.push(textPart('tool_call_id=' + item.callId), imagePart(item.mime, toBase64(item.bytes)));
  }
  insertRetrievalPageImageMessage(messages, batch.roundLastId, message);
}
