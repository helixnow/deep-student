/** Text embedding owner: rag_extension.rs:1009–1309. Chunking belongs to L01; usage to F3. */
import { AppError, CommandError } from '../../../platform/errors/api.ts';
import type { LlmUsageService } from '../../../platform/storage/api.ts';
import { objectLastWins, parseJsonDocument, type JsonNode } from '../../../platform/util/portable.ts';
import { decodeUtf8Strict, rustTrim } from '../../../platform/util/portable.ts';
import {
  EmbeddingChunker, EmbeddingTokenLimits, batchChunkTexts,
  type PluginLogger, type VLEmbeddingInputItem,
} from '../../llm-providers/api.ts';
import type {
  ApiConfig, LLMManager, LlmEmbeddingModels, MultimodalEmbeddingInput, TextEmbeddingService,
} from '../api.ts';
import { keyCooldowns, keyFingerprint } from './routing.ts';
import { defaultFailoverPolicyExact, type FailoverPolicyExact } from './policy.ts';
import { parseRetryAfterSecs, tagEmbeddingFailure } from './rag_extension.ts';
import { logDebug, logError, logInfo, logWarn } from './logging.ts';
import { formatMessage, mimeCharset } from './printf.ts';

const chunkLogger: PluginLogger = {
  debug: (message, ...args) => logDebug(formatMessage(message, ...args)),
  info: (message, ...args) => logInfo(formatMessage(message, ...args)),
  warn: (message, ...args) => logWarn(formatMessage(message, ...args)),
  error: (message, ...args) => logError(formatMessage(message, ...args)),
};

export function field(node: JsonNode | undefined, name: string): JsonNode | undefined {
  return node?.kind === 'object' ? objectLastWins(node).get(name) : undefined;
}
/** serde_json Number::as_u64 with arbitrary_precision (float spelling is not an integer). */
export function asU64(node: JsonNode | undefined): bigint | null {
  if (node?.kind !== 'number') return null;
  const raw = node.value.raw === '-0' ? '0' : node.value.raw;
  if (!/^\d+$/.test(raw)) return null;
  const value = BigInt(raw);
  return value <= 0xffff_ffff_ffff_ffffn ? value : null;
}
export async function appValue<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { if (error instanceof CommandError) throw error.value; throw error; }
}

/** reqwest 0.11 Response::text_with_charset: MIME charset, encoding label fallback, lossy decode. */
export async function errorResponseText(response: Response): Promise<string> {
  const charset = mimeCharset(response.headers.get('content-type') ?? '') ?? 'utf-8';
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(charset); }
  catch { decoder = new TextDecoder('utf-8'); } // boundary-allow empty-catch: Encoding::for_label(...).unwrap_or(UTF_8).
  return decoder.decode(await response.arrayBuffer());
}

interface EmbeddingRequestFlavor {
  readonly logTag: 'Embedding' | 'MultimodalEmbedding';
  readonly label: '嵌入' | '多模态嵌入';
  readonly callerType: 'embedding';
  readonly adapter: 'openai_embeddings' | 'openai_multimodal_embeddings';
  readonly browserHeaders: boolean;
}

const TEXT_FLAVOR: EmbeddingRequestFlavor = {
  logTag: 'Embedding',
  label: '嵌入',
  callerType: 'embedding',
  adapter: 'openai_embeddings',
  browserHeaders: true,
};

const MULTIMODAL_FLAVOR: EmbeddingRequestFlavor = {
  logTag: 'MultimodalEmbedding',
  label: '多模态嵌入',
  callerType: 'embedding',
  adapter: 'openai_multimodal_embeddings',
  browserHeaders: false,
};

