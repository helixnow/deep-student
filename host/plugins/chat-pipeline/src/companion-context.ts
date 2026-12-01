import type { Context } from '@deepseek-ai/cordis';
import type { PipelineContext } from './pipeline-context.ts';
import type { CanvasNoteInfo } from './prompt-builder.ts';

/**
 * Resolves the optional split-screen companion (`<canvas_note>` / mind-map context)
 * attached to `turnVolatile` on the current user message.
 * WP-2 replaces this default no-op with full note + mind-map co-vision resolution.
 */
export async function resolveCompanionPromptBlock(
  _ctx: Context,
  _execution: PipelineContext,
): Promise<CanvasNoteInfo | null> {
  return null;
}
