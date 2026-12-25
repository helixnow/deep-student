import type { CallContext, Context } from '../../../kernel/api.ts';
import type { QbankPorts } from './ports.ts';

export const QBANK_CHANGED_EVENT = 'qbank://changed';

export interface LearningChange {
  reason: 'questions_created';
  entityIds: string[];
  exam_id: string;
}

/** Capture the calling window per operation. A timer or queue has no originating window. */
export function learningPublisher(ctx: Context, call?: CallContext) {
  return (change: LearningChange) => ctx.backendEvents.emit(QBANK_CHANGED_EVENT, {
    // Existing domain listeners still use action, source and the camel-case exam ID.
    action: 'create_question', source: 'user', examId: change.exam_id,
    origin: call ? 'user' : 'automation',
    ...(call && { originWindow: call.source.window, correlationId: call.invokeId }),
    ...change,
  });
}

/** Call only after commit. A failed broadcast must not make a committed write look retryable. */
export function publishLearningChange(host: QbankPorts, change: LearningChange): void {
  try {
    host.onLearningChange?.(change);
  } catch (error) {
    host.log?.warn(`[qbank] Failed to publish ${change.reason}: ${String(error)}`);
  }
}
