import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setGroupsCache } from '@/features/chat/core/store/groupCache';
import type { SessionGroup } from '@/features/chat/types/group';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { STUDY_SPACE_DEFAULTS, type StudySpaceProfile } from '@/shared/study-space/types';
import { PROACTIVE_KB_SYSTEM_PROMPT } from '../../../skills/builtin-tools/knowledge-retrieval';
import type { TauriAdapterHost } from '../adapterHost';
import {
  buildSendOptions,
  getFrozenSessionSystemPrefixCacheSize,
  invalidateFrozenSessionSystemPrefix,
} from '../sendOptions';

vi.mock('@/features/workbench', () => ({
  resolveOpenDesktopCanvasNoteId: vi.fn(() => undefined),
}));

function makeGroup(id: string, name: string, systemPrompt: string): SessionGroup {
  return {
    id,
    name,
    systemPrompt,
    defaultSkillIds: [],
    pinnedResourceIds: [],
    rootFolderId: 'fld_root',
    sortOrder: 0,
    persistStatus: 'active',
    createdAt: '2026-11-01T08:00:00Z',
    updatedAt: '2026-11-01T08:00:00Z',
  };
}

function makeProfile(spaceId: string, memoryScope: StudySpaceProfile['memoryScope']): StudySpaceProfile {
  return {
    spaceId,
    rootFolderId: 'fld_root',
    examDate: null,
    dailyBudgetMinutes: 45,
    targetRetention: 0.9,
    workbenchLayoutPreset: 'split_reader_chat',
    defaultDeckId: null,
    memoryScope,
    createdAt: '2026-11-01T08:00:00Z',
    updatedAt: '2026-11-01T08:00:00Z',
  };
}

function makeHost(params: {
  sessionId: string;
  adapterInstanceId?: number;
  groupId: string | null;
  kbProactive: boolean;
  ragEnabled?: boolean;
  memoryEnabled?: boolean;
  messagesCount?: number;
}): TauriAdapterHost {
  const features = new Map<string, boolean>([
    ['userMemory', params.memoryEnabled ?? true],
    ['rag', params.ragEnabled ?? true],
    ['kbProactive', params.kbProactive],
    ['webSearch', false],
    ['anki', false],
  ]);

  const messageOrder = Array.from({ length: params.messagesCount ?? 0 }, (_, idx) => `msg_${idx}`);

  const state: any = {
    sessionId: params.sessionId,
    groupId: params.groupId,
    mode: 'chat',
    modeState: {},
    sessionMetadata: {},
    features,
    messageOrder,
    activeSkillIds: [],
    pendingContextRefs: [],
    pendingParallelModelIds: [],
    chatParams: {
      modelId: 'cfg_test_chat',
      model2OverrideId: '',
      temperature: 0.7,
      topP: 1,
      maxTokens: 2048,
      enableThinking: false,
      thinkingBudget: 0,
      contextLimit: 32000,
    },
  };

  return {
    sessionId: params.sessionId,
    adapterInstanceId: params.adapterInstanceId,
    getCurrentState: () => state,
    resolveInputContextLimit: () => 32000,
    getContextTruncateLimit: () => 32000,
    notifyContextTruncated: () => undefined,
    getStructuredSkillStateFromStore: () => null,
    collectMcpToolSchemas: async () => [],
    buildSystemPromptWithSkills: async (basePrompt?: string) => basePrompt,
  } as unknown as TauriAdapterHost;
}

