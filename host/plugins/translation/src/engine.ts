import type { StreamFailure, TranslationEvent, TranslationHost, TranslationRequest, TranslationResponse } from '../api.ts';
import { buildSegments, buildSegmentPrompt, buildSystemPrompt, buildUserPrompt, charLength, detectSourceLang, isWhitespace, tailChars, trim, trimEnd } from './policy.ts';

export class TranslationFailure extends Error implements StreamFailure {
  readonly code: string;
  readonly retriable: boolean;
  constructor(message: string, code: string, retriable: boolean) {
    super(message); this.code = code; this.retriable = retriable;
  }
}

/** dstu-translation-core/engine.rs:63-77: cleanup precedes error emission. */
export async function runTranslation(request: TranslationRequest, host: TranslationHost): Promise<TranslationResponse | null> {
  let failure: StreamFailure | undefined;
  let result: TranslationResponse | null;
  try { result = await runInner(request, host); }
  catch (error) {
    if (!isFailure(error)) throw error;
    failure = error;
    result = null;
  }
  await host.cleanup();
  if (failure) {
    host.emit({ type: 'error', message: failure.message, code: failure.code, retriable: failure.retriable });
    throw new TranslationFailure(failure.message, failure.code, failure.retriable);
  }
  return result;
}
function isFailure(error: unknown): error is StreamFailure {
  return typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
    && 'code' in error && typeof error.code === 'string' && 'retriable' in error && typeof error.retriable === 'boolean';
}

async function runInner(request: TranslationRequest, host: TranslationHost): Promise<TranslationResponse | null> {
  const body = trim(request.text);
  if (!body) throw new TranslationFailure('翻译文本不能为空', 'empty_text', false);
  const chars = charLength(request.text);
  if (chars > 100_000) throw new TranslationFailure(`翻译文本过长（当前 ${chars} 字符，最大 100000 字符）`, 'text_too_long', false);
  const detected = request.src_lang === 'auto' ? detectSourceLang(request.text) : undefined;
  const system = buildSystemPrompt(request);
  await host.open();
  // A leading CR in a blank CRLF paragraph would otherwise become a request of its own.
  const longDocument = chars >= 4000;
  const segments = longDocument ? buildSegments(body, 2000) : [{ content: request.text, separator: '' }];
  const total = segments.length;
  const segmented = total > 1;
  const start = longDocument ? request.text.indexOf(body) : 0;
  const prefix = request.text.slice(0, start);
  const suffix = longDocument ? request.text.slice(start + body.length) : '';
  for (let i = 1; i < total; i++) {
    const current = segments[i]!;
    const indentation = current.content.match(/^\p{White_Space}+/u)?.[0];
    if (indentation) {
      segments[i - 1]!.separator += indentation;
      current.content = current.content.slice(indentation.length);
    }
  }
  const parts: Array<{ text: string; separator: string }> = [];
  let charCount = 0, wordCount = 0, lastNonwhite = false, first = true;
  const deadline = host.nowMs() + 600_000;
  function emitChunk(chunk: string, index: number, detectedLang?: string): void {
    for (const ch of chunk) {
      charCount++;
      const nonwhite = !isWhitespace(ch);
      if (nonwhite && !lastNonwhite) wordCount++;
      lastNonwhite = nonwhite;
    }
    const event: TranslationEvent = { type: 'data', chunk, delta: chunk, char_count: charCount, word_count: wordCount };
    if (detectedLang !== undefined) event.detected_lang = detectedLang;
    if (segmented) { event.segment_index = index + 1; event.segment_total = total; }
    host.emit(event);
  }
  for (let index = 0; index < total; index++) {
    if (await host.pendingCancel()) { host.emit({ type: 'cancelled' }); return null; }
    const segment = segments[index]!;
    // A hard split may leave a space, a line break or the CR of a CRLF in the prompt.
    // Carry that boundary outside the provider so trimming each translation cannot join words.
    const content = index + 1 < total ? trimEnd(segment.content) : segment.content;
    const separator = segment.content.slice(content.length) + segment.separator;
    const previous = parts.length ? tailChars(trimEnd(parts[parts.length - 1]!.text), 240) : undefined;
    const user = segmented ? buildSegmentPrompt(request, content, index + 1, total, previous || undefined) : buildUserPrompt(request, content);
    let attempt = 0;
    let translated = '';
    for (;;) {
      attempt++;
      const remaining = Math.max(0, deadline - host.nowMs());
      if (!remaining) throw new TranslationFailure('翻译总时长超限，请缩短文本或稍后重试', 'timeout_total', true);
      let accumulated = '';
      let failure: StreamFailure;
      try {
        const status = await host.stream({ system_prompt: system, user_prompt: user, timeout_ms: remaining, segmented }, chunk => {
          accumulated += chunk;
          emitChunk(first ? prefix + chunk : chunk, index, first ? detected : undefined);
          first = false;
        });
        if (status === 'cancelled') { host.emit({ type: 'cancelled' }); return null; }
        if (status === 'completed' && trim(accumulated)) { translated = accumulated; break; }
        failure = status === 'completed'
          ? new TranslationFailure('翻译服务返回空结果，请重试', 'empty_result', true)
          : new TranslationFailure('翻译流式响应异常中断，结果不完整。请检查网络连接后重试。', 'stream_incomplete', true);
      } catch (error) {
        if (!isFailure(error)) throw error;
        failure = error;
      }
      if (!failure.retriable || failure.attemptsExhausted || accumulated !== '' || attempt >= 2 || host.nowMs() >= deadline) throw failure;
      await host.sleep(800);
    }
    parts.push({ text: translated, separator });
    if (index + 1 < total && separator) emitChunk(separator, index);
  }
  if (suffix) emitChunk(suffix, total - 1);
  const translatedBody = segmented
    ? parts.map((part, i) => trimEnd(part.text) + (i + 1 < total ? part.separator : '')).join('')
    : parts[0]?.text ?? '';
  const text = prefix + translatedBody + suffix;
  const createdAt = host.timestamp();
  const complete: TranslationEvent = { type: 'complete', id: request.session_id, translated_text: text, created_at: createdAt };
  if (detected !== undefined) complete.detected_lang = detected;
  host.emit(complete);
  return { id: request.session_id, translated_text: text, created_at: createdAt, session_id: request.session_id };
}