/** Normalize either L01 (`media_type`) or L12 (`kind/mediaType`) multimodal inputs to `/v1/embeddings` wire format. */
export function normalizeMultimodalEmbeddingInput(input: MultimodalEmbeddingInput): VLEmbeddingInputItem {
  const item: VLEmbeddingInputItem = {};
  if (typeof input.text === 'string') {
    item.text = input.text;
  }
  if (input.image !== null && input.image !== undefined) {
    if ('url' in input.image) {
      item.image = input.image.url;
    } else {
      const mediaType = 'mediaType' in input.image ? input.image.mediaType : input.image.media_type;
      item.image = input.image.data.startsWith('data:')
        ? input.image.data
        : `data:${mediaType};base64,${input.image.data}`;
    }
  }
  if (typeof input.instruction === 'string') {
    item.instruction = input.instruction;
  }
  return item;
}

// Malformed HTTP 200 payloads cannot be fixed by blindly retrying a paid batch.
function invalidEmbeddingResponse(message: string): AppError {
  return AppError.with_details('LLM', message, { code: 'INVALID_EMBEDDING_RESPONSE' });
}

function checkNorm(vector: readonly number[]): void {
  let normSquared = 0;
  for (const coordinate of vector) normSquared += coordinate * coordinate;
  if (normSquared <= 1e-16 || !Number.isFinite(Math.fround(normSquared))) {
    throw invalidEmbeddingResponse('嵌入向量范数无效');
  }
}

/** An indexed batch must be a complete permutation. Some compatible providers
 * omit the index on every row and contractually return input order. Never mix
 * the two conventions, including when a provider sends an explicit null. */
function decodeBatch(data: JsonNode | undefined, expectedCount: number, flavor: EmbeddingRequestFlavor): number[][] {
  if (data?.kind !== 'array') throw invalidEmbeddingResponse(`${flavor.label}API响应格式无效：缺少data字段`);
  if (data.items.length !== expectedCount) {
    throw invalidEmbeddingResponse(
      flavor.adapter === 'openai_embeddings'
        ? '嵌入向量数量与输入文本数量不匹配'
        : `多模态嵌入向量数量(${data.items.length})与输入数量(${expectedCount})不匹配`,
    );
  }
  const indexed = field(data.items[0], 'index') !== undefined;
  const embeddings = new Array<number[]>(expectedCount);
  let dimension: number | undefined;
  for (const [position, item] of data.items.entries()) {
    const index = field(item, 'index');
    const slot = indexed ? asU64(index) : BigInt(position);
    if ((index !== undefined) !== indexed || slot === null || slot >= BigInt(expectedCount)
      || embeddings[Number(slot)] !== undefined) {
      throw invalidEmbeddingResponse('嵌入向量索引缺失、重复或越界');
    }
    const vector = field(item, 'embedding');
    if (vector?.kind !== 'array') throw invalidEmbeddingResponse(`${flavor.label}API响应格式无效：缺少embedding字段`);
    dimension ??= vector.items.length;
    if (dimension === 0 || dimension !== vector.items.length) throw invalidEmbeddingResponse('嵌入向量维度无效');
    const values = vector.items.map(value => {
      if (value.kind !== 'number') throw invalidEmbeddingResponse('嵌入向量包含无效数值');
      const number = Math.fround(Number(value.value.raw === '-0' ? '0' : value.value.raw));
      if (!Number.isFinite(number)) throw invalidEmbeddingResponse('嵌入向量包含无效数值');
      return number;
    });
    checkNorm(values);
    embeddings[Number(slot)] = values;
  }
  return embeddings;
}

