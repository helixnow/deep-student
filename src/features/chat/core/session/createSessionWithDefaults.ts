import { invoke } from '@tauri-apps/api/core';
import type { ChatSession } from '../../types/session';
import { sessionManager } from './sessionManager';
import { groupCache } from '../store/groupCache';
import { skillDefaults } from '../../skills/skillDefaults';
import { getErrorMessage } from '@/utils/errorUtils';
import { getDefaultPermissionPreset } from './permissionPresetDefaults';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import {
  INBOX_FOLDER_ID,
  INBOX_SPACE_FILTER_KEY,
  inferLegacyRootFolderId,
} from '@/shared/study-space/types';
import { getKbScopeRevision, setKbScope } from '../../kbScope/kbScope';

interface CreateSessionWithDefaultsOptions {
  /** Explicit per-session override; never changes the saved global skill defaults. */
  defaultSkillIds?: readonly string[];
  mode: string;
  title?: string | null;
  metadata?: Record<string, unknown> | null;
  groupId?: string | null;
  initConfig?: Record<string, unknown>;
}

function buildMetadata(
  metadata: Record<string, unknown> | null | undefined,
  groupId: string | null | undefined
): Record<string, unknown> | null {
  if (!groupId) return metadata ?? null;
  const group = groupCache.get(groupId);
  if (!group) return metadata ?? null;

  const needsSystemPrompt =
    Boolean(group.systemPrompt) && !metadata?.groupSystemPromptSnapshot;
  const needsRuntimeRoot =
    Boolean(group.defaultRuntimeRootId) && !metadata?.groupDefaultRuntimeRootIdSnapshot;

  if (!needsSystemPrompt && !needsRuntimeRoot) {
    return metadata ?? null;
  }

  const base = metadata ? { ...metadata } : {};
  if (needsSystemPrompt) {
    base.groupSystemPromptSnapshot = group.systemPrompt;
  }
  if (needsRuntimeRoot) {
    base.groupDefaultRuntimeRootIdSnapshot = group.defaultRuntimeRootId;
  }
  return base;
}

