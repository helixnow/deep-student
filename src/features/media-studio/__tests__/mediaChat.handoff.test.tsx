import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useCrossFeatureHandoffs } from '@/app/hooks/useCrossFeatureHandoffs';
import { useShellNavigationEvents } from '@/app/hooks/useShellNavigationEvents';
import { OverlayCoordinatorProvider } from '@/components/shared/OverlayCoordinator';
import { DialogControlProvider } from '@/contexts/DialogControlContext';
import { adapterManager } from '@/features/chat/adapters/AdapterManager';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { ChatV2Page } from '@/features/chat/pages/ChatV2Page';
import {
  buildHiddenDraftSessionMetadata,
  clearHiddenDraftSessionId,
  getDraftSessionScope,
  persistHiddenDraftSessionId,
} from '@/features/chat/pages/draftSession';
import { courseStudySkill } from '@/features/chat/skills/builtin/course-study';
import { knowledgeRetrievalSkill } from '@/features/chat/skills/builtin-tools/knowledge-retrieval';
import { learningResourceSkill } from '@/features/chat/skills/builtin-tools/learning-resource';
import { skillRegistry } from '@/features/chat/skills/registry';
import type { MediaStudyCompanionRenderContext } from '@/features/learning-hub/apps/views/media/mediaStudyCompanion';
import { resetChatNavigationHandshakeForTest } from '@/shared/pendingChatNavigation';
import { useViewStore } from '@/stores/viewStore';
import type { CurrentView } from '@/types/navigation';
import { clearChatHandoffReturnView, getChatHandoffReturnView } from '@/utils/chatHandoffReturn';
import { getCtInvokeCalls, resetCtInvokeHandlers, setCtInvokeHandlers } from '../../../../tests/ct/mocks/tauri-core-mock';
import { MediaAskTab, MediaPracticeTab } from '../components/MediaStudyTabs';

vi.hoisted(() => vi.stubGlobal('__TAURI_INTERNALS__', {}));

const ctx: MediaStudyCompanionRenderContext = {
  resourceId: 'file_lecture',
  kind: 'video',
  src: 'blob:isolated-fixture',
  fileName: '分析课.mp4',
  transcriptStatus: 'done',
  hasTranscript: true,
  doneSegments: 1,
  totalSegments: 1,
  segments: [{ idx: 0, startMs: 1_000, endMs: 5_000, text: '三角不等式', status: 'done' }],
  chapters: [],
  currentChapterIndex: 0,
  seekTo: vi.fn(),
  getCurrentTime: () => 5,
};
const meta = { name: ctx.fileName, mimeType: 'video/mp4', size: 1024 };

function StudyAndChat() {
  const [view, setView] = React.useState<CurrentView>('media');
  const { openInLearningHub } = useShellNavigationEvents(setView, false);
  useCrossFeatureHandoffs(openInLearningHub, setView, false);
  React.useEffect(() => { useViewStore.getState().setCurrentView(view); }, [view]);
  return <>
    <MediaPracticeTab ctx={ctx} meta={meta} visible={false} />
    <MediaAskTab ctx={ctx} meta={meta} />
    {view === 'chat-v2' && <ChatV2Page />}
  </>;
}