export function createTextEmbeddingService(manager: LLMManager, models: LlmEmbeddingModels,
  fetcher: typeof fetch, usage: () => Pick<LlmUsageService, 'recordLlmUsageExt'>,
  failoverPolicy: () => Promise<FailoverPolicyExact>): TextEmbeddingService {
  async function sendEmbeddingRequest(
    inputPayload: readonly string[] | readonly VLEmbeddingInputItem[],
    expectedCount: number,
    config: ApiConfig,
    flavor: EmbeddingRequestFlavor,
  ): Promise<number[][]> {
    const apiKey = await appValue(() => manager.decryptApiKey(config.apiKey));
    const vendor = config.vendorId !== null && rustTrim(config.vendorId) !== '' ? config.vendorId : config.baseUrl;
    const cooldownKey = keyFingerprint(vendor, apiKey);
    if (keyCooldowns().isCooling(cooldownKey)) {
      logWarn(`[${flavor.logTag}] Key for model ${config.model} is cooling down; failing fast`);
      throw tagEmbeddingFailure(AppError.llm('嵌入 API 密钥处于限速/鉴权冷却期，请稍后重试'), 429, null);
    }
    if (config.modelAdapter === 'anthropic' || config.modelAdapter === 'claude') {
      throw AppError.configuration('Claude模型不支持嵌入API');
    }
    // Resolve the owner before HTTP: a custom Host must not silently omit usage.
    const recorder = usage();
    const body = { model: config.model, input: inputPayload, encoding_format: 'float' };
    const url = `${config.baseUrl.replace(/\/+$/, '')}/embeddings`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json',
      'Accept-Encoding': 'identity',
    };
    if (flavor.browserHeaders) {
      headers['Accept-Language'] = 'zh-CN,zh;q=0.9,en;q=0.8';
      headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
    }
    let base: URL | null;
    try { base = new URL(config.baseUrl); }
    catch { base = null; } // boundary-allow empty-catch: Rust `if let Ok(parsed_url)` omits origin/referer on URL failure.
    if (base && ['http:', 'https:'].includes(base.protocol) && base.hostname !== '') {
      headers.Origin = `${base.protocol}//${base.hostname}`;
      if (flavor.browserHeaders) headers.Referer = `${base.protocol}//${base.hostname}/`;
    }
    let response: Response;
    try { response = await fetcher(url, { method: 'POST', headers, body: JSON.stringify(body) }); }
    catch (error) {
      const source = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      throw tagEmbeddingFailure(AppError.network(`${flavor.label}API请求失败: error sending request for url (${url}): ${source instanceof Error ? source.message : String(source)}`), null, null);
    }
    if (!response.ok) {
      const status = response.status;
      const retryAfter = parseRetryAfterSecs(response.headers);
      let errorText: string;
      try { errorText = await errorResponseText(response); }
      catch { errorText = ''; } // boundary-allow empty-catch: Rust response.text().await.unwrap_or_default().
      logError(`[${flavor.logTag}] API error ${status}: ${errorText}`);
      const message = status === 401 ? 'API 密钥无效或已过期，请检查设置'
        : status === 403 ? 'API 访问被拒绝，请检查账户权限'
          : status === 429 ? '请求过于频繁，请稍后重试'
            : status >= 500 && status <= 599 ? '嵌入服务暂时不可用，请稍后重试' : '嵌入请求失败，请重试';
      if ([401, 403, 429].includes(status)) {
        let policy;
        try { policy = await failoverPolicy(); }
        catch { policy = defaultFailoverPolicyExact(); } // boundary-allow empty-catch: Rust unwrap_or_default for failed policy read.
        const seconds = retryAfter ?? policy.keyCooldownSecs;
        const duration = seconds < 1 ? 1 : seconds > 3600 ? 3600 : Number(seconds);
        keyCooldowns().setFor(cooldownKey, duration * 1000);
        logWarn(`[${flavor.logTag}] HTTP ${status} for model ${config.model}; key cooled down for ${duration}s (retry_after=${retryAfter === null ? 'None' : `Some(${retryAfter})`})`);
      }
      throw tagEmbeddingFailure(AppError.llm(message), status, retryAfter);
    }
    let bytes: Uint8Array;
    try { bytes = new Uint8Array(await response.arrayBuffer()); }
    catch (error) {
      const source = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      throw AppError.llm(`解析${flavor.label}API响应失败: request or response body error: ${source instanceof Error ? source.message : String(source)}`);
    }
    let json: JsonNode;
    try { json = parseJsonDocument(decodeUtf8Strict(bytes)); }
    catch (error) { throw AppError.llm(`解析${flavor.label}API响应失败: error decoding response body: ${error instanceof Error ? error.message : String(error)}`); }
    const embeddings = decodeBatch(field(json, 'data'), expectedCount, flavor);
    const usageNode = field(json, 'usage');
    const measured = asU64(field(usageNode, 'prompt_tokens') ?? field(usageNode, 'total_tokens'));
    recorder.recordLlmUsageExt({ callerType: flavor.callerType, model: config.model,
      promptTokens: Number(BigInt.asUintN(32, measured ?? 0n)), completionTokens: 0,
      reasoningTokens: null, cachedTokens: null, sessionId: null, durationMs: null, success: true,
      errorMessage: null, adapter: flavor.adapter, tokenSource: measured === null ? 'heuristic' : 'api' });
    logInfo(`${flavor.label}API调用成功，返回 ${embeddings.length} 个向量`);
    return embeddings;
  }

  async function raw(texts: string[], config: ApiConfig): Promise<number[][]> {
    return sendEmbeddingRequest(texts, texts.length, config, TEXT_FLAVOR);
  }

  async function callEmbeddingApi(texts: string[], modelConfigId: string): Promise<number[][]> {
    if (texts.length === 0) return [];
    const configs = await appValue(() => manager.getApiConfigs());
    const config = configs.find(c => c.id === modelConfigId);
    if (!config) throw AppError.configuration('找不到嵌入模型配置');
    if (!config.enabled || !config.isEmbedding || config.isMultimodal || config.isReranker) {
      throw AppError.configuration('指定模型不支持文本嵌入协议或已禁用');
    }
    const maxTokens = new EmbeddingTokenLimits(chunkLogger).getLimit(config.model);
    const chunker = new EmbeddingChunker(maxTokens, chunkLogger);
    if (!texts.some(text => chunker.needsChunking(text))) {
      logDebug(`调用嵌入API，文本数量: ${texts.length}`);
      return raw(texts, config);
    }
    logInfo(`嵌入分块：检测到长文本，启用分块处理 (模型限制: ${maxTokens} tokens)`);
    const chunks = batchChunkTexts(texts, chunker);
    if (chunks.some(chunk => !chunk.chunks.length)) throw AppError.validation('嵌入文本分块后为空');
    const allChunks = chunks.flatMap(result => result.chunks);
    logInfo(`嵌入分块：${texts.length} 个文本分为 ${allChunks.length} 个块`);
    logDebug(`调用嵌入API，文本数量: ${allChunks.length} (分块后)`);
    const vectors = await raw(allChunks, config);
    let index = 0;
    const result = chunks.map(chunk => {
      const count = chunk.chunks.length;
      const vector = count === 1 ? [...vectors[index]!]
        : EmbeddingChunker.aggregateEmbeddings(vectors.slice(index, index + count), 'MeanPooling', chunkLogger);
      // Valid vectors can still cancel out during mean pooling.
      if (count > 1) checkNorm(vector);
      index += count;
      return vector;
    });
    logInfo(`嵌入分块：聚合完成，返回 ${result.length} 个向量`);
    return result;
  }

  async function callMultimodalEmbeddingApi(
    inputs: readonly MultimodalEmbeddingInput[],
    modelConfigId: string,
  ): Promise<number[][]> {
    if (inputs.length === 0) return [];
    const configs = await appValue(() => manager.getApiConfigs());
    const config = configs.find(c => c.id === modelConfigId);
    if (!config) throw AppError.configuration('找不到多模态嵌入模型配置');
    if (!config.enabled) throw AppError.configuration('多模态嵌入模型配置已禁用');
    if (!config.isEmbedding || !config.isMultimodal || config.isReranker) {
      throw AppError.configuration('指定模型不支持多模态嵌入协议');
    }
    logDebug(`调用多模态嵌入API，输入数量: ${inputs.length}`);
    const apiInputs = inputs.map(normalizeMultimodalEmbeddingInput);
    return sendEmbeddingRequest(apiInputs, inputs.length, config, MULTIMODAL_FLAVOR);
  }

  return {
    callEmbeddingApi,
    callMultimodalEmbeddingApi,
    async generateEmbedding(text) {
      const config = await appValue(() => models.getEmbeddingModelConfig());
      const embeddings = await callEmbeddingApi([text], config.id);
      const first = embeddings[0];
      if (first === undefined) throw AppError.llm('No embedding returned');
      return first;
    },
  };
}
