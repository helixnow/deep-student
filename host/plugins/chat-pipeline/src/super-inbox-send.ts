/**
 * `chat.send@1` for the Super inbox (super_session/inbox.rs:900-973): send_message.rs
 * `run_send_message_pipeline_owned` on the chat-owned send execution, plus the goal/runtime.rs turn-end hooks.
 * The delivery owns the stream registration; the pipeline saves the user message (skip_user_message_save = None).
 */
import type { SendMessagePipeline, SendMessageRequest } from '../../agent-orchestration/api.ts';
import type { BackendSendRequest, ChatSessionService, ChatV2State, SendPipelinePort } from '../../chat/api.ts';

export const SUPER_INBOX_SEND_SERVICE = 'chat.send@1';

export interface SuperInboxSendDeps {
  sessions(): ChatSessionService;
  state(): ChatV2State | undefined;
  /** `undefined` once chat-pipeline is disposed: a pending goal continuation then stops (goal/runtime.rs). */
  port(): SendPipelinePort | undefined;
}

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`Service "${name}" is not published; chat.send@1 cannot run the send pipeline without it.`);
  return value;
}

function backendRequest(request: SendMessageRequest): BackendSendRequest {
  return {
    sessionId: request.sessionId,
    content: request.content,
    options: { ...request.options, skipUserMessageSave: request.skipUserMessageSave },
    userMessageId: request.userMessageId,
    assistantMessageId: request.assistantMessageId,
    userContextRefs: request.userContextRefs,
    pathMap: request.pathMap,
    workspaceId: request.workspaceId,
  };
}

export function createSuperInboxSendPipeline(deps: SuperInboxSendDeps): SendMessagePipeline {
  const port = (): SendPipelinePort => required(deps.port(), 'chatPipeline');
  return {
    runSendMessage: (window, request, registration) => deps.sessions()
      .createSendExecution(port(), required(deps.state(), 'chatState'))
      .runSendMessage(window, backendRequest(request), registration),
    spawnGoalContinuation: (window, sessionId) => { deps.sessions().activeGoalRuntime()?.spawnContinuation(window, sessionId); },
    settleActiveGoal: (window, sessionId, status) => { deps.sessions().activeGoalRuntime()?.settleActive(window, sessionId, status); },
  };
}