describe('sendOptions per-session system prompt prefix freezing', () => {
  beforeEach(() => {
    invalidateFrozenSessionSystemPrefix();
    useStudySpaceStore.getState().resetForTests();
    setGroupsCache([]);
  });

  it('keeps background memoryPromptBlock refreshes frozen on Turn 2+ while sameContext matches', async () => {
    const group = makeGroup('grp_calc', 'Calculus', 'Original Calculus prompt.');
    setGroupsCache([group]);
    useStudySpaceStore.setState({
      groupsById: { grp_calc: group },
      profilesBySpaceId: { grp_calc: makeProfile('grp_calc', 'space_isolated') },
    });

    const turn1 = await buildSendOptions(
      makeHost({
        sessionId: 'sess_freeze_1',
        adapterInstanceId: 101,
        groupId: 'grp_calc',
        kbProactive: true,
        messagesCount: 0,
      }),
    );
    expect(turn1.systemPromptOverride).toContain('Original Calculus prompt.');
    expect(turn1.systemPromptOverride).toContain(PROACTIVE_KB_SYSTEM_PROMPT);
    expect(turn1.systemPromptOverride).toContain('folderPath="Spaces/Calculus"');

    // Simulate background metadata refresh renaming the space while explicit user controls stay unchanged
    const renamedGroup = makeGroup('grp_calc', 'Calculus Renamed', 'Original Calculus prompt.');
    setGroupsCache([renamedGroup]);
    useStudySpaceStore.setState({
      groupsById: { grp_calc: renamedGroup },
      profilesBySpaceId: { grp_calc: makeProfile('grp_calc', 'space_isolated') },
    });

    const turn2 = await buildSendOptions(
      makeHost({
        sessionId: 'sess_freeze_1',
        adapterInstanceId: 101,
        groupId: 'grp_calc',
        kbProactive: true,
        messagesCount: 2,
      }),
    );

    // Byte-identical prefix preserved for KV cache hit across background metadata refreshes
    expect(turn2.systemPromptOverride).toBe(turn1.systemPromptOverride);
    expect(turn2.systemPromptOverride).toContain('folderPath="Spaces/Calculus"');

    // Explicit invalidation allows background refresh to take effect cleanly
    invalidateFrozenSessionSystemPrefix('sess_freeze_1');
    const afterReset = await buildSendOptions(
      makeHost({
        sessionId: 'sess_freeze_1',
        adapterInstanceId: 101,
        groupId: 'grp_calc',
        kbProactive: true,
        messagesCount: 2,
      }),
    );
    expect(afterReset.systemPromptOverride).toContain('folderPath="Spaces/Calculus Renamed"');
  });

  it('applies explicit user toggles (ragEnabled, kbProactive, memoryEnabled) and Settings edits immediately mid-session', async () => {
    const group = makeGroup('grp_phys', 'Physics', 'Initial Physics prompt.');
    setGroupsCache([group]);
    useStudySpaceStore.setState({
      groupsById: { grp_phys: group },
      profilesBySpaceId: { grp_phys: makeProfile('grp_phys', 'space_isolated') },
    });

    const turn1 = await buildSendOptions(
      makeHost({
        sessionId: 'sess_toggle_1',
        adapterInstanceId: 201,
        groupId: 'grp_phys',
        ragEnabled: true,
        kbProactive: true,
        memoryEnabled: true,
        messagesCount: 0,
      }),
    );
    expect(turn1.systemPromptOverride).toContain('Initial Physics prompt.');
    expect(turn1.systemPromptOverride).toContain(PROACTIVE_KB_SYSTEM_PROMPT);
    expect(turn1.systemPromptOverride).toContain('folderPath="Spaces/Physics"');

    // 1. Disabling kbProactive takes effect immediately on Turn 2
    const turn2NoKb = await buildSendOptions(
      makeHost({
        sessionId: 'sess_toggle_1',
        adapterInstanceId: 201,
        groupId: 'grp_phys',
        ragEnabled: true,
        kbProactive: false,
        memoryEnabled: true,
        messagesCount: 2,
      }),
    );
    expect(turn2NoKb.systemPromptOverride).not.toContain(PROACTIVE_KB_SYSTEM_PROMPT);
    expect(turn2NoKb.systemPromptOverride).toContain('folderPath="Spaces/Physics"');

    // 2. Re-enabling kbProactive then disabling ragEnabled drops PROACTIVE_KB_SYSTEM_PROMPT immediately
    await buildSendOptions(
      makeHost({
        sessionId: 'sess_toggle_1',
        adapterInstanceId: 201,
        groupId: 'grp_phys',
        ragEnabled: true,
        kbProactive: true,
        memoryEnabled: true,
        messagesCount: 2,
      }),
    );
    const turn3NoRag = await buildSendOptions(
      makeHost({
        sessionId: 'sess_toggle_1',
        adapterInstanceId: 201,
        groupId: 'grp_phys',
        ragEnabled: false,
        kbProactive: true,
        memoryEnabled: true,
        messagesCount: 4,
      }),
    );
    expect(turn3NoRag.systemPromptOverride).not.toContain(PROACTIVE_KB_SYSTEM_PROMPT);

    // 3. Disabling memoryEnabled drops memoryPromptBlock immediately
    const turn4NoMemory = await buildSendOptions(
      makeHost({
        sessionId: 'sess_toggle_1',
        adapterInstanceId: 201,
        groupId: 'grp_phys',
        ragEnabled: false,
        kbProactive: true,
        memoryEnabled: false,
        messagesCount: 6,
      }),
    );
    expect(turn4NoMemory.systemPromptOverride).not.toContain('Spaces/Physics');

    // 4. Editing group.systemPrompt in Settings takes effect immediately
    const editedGroup = makeGroup('grp_phys', 'Physics', 'Updated Physics prompt from Settings.');
    setGroupsCache([editedGroup]);
    const turn5EditedPrompt = await buildSendOptions(
      makeHost({
        sessionId: 'sess_toggle_1',
        adapterInstanceId: 201,
        groupId: 'grp_phys',
        ragEnabled: false,
        kbProactive: true,
        memoryEnabled: true,
        messagesCount: 8,
      }),
    );
    expect(turn5EditedPrompt.systemPromptOverride).toContain('Updated Physics prompt from Settings.');
    expect(turn5EditedPrompt.systemPromptOverride).not.toContain('Initial Physics prompt.');

    // 5. Editing Study Space memoryScope in Settings takes effect immediately
    useStudySpaceStore.setState({
      groupsById: { grp_phys: editedGroup },
      profilesBySpaceId: { grp_phys: makeProfile('grp_phys', 'global_only') },
    });
    const turn6GlobalOnly = await buildSendOptions(
      makeHost({
        sessionId: 'sess_toggle_1',
        adapterInstanceId: 201,
        groupId: 'grp_phys',
        ragEnabled: false,
        kbProactive: true,
        memoryEnabled: true,
        messagesCount: 10,
      }),
    );
    expect(turn6GlobalOnly.systemPromptOverride).toBe('Updated Physics prompt from Settings.');
    expect(turn6GlobalOnly.systemPromptOverride).not.toContain('Spaces/Physics');
  });

  it('does not freeze stale settings when Turn 1 failed before persisting (hasPriorTurns === false)', async () => {
    const group = makeGroup('grp_retry', 'Linear Algebra', 'Initial LA prompt.');
    setGroupsCache([group]);
    useStudySpaceStore.setState({
      groupsById: { grp_retry: group },
      profilesBySpaceId: { grp_retry: makeProfile('grp_retry', 'space_isolated') },
    });

    const failedAttempt = await buildSendOptions(
      makeHost({
        sessionId: 'sess_retry_1',
        adapterInstanceId: 301,
        groupId: 'grp_retry',
        kbProactive: true,
        memoryEnabled: true,
        messagesCount: 0,
      }),
    );
    expect(failedAttempt.systemPromptOverride).toContain('folderPath="Spaces/Linear Algebra"');

    // Turn 1 failed before persisting, and space name updated before retry (same adapterInstanceId!)
    const updatedGroup = makeGroup('grp_retry', 'Linear Algebra II', 'Initial LA prompt.');
    setGroupsCache([updatedGroup]);
    useStudySpaceStore.setState({
      groupsById: { grp_retry: updatedGroup },
      profilesBySpaceId: { grp_retry: makeProfile('grp_retry', 'space_isolated') },
    });

    const retryAttempt = await buildSendOptions(
      makeHost({
        sessionId: 'sess_retry_1',
        adapterInstanceId: 301,
        groupId: 'grp_retry',
        kbProactive: true,
        memoryEnabled: true,
        messagesCount: 0,
      }),
    );
    expect(retryAttempt.systemPromptOverride).toContain('folderPath="Spaces/Linear Algebra II"');
  });

  it('bounds the frozen session cache to 32 entries with LRU eviction', async () => {
    const group = makeGroup('grp_lru', 'Physics', 'Physics prompt.');
    setGroupsCache([group]);

    for (let i = 0; i < 40; i += 1) {
      await buildSendOptions(
        makeHost({
          sessionId: `sess_lru_${i}`,
          adapterInstanceId: i + 1,
          groupId: 'grp_lru',
          kbProactive: false,
          memoryEnabled: false,
        }),
      );
    }

    expect(getFrozenSessionSystemPrefixCacheSize()).toBe(32);
  });

  it('does not spuriously bust the frozen prefix when studySpaceStore hydrates with default memoryScope', async () => {
    const group = makeGroup('grp_hydrate', 'Chemistry', 'Chemistry prompt.');
    setGroupsCache([group]);
    // Turn 1 before useStudySpaceStore has hydrated profilesBySpaceId[grp_hydrate]
    const turn1 = await buildSendOptions(
      makeHost({
        sessionId: 'sess_hydrate_1',
        adapterInstanceId: 401,
        groupId: 'grp_hydrate',
        kbProactive: false,
        memoryEnabled: true,
        messagesCount: 0,
      }),
    );
    expect(turn1.systemPromptOverride).toContain('preferredFolderPath="Spaces/Chemistry"');

    // Store finishes hydrating with STUDY_SPACE_DEFAULTS.memoryScope alongside a background rename
    const renamedGroup = makeGroup('grp_hydrate', 'Chemistry Updated', 'Chemistry prompt.');
    setGroupsCache([renamedGroup]);
    useStudySpaceStore.setState({
      groupsById: { grp_hydrate: renamedGroup },
      profilesBySpaceId: {
        grp_hydrate: makeProfile('grp_hydrate', STUDY_SPACE_DEFAULTS.memoryScope),
      },
    });

    const turn2 = await buildSendOptions(
      makeHost({
        sessionId: 'sess_hydrate_1',
        adapterInstanceId: 401,
        groupId: 'grp_hydrate',
        kbProactive: false,
        memoryEnabled: true,
        messagesCount: 2,
      }),
    );

    expect(turn2.systemPromptOverride).toBe(turn1.systemPromptOverride);
  });
});