export async function createSessionWithDefaults(options: CreateSessionWithDefaultsOptions): Promise<ChatSession> {
  const metadata = buildMetadata(options.metadata, options.groupId);
  const session = await invoke<ChatSession>('chat_v2_create_session', {
    mode: options.mode,
    title: options.title ?? null,
    metadata: metadata ?? null,
    groupId: options.groupId ?? null,
  });

  const store = sessionManager.getOrCreate(session.id, {
    mode: options.mode,
    initConfig: options.initConfig,
  });

  const initialTitle = (session.title ?? options.title ?? '').trim();
  store.setState({
    ...(initialTitle ? { title: initialTitle } : {}),
    groupId: session.groupId ?? options.groupId ?? null,
    sessionMetadata: (metadata ?? null) as Record<string, unknown> | null,
  });

  // 新会话默认权限档位：沿用用户上次选择的安全档（cautious/relaxed）。
  // 产品默认（relaxed）时跳过——前后端初始态已是 relaxed，无需多一次 IPC；
  // 高权限档从不被记忆（见 permissionPresetDefaults），此处只可能命中 cautious。
  const defaultPreset = getDefaultPermissionPreset();
  if (defaultPreset !== 'relaxed') {
    try {
      await store.getState().setPermissionPreset(defaultPreset);
    } catch (presetError) {
      console.warn(
        '[createSessionWithDefaults] Failed to apply default permission preset:',
        getErrorMessage(presetError),
      );
    }
  }

  const groupDefaults = options.groupId ? groupCache.get(options.groupId)?.defaultSkillIds ?? [] : [];
  const effectiveDefaults = options.defaultSkillIds ?? skillDefaults.getEffective(groupDefaults);

  if (effectiveDefaults.length > 0) {
    // 等待 skills 加载完成，避免首次安装时 skills 尚未注册导致激活失败
    const { skillRegistry } = await import('../../skills/registry');
    await skillRegistry.waitForSkillsLoaded();

    const failedSkills: string[] = [];
    for (const skillId of effectiveDefaults) {
      try {
        const success = await store.getState().activateSkill(skillId);
        if (!success) {
          failedSkills.push(skillId);
        }
      } catch (error: unknown) {
        failedSkills.push(skillId);
        console.warn('[createSessionWithDefaults] Failed to activate skill:', skillId, getErrorMessage(error));
      }
    }
    // 默认技能现在直接走结构化 skill state 主链，不再依赖 skill_instruction UI 标记

    // 🔧 通知用户哪些默认技能激活失败
    if (failedSkills.length > 0) {
      const { showGlobalNotification } = await import('@/components/UnifiedNotification');
      const { default: i18n } = await import('@/i18n');
      showGlobalNotification(
        'warning',
        i18n.t('skills:errors.defaultActivationFailed', {
          skills: failedSkills.join(', '),
        })
      );
    }
  }

  // === Inject group pinned resources ===
  if (options.groupId) {
    const pinnedIds = groupCache.get(options.groupId)?.pinnedResourceIds ?? [];
    if (pinnedIds.length > 0) {
      try {
        const { getResourceRefsV2 } = await import('../../context/vfsRefApi');
        const { resourceStoreApi } = await import('../../resources');
        const refsResult = await getResourceRefsV2(pinnedIds);
        if (refsResult.ok && refsResult.value.refs.length > 0) {
          const currentRefs = store.getState().pendingContextRefs;
          const newRefs = [...currentRefs];
          const existingResourceIds = new Set(currentRefs.map((r) => r.resourceId));
          for (const vfsRef of refsResult.value.refs) {
            try {
              const resourceResult = await resourceStoreApi.createOrReuse({
                type: vfsRef.type as import('../../context/types').ResourceType,
                data: JSON.stringify({ refs: [vfsRef], totalCount: 1, truncated: false }),
                sourceId: vfsRef.sourceId,
                metadata: { name: vfsRef.name, title: vfsRef.name },
              });
              if (existingResourceIds.has(resourceResult.resourceId)) continue;
              existingResourceIds.add(resourceResult.resourceId);
              newRefs.push({
                resourceId: resourceResult.resourceId,
                hash: resourceResult.hash,
                typeId: vfsRef.type,
                isSticky: true,
                displayName: vfsRef.name,
              });
            } catch (refErr) {
              console.warn('[createSessionWithDefaults] Failed to create pinned resource ref:', vfsRef.sourceId, refErr);
            }
          }
          if (newRefs.length > currentRefs.length) {
            store.setState({ pendingContextRefs: newRefs, pendingContextRefsDirty: false });
            console.log('[createSessionWithDefaults] Injected group pinned resources:', newRefs.length - currentRefs.length);
          }
        }
      } catch (pinnedErr) {
        console.warn('[createSessionWithDefaults] Failed to inject pinned resources:', getErrorMessage(pinnedErr));
      }
    }
  }

  const effectiveGroupId = (session.groupId ?? options.groupId ?? '').trim();
  if (
    effectiveGroupId &&
    effectiveGroupId !== INBOX_FOLDER_ID &&
    effectiveGroupId !== INBOX_SPACE_FILTER_KEY &&
    effectiveGroupId !== 'ungrouped'
  ) {
    const cachedGroup = groupCache.get(effectiveGroupId);
    const spaceState = useStudySpaceStore.getState();
    const rootFolderId = (
      spaceState.getStudySpace(effectiveGroupId, cachedGroup)?.rootFolderId?.trim() ||
      spaceState.profilesBySpaceId[effectiveGroupId]?.rootFolderId?.trim() ||
      (cachedGroup ? inferLegacyRootFolderId(cachedGroup) : null) ||
      ''
    ).trim();
    if (rootFolderId && getKbScopeRevision(session.id) === 0) {
      try {
        await setKbScope(session.id, [rootFolderId]);
      } catch (kbScopeError) {
        console.warn(
          '[createSessionWithDefaults] Failed to initialize study space KB scope:',
          getErrorMessage(kbScopeError),
        );
      }
    }
  }

  return session;
}
