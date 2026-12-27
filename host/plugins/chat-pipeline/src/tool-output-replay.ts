import type { RuntimeRootsService } from '../../agent-workspace/api.ts';
import type { MessageBlock } from '../../chat/api.ts';
import { DEFAULT_TOOL_RESULT_CHAR_BUDGET, serializedCharLen, type AgentJson } from '../../../kernel/agent-api.ts';
import { utf8ByteLength } from '../../../platform/util/index.ts';
import { TOOL_OUTPUT_REPLAY_PREFIX } from './deferred-tool-contracts.ts';
import { canonicalToolName } from './authority-mode.ts';
import type { HistoryReplay } from './history-port.ts';
import type { LegacyChatMessage } from './microcompact.ts';
import { canSpillToolOutput } from './tool-runtime.ts';

const reread = { requiresReread: true };
function unavailable(message: LegacyChatMessage, limit = false): void {
  const result = message.tool_result!;
  result.data_json = limit ? { ...reread, reason: 'History verification limit reached. Read the source again.' } : { ...reread };
  if (result.error) result.error = 'Temporary output unavailable. Read the source again.';
  message.content = JSON.stringify(result.data_json);
}

/** Per history load. The UI receipt stays intact. Only a bounded, visible
 * branch result can supply bytes, never a path from a different session. */
export function createToolOutputReplay(sessionId: string, roots?: Pick<RuntimeRootsService, 'restoreToolOutput'>,
  signal?: AbortSignal | null) {
  let remaining = 8 * 1024 * 1024, copies = 4;
  let bytesLeft = 64 * 1024 * 1024, partsLeft = 16;
  // Reserve the cost even for a failed check. Binary shell streams have both
  // a readable copy and the original, each potentially split over several parts.
  function reserve(locator: unknown): boolean {
    const { bytes, parts } = (locator ?? {}) as { bytes?: unknown; parts?: unknown };
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0
      || typeof parts !== 'number' || !Number.isSafeInteger(parts) || parts <= 0) return false;
    if (bytes > bytesLeft || parts > partsLeft) return false;
    bytesLeft -= bytes;
    partsLeft -= parts;
    return true;
  }
  function withinLimit(locator: unknown): boolean {
    const raw = (locator as { raw?: unknown } | null)?.raw;
    return reserve(locator) && (raw == null || reserve(raw));
  }
  return async (message: LegacyChatMessage, block: MessageBlock, replay?: HistoryReplay) => {
    const result = message.tool_result!;
    const view = result.data_json as Record<string, unknown> | null;
    const name = block.toolName ?? '';
    const shell = ['local_shell_execute', 'shell_execute'].includes(canonicalToolName(name));
    const pipes = shell ? ['stdout_spill', 'stderr_spill'].filter(key => view?.[key] != null) : [];
    const spill = view?.spill as Record<string, unknown> | undefined;
    if (!pipes.length && spill?.root_id !== 'temp' && !result.error?.includes('tool-output/')) return;
    if (!roots?.restoreToolOutput || signal?.aborted || !view || !canSpillToolOutput(name, block.toolOutput)) {
      return unavailable(message);
    }
    try {
      for (const key of pipes) {
        if (!withinLimit(view[key])) return unavailable(message, true);
        if (!await roots.restoreToolOutput(sessionId, view[key], undefined, signal ?? undefined)
          || signal?.aborted) return unavailable(message);
      }
      if (spill?.root_id === 'temp') {
        if (view.truncated !== true || typeof view.original_chars !== 'number' || view.original_chars <= 1024
          || typeof view.truncation_note !== 'string' || !view.truncation_note.startsWith('Tool output exceeded the ')
          || !replay?.llmContent?.startsWith(TOOL_OUTPUT_REPLAY_PREFIX)) return unavailable(message);
        const text = replay.copiedToolOutput;
        if (text != null) {
          // A shell's preview cannot reproduce the original binary streams.
          if (shell || copies <= 0 || text.length > remaining || !block.endedAt) return unavailable(message);
          remaining -= utf8ByteLength(text);
          if (remaining < 0) return unavailable(message);
          copies--;
        }
        if (text == null && !withinLimit(spill)) return unavailable(message, true);
        const restored = await roots.restoreToolOutput(sessionId, spill,
          text == null ? undefined : { text, blockId: block.id, recordedAt: block.endedAt! }, signal ?? undefined);
        if (!restored || signal?.aborted) return unavailable(message);
        if (result.error) {
          result.error = result.error.replace(JSON.stringify(spill), JSON.stringify(restored));
          if (text != null && typeof spill.path === 'string' && result.error.includes(spill.path)) return unavailable(message);
        }
        view.spill = restored;
        if (serializedCharLen(view as AgentJson) > DEFAULT_TOOL_RESULT_CHAR_BUDGET) return unavailable(message);
        message.content = !result.ok && result.error ? `Error: ${result.error}` : JSON.stringify(view);
      } else if (!pipes.length) unavailable(message);
    } catch { unavailable(message); }
  };
}
