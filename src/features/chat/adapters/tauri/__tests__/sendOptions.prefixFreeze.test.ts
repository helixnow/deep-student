import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setGroupsCache } from '@/features/chat/core/store/groupCache';
import type { SessionGroup } from '@/features/chat/types/group';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { STUDY_SPACE_DEFAULTS, type StudySpaceProfile } from '@/shared/study-space/types';
import {
  recordFocusedCompanion,
  registerWorkbenchCompanionProvider,
  resetCompanionContextForTests,
  type VisibleCompanionEntry,
} from '@/shared/study-space/companionContext';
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
  modeState?: Record<string, unknown>;
  parallelModelIds?: string[];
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
    modeState: params.modeState ?? {},
    sessionMetadata: {},
    features,
    messageOrder,
    activeSkillIds: [],
    pendingContextRefs: [],
    pendingParallelModelIds: params.parallelModelIds ?? [],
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

describe('sendOptions per-session system prompt prefix freezing & companion resolution', () => {
  beforeEach(() => {
    invalidateFrozenSessionSystemPrefix();
    resetCompanionContextForTests();
    useStudySpaceStore.getState().resetForTests();
    setGroupsCache([]);
  });

  it('omits fragile Spaces/<name> prefix instructions while keeping frontend systemPromptOverride byte-stable across group renames', async () => {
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
    expect(turn1.systemPromptOverride).not.toContain('Spaces/Calculus');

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

    expect(turn2.systemPromptOverride).toBe(turn1.systemPromptOverride);
    expect(turn2.systemPromptOverride).not.toContain('Spaces/');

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
    expect(afterReset.systemPromptOverride).toBe(turn1.systemPromptOverride);
  });

  it('applies explicit user toggles (ragEnabled, kbProactive) and Settings group.systemPrompt edits immediately mid-session', async () => {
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
    expect(turn1.systemPromptOverride).not.toContain('Spaces/Physics');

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
    expect(turn2NoKb.systemPromptOverride).toBe('Initial Physics prompt.');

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

    // 3. Editing group.systemPrompt in Settings takes effect immediately
    const editedGroup = makeGroup('grp_phys', 'Physics', 'Updated Physics prompt from Settings.');
    setGroupsCache([editedGroup]);
    const turn4EditedPrompt = await buildSendOptions(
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
    expect(turn4EditedPrompt.systemPromptOverride).toBe('Updated Physics prompt from Settings.');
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

  it('does not spuriously bust the frozen prefix when studySpaceStore hydrates', async () => {
    const group = makeGroup('grp_hydrate', 'Chemistry', 'Chemistry prompt.');
    setGroupsCache([group]);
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

  it('resolves Note A -> Mindmap B -> Close into SendOptions.companion once per send without mutating systemPromptOverride or leaking stale modeState IDs', async () => {
    const group = makeGroup('grp_comp', 'Biology', 'Biology system prompt.');
    setGroupsCache([group]);

    let visible: VisibleCompanionEntry[] = [
      {
        kind: 'note',
        id: 'note_a',
        title: 'Cell Respiration Note',
        surfaceId: 'win_note_a',
        source: 'workbench',
        focused: true,
        revision: '2026-11-01T10:00:00.000Z',
        dirty: false,
      },
    ];
    const unregister = registerWorkbenchCompanionProvider({
      isActive: () => true,
      listVisibleCompanions: () => visible,
    });

    try {
      const turnNote = await buildSendOptions(
        makeHost({
          sessionId: 'sess_comp_1',
          groupId: 'grp_comp',
          kbProactive: true,
          messagesCount: 0,
          modeState: { canvasNoteId: 'note_a' },
          parallelModelIds: ['model_1', 'model_2'],
        }),
      );
      expect(turnNote.companion).toEqual({
        kind: 'note',
        id: 'note_a',
        revision: '2026-11-01T10:00:00.000Z',
        dirty: false,
      });
      expect(turnNote.canvasNoteId).toBe('note_a');
      expect(turnNote.parallelModelIds).toEqual(['model_1', 'model_2']);

      // Switch focus to Mindmap B while Note A stays open in background
      visible = [
        {
          kind: 'note',
          id: 'note_a',
          title: 'Cell Respiration Note',
          surfaceId: 'win_note_a',
          source: 'workbench',
          focused: false,
        },
        {
          kind: 'mindmap',
          id: 'map_b',
          title: 'Krebs Cycle Map',
          surfaceId: 'win_map_b',
          source: 'workbench',
          focused: false,
          selectedNodeId: 'node_krebs_3',
          dirty: true,
        },
      ];
      recordFocusedCompanion({
        sessionId: 'sess_comp_1',
        spaceId: 'grp_comp',
        kind: 'mindmap',
        id: 'map_b',
        surfaceId: 'win_map_b',
      });

      const turnMap = await buildSendOptions(
        makeHost({
          sessionId: 'sess_comp_1',
          groupId: 'grp_comp',
          kbProactive: true,
          messagesCount: 2,
          modeState: { canvasNoteId: 'note_a' },
        }),
      );
      expect(turnMap.companion).toEqual({
        kind: 'mindmap',
        id: 'map_b',
        selectedNodeId: 'node_krebs_3',
        dirty: true,
      });
      // Legacy canvasNoteId is derived ONLY for note targets
      expect(turnMap.canvasNoteId).toBeUndefined();
      expect(turnMap.systemPromptOverride).toBe(turnNote.systemPromptOverride);

      // Close both windows while modeState still retains a stale canvasNoteId
      visible = [];
      const turnClosed = await buildSendOptions(
        makeHost({
          sessionId: 'sess_comp_1',
          groupId: 'grp_comp',
          kbProactive: true,
          messagesCount: 4,
          modeState: { canvasNoteId: 'note_a' },
        }),
      );
      expect(turnClosed.companion).toBeUndefined();
      expect(turnClosed.canvasNoteId).toBeUndefined();
      expect(turnClosed.systemPromptOverride).toBe(turnNote.systemPromptOverride);
    } finally {
      unregister();
    }
  });
});