it.each([false, true])('opens practice and transfers the lecture before model lookup, preserving drafts (stored draft %s)', async (stored) => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  const sessions = new Map<string, Record<string, unknown>>();
  const scope = getDraftSessionScope('chat');
  const prior = 'sess_prior_lecture';
  const priorQuestion = '请保留原先那份推导';
  if (stored) {
    const now = new Date().toISOString();
    sessions.set(prior, {
      id: prior, mode: 'chat', persistStatus: 'active', createdAt: now, updatedAt: now,
      metadata: buildHiddenDraftSessionMetadata(null, scope),
    });
    persistHiddenDraftSessionId(scope, prior);
  }
  // Draft restoration precedes the optional model metadata in the real adapter.
  let finishModelLookup!: () => void;
  const modelLookup = new Promise(resolve => { finishModelLookup = () => resolve({}); });
  setCtInvokeHandlers({
    chat_v2_list_sessions: () => [],
    chat_v2_list_groups: () => [],
    workspace_list_all: () => [],
    vfs_study_space_list_profiles: () => [],
    vfs_space_mount_list: () => [],
    get_api_configurations: () => [],
    get_model_assignments: () => modelLookup,
    chat_v2_count_sessions: () => 0,
    chat_v2_create_session: (_, payload) => {
      const id = 'sess_media_' + sessions.size;
      const now = new Date().toISOString();
      const session = { ...payload, id, updatedAt: now, createdAt: now, persistStatus: 'active' };
      sessions.set(id, session);
      return session;
    },
    chat_v2_get_session: (_, payload) => sessions.get(String(payload?.sessionId)) ?? null,
    chat_v2_load_session: (_, payload) => ({
      session: sessions.get(String(payload?.sessionId)), messages: [], blocks: [],
      state: payload?.sessionId === prior ? { sessionId: prior, inputValue: priorQuestion } : undefined,
    }),
    chat_v2_update_session_settings: (_, payload) => {
      const id = String(payload?.sessionId);
      const session = Object.assign({}, sessions.get(id), payload?.settings);
      sessions.set(id, session);
      return session;
    },
    vfs_get_resource_refs: () => ({
      refs: [{ sourceId: ctx.resourceId, type: 'file', resourceHash: 'v1' }], totalCount: 1, truncated: false,
    }),
    vfs_create_or_reuse: () => ({ resourceId: 'res_lecture', hash: 'v1', isNew: false }),
  });
  const skills = [courseStudySkill, knowledgeRetrievalSkill, learningResourceSkill];
  for (const skill of skills) skillRegistry.register(skill);
  skillRegistry.markSkillsLoaded();
  const view = render(
    <OverlayCoordinatorProvider><DialogControlProvider><StudyAndChat /></DialogControlProvider></OverlayCoordinatorProvider>,
  );
  const current = () => sessionManager.peek(sessionManager.getCurrentSessionId() ?? '')?.getState();
  try {
    const practice = view.container.querySelector<HTMLButtonElement>('[data-media-practice="questions"]')!;
    fireEvent.click(practice);
    expect(practice).toBeDisabled();
    expect(practice).toHaveAttribute('aria-busy', 'true');
    await waitFor(() => expect(current()?.attachments[0]?.sourceId).toBe(ctx.resourceId), { timeout: 5000 });
    const first = sessionManager.getCurrentSessionId()!;
    if (stored) {
      expect(first).not.toBe(prior);
      expect(sessionManager.peek(prior)?.getState().inputValue).toBe(priorQuestion);
    }
    const editor = screen.getByTestId('input-bar-v2-textarea');
    expect(editor).toHaveValue('mediaStudio:practice.prompt.questions');
    expect(getChatHandoffReturnView()).toBe('media');
    expect(current()?.activeSkillIds).toContain('course-study');
    fireEvent.change(editor, { target: { value: '请保留我的问题' } });

    fireEvent.click(screen.getByRole('button', { name: '移除上下文锚点' }));
    const promote = screen.getByTestId('promote-to-main-chat-btn');
    fireEvent.click(promote);
    expect(promote).toBeDisabled();
    expect(promote).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(promote);
    await waitFor(() => expect(promote).toBeEnabled(), { timeout: 5000 });
    expect(sessions.size).toBe(stored ? 3 : 2);
    expect(sessionManager.getCurrentSessionId()).not.toBe(first);
    expect(current()?.attachments).toMatchObject([{ resourceId: 'res_lecture', sourceId: ctx.resourceId }]);
    expect(current()?.activeSkillIds).toContain('course-study');
    expect(screen.getByTestId('input-bar-v2-textarea')).toHaveValue('');
    const saved = getCtInvokeCalls().filter(call =>
      call.command === 'chat_v2_save_session' && call.payload?.sessionId === first);
    expect(saved.at(-1)?.payload?.sessionState).toMatchObject({
      inputValue: '请保留我的问题', pendingContextRefsJson: expect.stringContaining('res_lecture'),
    });
    expect(sessionManager.peek(first)?.getState().attachments).toHaveLength(1);
    expect(getCtInvokeCalls().filter(call => call.command === 'vfs_get_resource_refs')).toHaveLength(2);
    expect(getCtInvokeCalls().some(call => call.command === 'get_model_assignments')).toBe(true);
    expect(getCtInvokeCalls().some(call => call.command === 'chat_v2_send_message')).toBe(false);
  } finally {
    await act(async () => {
      finishModelLookup();
      await Promise.all(adapterManager.getAllAdapterIds().map(id => adapterManager.get(id)?.setupPromise));
    });
    view.unmount();
    await adapterManager.destroyAll();
    await sessionManager.destroyAll();
    for (const skill of skills) skillRegistry.unregister(skill.id);
    clearChatHandoffReturnView();
    clearHiddenDraftSessionId(scope);
    resetChatNavigationHandshakeForTest();
    resetCtInvokeHandlers();
    vi.unstubAllGlobals();
  }
}, 15_000);
