import type { Block, BlockType, BlockStatus } from '../types/block';
import type { Message, ReplaySkillPayloadSnapshot } from '../types/message';
import type {
  ChatStore,
  LoadSessionResponseType,
  SessionRestoreBaseline as RestoreIdentityBaseline,
} from '../types';
import type { ChatStoreState, SetState, GetState } from './types';
import { createDefaultChatParams } from './types';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { sessionSwitchPerf } from '../../debug/sessionSwitchPerf';
import { modeRegistry } from '../../registry';
import { SKILL_INSTRUCTION_TYPE_ID } from '../../skills/types';
import { skillDefaults } from '../../skills/skillDefaults';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import i18n from 'i18next';
import {
  isWorkbenchToolName,
  markWorkbenchBlockRestored,
  remapWorkbenchBlockType,
} from '@/features/chat/utils/workbenchBlockRemap';
import { rememberDroppedFolder, revokeAttachmentBlobUrls } from './attachmentBlobUtils';
import { restoreSharedContext } from './sharedContext';
import { isUnfinishedVariant } from './variantActions';
import { resetTransientRuntimes } from './transientRuntimeRegistry';
import { parsePendingContextRefsJson } from './pendingContextRefsParser';
import { normalizeRestoredComposerState, resolveDraftFile, restoreDraftFiles } from './composerStateMigration';
// Builtin tool & skill ID catalog kept in sync via restoreActions.builtinToolCatalog.test.ts
// so cold-start session restoration does not eagerly bundle 380KB+ of skill prompt definitions.

export type SessionRestoreBaseline = RestoreIdentityBaseline & Partial<
  Pick<ChatStoreState, 'messageMap' | 'blocks' | 'inputValue' | 'pendingContextRefs'>
>;

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

type PersistedSkillState = {
  manualPinnedSkillIds?: string[];
  modeRequiredBundleIds?: string[];
  agenticSessionSkillIds?: string[];
  branchLocalSkillIds?: string[];
  version?: number;
};

function parsePersistedSkillState(raw?: string): PersistedSkillState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PersistedSkillState;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    console.warn('[ChatStore] Failed to parse skillStateJson, falling back to legacy fields:', error);
    return null;
  }
}

function normalizeStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

export const CURRENT_BUILTIN_TOOL_NAMES = new Set<string>([
  'app_diagnostics_query','arxiv_search','ask_user','attachment_extract','attachment_list','attachment_read','attachment_stage','automation_cancel_run','automation_delete','automation_list','automation_propose','automation_retry_run','automation_run_now','automation_runs','automation_set_enabled','automation_update','backup_config_get','backup_config_set','backup_create','backup_job_status','backup_status','browser_back','browser_batch','browser_click','browser_close','browser_downloads','browser_extract_content','browser_file_upload','browser_hover','browser_import_download','browser_navigate','browser_observe','browser_open','browser_press_key','browser_save_page','browser_screenshot','browser_scroll','browser_select_option','browser_snapshot','browser_tabs','browser_type','browser_wait_for','cite_format','connector_operation_commit','connector_operation_confirm','connector_operation_draft','connector_registry','coordinator_sleep','custom_agent_apply','custom_agent_get','custom_agent_list','custom_agent_propose','custom_agent_remove','daily_sprint_build','daily_sprint_get','document_parse','document_parse_status','docx_create','docx_extract_tables','docx_get_metadata','docx_read_structured','docx_replace_text','docx_to_spec','dstu_config_search_get','dstu_config_search_key_set','dstu_config_search_set','dstu_config_search_test','dstu_delete','dstu_folder_create','dstu_folder_rename','dstu_import_directory','dstu_list_trash','dstu_move','dstu_plugin_api_list','dstu_plugin_api_read','dstu_plugin_app_restart','dstu_plugin_config_get','dstu_plugin_configure','dstu_plugin_diagnose','dstu_plugin_export','dstu_plugin_inventory','dstu_plugin_propose_install','dstu_plugin_rollback','dstu_plugin_set_enabled','dstu_plugin_status','dstu_plugin_validate','dstu_plugin_write_source','dstu_purge','dstu_rename','dstu_restore','dstu_set_favorite','dstu_upload_file','essay_create_custom_mode','essay_delete_custom_mode','essay_delete_session','essay_get_result','essay_grade','essay_grade_status','essay_grade_wait','essay_list_modes','essay_list_results','essay_list_sessions','essay_update_custom_mode','file_manager_commit','file_manager_plan','file_manager_restore','folder_list','fsrs_get_scheduler_config','fsrs_update_scheduler_config','git_branch','git_commit','git_diff','git_log','git_status','goal_create','goal_get','goal_update','group_archive','group_create','group_delete','group_list','group_restore','group_update','image_generate','index_rebuild','index_status','insight_recall','learner_profile_get','learner_profile_update','learning_overview','lineage_forget','llm_config_budget_get','llm_config_budget_set','llm_config_failover_get','llm_config_failover_set','llm_config_models_fetch','llm_config_profile_delete','llm_config_profile_upsert','llm_config_profiles_list','llm_config_test','llm_config_vendor_key_set','llm_config_vendor_upsert','llm_config_vendors_list','llm_usage_query','load_skills','local_shell_execute','local_shell_preflight','media_bilibili_add','media_bilibili_probe','media_capabilities','media_transcribe','memory_add_relation','memory_batch_move','memory_delete','memory_export_all','memory_list','memory_log_activity','memory_read','memory_remove_relation','memory_rule_list','memory_rule_remove','memory_rule_upsert','memory_search','memory_update_by_id','memory_update_tags','memory_write','memory_write_batch','memory_write_smart','mindmap_create','mindmap_delete','mindmap_diff_versions','mindmap_edit_nodes','mindmap_import','mindmap_update','mindmap_versions','model_assignments_get','model_assignments_set','model_profile_add','note_append','note_create','note_delete','note_links','note_list','note_read','note_replace','note_review','note_search','note_set','note_set_review_date','note_update_tags','notes_export_recover','notes_import','office_fidelity_inspect','paper_save','pdf_page_image','pomodoro_daily_stats','pomodoro_record_create','pomodoro_record_delete','pomodoro_record_list','pomodoro_today_stats','pptx_create','pptx_extract_tables','pptx_get_metadata','pptx_read_structured','pptx_replace_text','pptx_to_spec','ptc_run','qbank_ai_grade','qbank_batch_import','qbank_batch_update_questions','qbank_commit_authoring_draft','qbank_create_question','qbank_delete_group','qbank_delete_material','qbank_delete_practice','qbank_delete_questions','qbank_export','qbank_generate_mock_exam','qbank_generate_paper','qbank_generate_questions','qbank_generate_variant','qbank_get_activity_heatmap','qbank_get_authoring_draft','qbank_get_check_in_calendar','qbank_get_daily_practice','qbank_get_generation_task','qbank_get_knowledge_stats','qbank_get_learning_trend','qbank_get_next_question','qbank_get_paper','qbank_get_question','qbank_get_question_history','qbank_get_stats','qbank_get_submissions','qbank_import_document','qbank_list','qbank_list_authoring_drafts','qbank_list_mistakes','qbank_list_papers','qbank_list_practices','qbank_list_questions','qbank_list_source_images','qbank_list_structure','qbank_reset_progress','qbank_review_authoring_draft','qbank_search_questions','qbank_start_timed_practice','qbank_submit_answer','qbank_toggle_bookmark','qbank_toggle_favorite','qbank_update_group','qbank_update_material','qbank_update_paper','qbank_update_question','render_generative_ui','resource_list','resource_read','resource_search','review_delete','review_get_due','review_plan_generate','review_resume','review_schedule','review_stats','review_submit','review_suspend','role_pack_get','role_pack_list','role_pack_validate','runtime_root_request','scholar_search','self_inspect','server_propose','server_remove','server_set_enabled','server_update','session_archive','session_batch_move','session_batch_ops','session_batch_tag','session_export','session_get','session_get_messages','session_import','session_list','session_move','session_rename','session_restore','session_search','session_stats','session_tag_add','session_tag_remove','settings_apply','settings_domains_list','settings_get','settings_set','skill_install','skill_remove','skill_scan','skill_set_enabled','skill_trust_request','skill_workshop_apply','skill_workshop_propose','study_evidence','study_publish','study_space_configure','study_space_get','study_space_mount','subagent_call','sync_run','sync_status','tag_list_all','task_audit_export','template_create','template_delete','template_fork','template_get','template_list','template_preview','template_set_default','template_update','template_validate','textbook_bookmarks','textbook_highlights','textbooks_add','todo_add','todo_get','todo_init','todo_update','tool_pack','translate_text','translation_result_read','translation_save','unified_search','user_todo_complete_item','user_todo_create_item','user_todo_create_list','user_todo_delete_item','user_todo_delete_list','user_todo_get_summary','user_todo_list_items','user_todo_list_lists','user_todo_list_trash','user_todo_reorder','user_todo_restore','user_todo_search','user_todo_update_item','user_todo_update_list','web_fetch','web_search','webpage_save','workbench_act','workbench_act_high','workbench_app_command','workbench_close_window','workbench_get_capabilities','workbench_list_windows','workbench_observe','workbench_open_app','workbench_query_state','workbench_undo','workbench_wait_for','workspace_artifact_write','workspace_change_revert','workspace_file_delete','workspace_file_edit','workspace_file_list','workspace_file_move','workspace_file_read','workspace_file_write','workspace_lsp_definition','workspace_lsp_document_symbols','workspace_lsp_hover','workspace_lsp_references','workspace_symbol_outline','workspace_text_search','xlsx_create','xlsx_edit_cells','xlsx_extract_tables','xlsx_get_metadata','xlsx_read_structured','xlsx_replace_text','xlsx_to_spec',
]);
export const CURRENT_BUILTIN_SKILL_IDS = new Set<string>([
  'academic-search','ask-user','attachment-tools','automation-tools','browser-tools','canvas-note','connector-tools','data-governance-tools','document-processing','docx-tools','dstu-tools','essay-grading','file-manager-tools','fsrs-settings-tools','generative-ui','goal-tools','image-generation','index-webpage-tools','insight-recall','knowledge-retrieval','learning-overview-tools','learning-resource','llm-usage-tools','media-tools','mindmap-tools','office-fidelity-tools','plugin-workshop-tools','pptx-tools','ptc-run','qbank-tools','review-planning','role-packs','root-request-tools','self-config-tools','self-service-tools','session-manager','settings-tools','subagent-worker','task-governance-tools','template-designer','textbook-pdf-tools','todo-tools','tool-pack','translation-tools','user-todo-tools','vfs-memory','web-fetch','workbench-tools','workspace-tools','xlsx-tools',
]);

function normalizeHistoricalToolName(toolName: string): string {
  return toolName
    .replace(/^builtin[-:]/, '')
    .replace(/^mcp_/, '')
    .replace(/^mcp\.tools\./, '');
}

function getReplayRuntimeSnapshots(
  message?: LoadSessionResponseType['messages'][number],
): ReplaySkillPayloadSnapshot[] {
  if (!message) return [];
  // #469：后端已把与 before 相同的 after 折叠掉（after 缺省 = 同 before），
  // 这里按现有字段收集即可，不再重复扫描同一份快照
  const snapshots = [
    message._meta?.skillRuntimeBefore,
    message._meta?.skillRuntimeAfter,
    ...(message.variants ?? []).flatMap((variant) => [
      variant.meta?.skillRuntimeBefore,
      variant.meta?.skillRuntimeAfter,
    ]),
  ];
  return snapshots.filter((snapshot): snapshot is ReplaySkillPayloadSnapshot => !!snapshot);
}

interface LegacyToolEvidence {
  hasExternalSource: boolean;
  hasTrustedLocalSchema: boolean;
  hasBuiltinSkillEvidence: boolean;
}

/**
 * 每条消息只把回放快照扫一遍，建「归一化工具名 → 来源证据」索引（#469）。
 * 旧实现对每个 mcp_ 块都遍历全部快照的 schema 与技能工具数组，
 * 复杂度 O(块数 × 快照数 × schema 数)，200+ 工具块的会话加载明显卡顿。
 */
const legacyToolEvidenceCache = new WeakMap<object, Map<string, LegacyToolEvidence>>();

function getLegacyToolEvidence(
  message: LoadSessionResponseType['messages'][number] | undefined,
  shortName: string,
): LegacyToolEvidence | undefined {
  if (!message) return undefined;
  let index = legacyToolEvidenceCache.get(message);
  if (!index) {
    index = new Map();
    const evidenceFor = (name: string): LegacyToolEvidence => {
      let entry = index!.get(name);
      if (!entry) {
        entry = { hasExternalSource: false, hasTrustedLocalSchema: false, hasBuiltinSkillEvidence: false };
        index!.set(name, entry);
      }
      return entry;
    };
    for (const snapshot of getReplayRuntimeSnapshots(message)) {
      for (const schema of snapshot.mcpToolSchemas ?? []) {
        const entry = evidenceFor(normalizeHistoricalToolName(schema.name));
        if (schema.serverId !== undefined) entry.hasExternalSource = true;
        else entry.hasTrustedLocalSchema = true;
      }
      for (const [skillId, tools] of Object.entries(snapshot.skillEmbeddedTools ?? {})) {
        if (!CURRENT_BUILTIN_SKILL_IDS.has(skillId)) continue;
        for (const tool of tools) {
          evidenceFor(normalizeHistoricalToolName(tool.name)).hasBuiltinSkillEvidence = true;
        }
      }
    }
    legacyToolEvidenceCache.set(message, index);
  }
  return index.get(shortName);
}

/**
 * Very old sessions persisted trusted local tools with the generic `mcp_`
 * prefix. Remap only when replay metadata proves that the tool came from a
 * local schema/built-in skill, and fail closed if any matching external schema
 * carries a serverId. A matching name by itself is deliberately insufficient.
 */
function remapLegacyBuiltinToolName(
  toolName: string | undefined,
  message?: LoadSessionResponseType['messages'][number],
): string | undefined {
  if (!toolName?.startsWith('mcp_')) return toolName;

  const shortName = normalizeHistoricalToolName(toolName);
  if (!CURRENT_BUILTIN_TOOL_NAMES.has(shortName)) return toolName;

  const evidence = getLegacyToolEvidence(message, shortName);
  if (!evidence || evidence.hasExternalSource) return toolName;

  return evidence.hasTrustedLocalSchema || evidence.hasBuiltinSkillEvidence
    ? `builtin-${shortName}`
    : toolName;
}

/**
 * 后端块 → 前端 Block（restoreFromBackend / prependHistoryFromBackend 共用）
 *
 * ACR R2-05：旧库可能把 workbench_* 存成 mcp_tool；恢复时按 toolName remap 为
 * workbench_ops。DB 不存 toolCallId；桥侧 runId 现为 block.id，故 workbench 块用
 * id 回填 toolCallId，便于与 presence/账本候选对齐（账本本身不跨重启）。
 */
function convertBackendBlock(
  blk: LoadSessionResponseType['blocks'][number],
  message?: LoadSessionResponseType['messages'][number],
): Block {
  const toolName = remapLegacyBuiltinToolName(blk.toolName, message);
  const type = remapWorkbenchBlockType(blk.type, toolName) as BlockType;
  const isWorkbench = type === 'workbench_ops' || isWorkbenchToolName(toolName);
  if (isWorkbench) markWorkbenchBlockRestored(blk.id);
  return {
    id: blk.id,
    messageId: blk.messageId,
    type,
    status: blk.status as BlockStatus,
    content: blk.content,
    toolName,
    toolInput: blk.toolInput as Record<string, unknown> | undefined,
    toolOutput: blk.toolOutput,
    citations: blk.citations,
    error: blk.error,
    startedAt: blk.startedAt,
    endedAt: blk.endedAt,
    // 🔧 P3修复：恢复 firstChunkAt 用于排序（保持思维链交替顺序）
    firstChunkAt: blk.firstChunkAt,
    ...(typeof blk.aborted === 'boolean' ? { aborted: blk.aborted } : {}),
    ...(isWorkbench ? { toolCallId: blk.id } : {}),
  };
}

function hasSubsequentNonEmptyContent(
  block: Block,
  msg: Message | undefined,
  blocksMap: ReadonlyMap<string, Block>,
): boolean {
  if (!msg) return false;
  const variantBlockIds = msg.variants?.find((variant) => variant.blockIds.includes(block.id))?.blockIds;
  const orderedIds = variantBlockIds ?? msg.blockIds ?? [];
  const idx = orderedIds.indexOf(block.id);
  if (idx < 0) return false;
  for (let i = idx + 1; i < orderedIds.length; i += 1) {
    const candidate = blocksMap.get(orderedIds[i]);
    if (
      candidate?.type === 'content' &&
      typeof candidate.content === 'string' &&
      candidate.content.trim().length > 0
    ) {
      return true;
    }
  }
  return false;
}

function getLatestSentUserMessageText(
  messageOrder: readonly string[],
  messageMap: ReadonlyMap<string, Message>,
  blocksMap: ReadonlyMap<string, Block>,
): string | null {
  for (let i = messageOrder.length - 1; i >= 0; i -= 1) {
    const message = messageMap.get(messageOrder[i]);
    if (message?.role !== 'user') continue;
    const text = (message.blockIds ?? [])
      .map((blockId) => blocksMap.get(blockId))
      .filter((block): block is Block => block?.type === 'content' && typeof block.content === 'string')
      .map((block) => block.content!)
      .join('\n')
      .trim();
    return text || null;
  }
  return null;
}

function isParallelReply(message: Message): boolean {
  const variants = message.variants;
  return !!variants && variants.length > 1 && !variants.every(v => v.meta?.versioned);
}

/** A remote partial block is awaiting a new snapshot. Don't leave it in the
 * local running set swept up when an unrelated stream finishes. */
function restoredParallelBlock(block: Block, message?: Message): Block | undefined {
  if (!message || !isParallelReply(message) || block.error
    || (block.status !== 'running' && block.status !== 'pending')) return;
  if (message.variants?.some(v => isUnfinishedVariant(v) && v.blockIds.includes(block.id))) {
    return block.status === 'running' ? { ...block, status: 'pending' } : block;
  }
}

function settleStaleRestoredBlock(
  block: Block,
  now: number,
  msg?: Message,
  blocksMap?: ReadonlyMap<string, Block>,
): Block {
  if (!block.isPreparing && block.status !== 'running' && block.status !== 'pending') {
    return block;
  }
  const unresolved = restoredParallelBlock(block, msg);
  if (unresolved) return unresolved;
  const settledEndedAt = block.endedAt ?? block.startedAt ?? now;
  if (block.isPreparing) {
    return {
      ...block,
      isPreparing: false,
      status: 'error',
      error: block.error || 'Stream ended before tool execution',
      endedAt: settledEndedAt,
    };
  }
  const stoppedByUser = msg?._meta?.stoppedByUser === true;
  const hasLaterContent = blocksMap ? hasSubsequentNonEmptyContent(block, msg, blocksMap) : false;
  if (block.type === 'thinking' || block.type === 'content') {
    if (block.error) {
      return {
        ...block,
        status: 'error',
        aborted: block.aborted,
        endedAt: settledEndedAt,
      };
    }
    const isCompletedFinalContent =
      block.type === 'content' &&
      !stoppedByUser &&
      Boolean(msg?._meta?.usage) &&
      typeof block.content === 'string' &&
      block.content.trim().length > 0;
    return {
      ...block,
      status: 'success',
      aborted: stoppedByUser || (!hasLaterContent && !isCompletedFinalContent),
      endedAt: settledEndedAt,
    };
  }
  const hasCompletedToolResult =
    !block.error &&
    (block.toolOutput !== undefined ||
      (Array.isArray(block.citations) && block.citations.length > 0) ||
      hasLaterContent);
  if (hasCompletedToolResult) {
    return {
      ...block,
      status: 'success',
      endedAt: settledEndedAt,
    };
  }
  return {
    ...block,
    status: 'error',
    error: block.error || 'Stream interrupted',
    endedAt: settledEndedAt,
  };
}

function collectStoppedCandidateBlockIds(msg: Message): string[][] {
  if (!msg.variants || msg.variants.length === 0) {
    return msg.blockIds.length > 0 ? [msg.blockIds] : [];
  }
  const cancelledVariants = msg.variants.filter((v) => v.status === 'cancelled');
  if (cancelledVariants.length > 0) {
    return cancelledVariants.map((v) => v.blockIds);
  }
  const active = msg.variants.find((v) => v.id === msg.activeVariantId) ?? (msg.variants.length === 1 ? msg.variants[0] : undefined);
  return active ? [active.blockIds] : [];
}

function applyStoppedBlockFlagsToMaps(
  messageMap: Map<string, Message>,
  blocksMap: Map<string, Block>,
  skipMessageId?: string | null,
): boolean {
  let changed = false;
  for (const [msgId, msg] of messageMap) {
    if (msgId === skipMessageId) continue;
    if (msg.role !== 'assistant' || msg._meta?.stoppedByUser !== true) continue;
    const candidateLists = collectStoppedCandidateBlockIds(msg);
    for (const ids of candidateLists) {
      let lastContentId: string | null = null;
      for (let i = ids.length - 1; i >= 0; i--) {
        const blk = blocksMap.get(ids[i]!);
        if (blk?.type === 'content') {
          lastContentId = blk.id;
          break;
        }
      }
      for (const id of ids) {
        const blk = blocksMap.get(id);
        if (!blk) continue;
        if (blk.type === 'content' && id === lastContentId && blk.aborted !== true) {
          blocksMap.set(id, { ...blk, aborted: true });
          changed = true;
          continue;
        }
        if (blk.type === 'thinking' && blk.aborted !== true) {
          const hasLaterContent = hasSubsequentNonEmptyContent(blk, msg, blocksMap);
          if (!hasLaterContent || !blk.endedAt || blk.status !== 'success') {
            blocksMap.set(id, { ...blk, aborted: true });
            changed = true;
          }
        }
      }
    }
  }
  return changed;
}

/** 后端消息 → 前端 Message（restoreFromBackend / prependHistoryFromBackend 共用） */
function convertBackendMessage(msg: LoadSessionResponseType['messages'][number], blocks: ReadonlyMap<string, Block>): Message {
  const owned = (id: string) => blocks.get(id)?.messageId === msg.id;
  return {
    id: msg.id,
    role: msg.role,
    blockIds: msg.blockIds.filter(owned),
    timestamp: msg.timestamp,
    persistentStableId: msg.persistentStableId,
    // 🔧 P0 分支模型补齐：后端已返回 parentId/supersedes，此前恢复时被丢弃，
    // 导致分支血缘在刷新/切换会话后不可见。前端只读透传。
    parentId: msg.parentId,
    supersedes: msg.supersedes,
    attachments: msg.attachments,
    // 🔧 修复：后端 serde(rename = "_meta") 序列化，字段名是 _meta
    // 🆕 统一用户消息处理：确保 contextSnapshot 被正确恢复
    _meta: msg._meta
      ? {
          modelId: msg._meta.modelId,
          // 🔒 审计修复: 添加 modelDisplayName 恢复（原代码遗漏此字段，
          // 导致恢复后消息显示模型 ID 而非用户友好名称）
          modelDisplayName: msg._meta.modelDisplayName,
          chatParams: msg._meta.chatParams,
          usage: msg._meta.usage,
          contextSnapshot: msg._meta.contextSnapshot,
          skillSnapshotBefore: msg._meta.skillSnapshotBefore,
          skillSnapshotAfter: msg._meta.skillSnapshotAfter,
          skillRuntimeBefore: msg._meta.skillRuntimeBefore,
          skillRuntimeAfter: msg._meta.skillRuntimeAfter,
          replaySource: msg._meta.replaySource,
          ...(msg._meta.terminalError !== undefined ? { terminalError: msg._meta.terminalError } : {}),
          ...(msg._meta.stoppedByUser !== undefined ? { stoppedByUser: msg._meta.stoppedByUser } : {}),
        }
      : undefined,
    // 🔧 变体字段恢复
    activeVariantId: msg.activeVariantId,
    variants: msg.variants?.map(variant => ({ ...variant, blockIds: variant.blockIds.filter(owned) })),
    sharedContext: restoreSharedContext(msg, blocks),
  };
}

/** Use the same conversion as session restore for a single missed terminal
 * reply, without restoring the composer, settings, or the rest of history. */
export function restoreArchivedReply(
  row: LoadSessionResponseType['messages'][number],
  rows: LoadSessionResponseType['blocks'],
) {
  const blocks = new Map<string, Block>();
  for (const block of rows) {
    if (block.messageId === row.id) blocks.set(block.id, convertBackendBlock(block, row));
  }
  const message = convertBackendMessage(row, blocks);
  applyStoppedBlockFlagsToMaps(new Map([[message.id, message]]), blocks);
  return { message, blocks };
}

/**
 * Insert backend-only IDs around IDs that already exist in the live order.
 * Live-only IDs retain their relative order. With no shared anchor, backend
 * IDs are treated as the persisted prefix and live IDs as newer additions.
 */
function mergeAnchoredReferenceOrder(
  currentOrder: readonly string[],
  backendOrder: readonly string[],
): string[] {
  const dedupedCurrent = Array.from(new Set(currentOrder));
  const currentPosition = new Map(dedupedCurrent.map((id, index) => [id, index]));
  const seenBackend = new Set<string>();
  const responseOrder = backendOrder.filter((id) => {
    if (seenBackend.has(id)) return false;
    seenBackend.add(id);
    return true;
  });
  const missingIds = responseOrder.filter((id) => !currentPosition.has(id));
  if (missingIds.length === 0) return dedupedCurrent;

  const hasSharedAnchor = responseOrder.some((id) => currentPosition.has(id));
  if (!hasSharedAnchor) {
    return [...missingIds, ...dedupedCurrent];
  }

  const nextAnchorPositions: Array<number | undefined> = new Array(responseOrder.length);
  let nextAnchor: number | undefined;
  for (let index = responseOrder.length - 1; index >= 0; index--) {
    nextAnchorPositions[index] = nextAnchor;
    const position = currentPosition.get(responseOrder[index]);
    if (position !== undefined) nextAnchor = position;
  }

  const previousAnchorPositions: Array<number | undefined> = new Array(responseOrder.length);
  let previousAnchor: number | undefined;
  for (let index = 0; index < responseOrder.length; index++) {
    previousAnchorPositions[index] = previousAnchor;
    const position = currentPosition.get(responseOrder[index]);
    if (position !== undefined) previousAnchor = position;
  }

  const buckets = new Map<number, string[]>();
  for (let index = 0; index < responseOrder.length; index++) {
    const id = responseOrder[index];
    if (currentPosition.has(id)) continue;
    const gap = nextAnchorPositions[index]
      ?? (previousAnchorPositions[index] !== undefined
        ? previousAnchorPositions[index]! + 1
        : 0);
    const bucket = buckets.get(gap);
    if (bucket) bucket.push(id);
    else buckets.set(gap, [id]);
  }

  const merged: string[] = [];
  for (let gap = 0; gap <= dedupedCurrent.length; gap++) {
    const bucket = buckets.get(gap);
    if (bucket) merged.push(...bucket);
    if (gap < dedupedCurrent.length) merged.push(dedupedCurrent[gap]);
  }
  return merged;
}

function hasSameIdOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

export function mergeExistingMessageReferences(
  currentMessage: Message,
  backendMessage: LoadSessionResponseType['messages'][number],
  blocks: ReadonlyMap<string, Block>,
): Message {
  const owned = (id: string) => blocks.get(id)?.messageId === currentMessage.id;
  const backendBlockIds = backendMessage.blockIds.filter(owned);
  const blockIds = mergeAnchoredReferenceOrder(currentMessage.blockIds, backendBlockIds);

  const currentVariants = currentMessage.variants ?? [];
  const backendVariants = backendMessage.variants ?? [];
  if (backendVariants.length === 0) {
    return hasSameIdOrder(blockIds, currentMessage.blockIds)
      ? currentMessage
      : { ...currentMessage, blockIds };
  }

  const currentVariantById = new Map(currentVariants.map((variant) => [variant.id, variant]));
  const mergedVariantById = new Map(currentVariantById);
  for (const backendVariant of backendVariants) {
    const currentVariant = currentVariantById.get(backendVariant.id);
    const filteredBackendBlockIds = backendVariant.blockIds.filter(owned);
    if (currentVariant) {
      mergedVariantById.set(backendVariant.id, {
        ...backendVariant,
        ...currentVariant,
        ...(backendVariant.meta || currentVariant.meta
          ? { meta: { ...backendVariant.meta, ...currentVariant.meta } }
          : {}),
        blockIds: mergeAnchoredReferenceOrder(currentVariant.blockIds, filteredBackendBlockIds),
      });
    } else {
      mergedVariantById.set(backendVariant.id, {
        ...backendVariant,
        blockIds: filteredBackendBlockIds,
      });
    }
  }

  const variantOrder = mergeAnchoredReferenceOrder(
    currentVariants.map((variant) => variant.id),
    backendVariants.map((variant) => variant.id),
  );
  const variants = variantOrder
    .map((id) => mergedVariantById.get(id))
    .filter((variant): variant is NonNullable<(typeof currentVariants)[number]> => !!variant);
  const activeVariantId = currentMessage.activeVariantId ?? backendMessage.activeVariantId;

  const variantsUnchanged =
    variants.length === currentVariants.length
    && variants.every((variant, index) => {
      const currentVariant = currentVariants[index];
      return currentVariant === variant
        || (
          currentVariant.id === variant.id
          && hasSameIdOrder(currentVariant.blockIds, variant.blockIds)
          && currentVariant.status === variant.status
          && currentVariant.error === variant.error
          && Boolean(currentVariant.meta?.versioned) === Boolean(variant.meta?.versioned)
        );
    });

  if (
    hasSameIdOrder(blockIds, currentMessage.blockIds)
    && variantsUnchanged
    && activeVariantId === currentMessage.activeVariantId
  ) {
    return currentMessage;
  }

  return {
    ...currentMessage,
    blockIds,
    variants,
    ...(activeVariantId !== undefined ? { activeVariantId } : {}),
  };
}

function shouldRestoreMissingMessage(
  message: LoadSessionResponseType['messages'][number],
  baseline?: SessionRestoreBaseline,
  beforeLoadedWindow = false,
): boolean {
  if (!baseline) return true;
  if (baseline.messageIds.has(message.id)) return false;
  const oldest = baseline.oldestMessageTimestamp;
  return oldest === undefined || message.timestamp < oldest
    || (beforeLoadedWindow && message.timestamp === oldest);
}

function hasIdentitySetChanged(
  currentIds: Iterable<string>,
  baselineIds: ReadonlySet<string>,
): boolean {
  const currentSet = currentIds instanceof Set ? currentIds : new Set(currentIds);
  if (currentSet.size !== baselineIds.size) return true;
  for (const id of currentSet) {
    if (!baselineIds.has(id)) return true;
  }
  return false;
}

function filterSkillInstructionRefsWhenStructuredStateExists(
  refs: import('../../context/types').ContextRef[],
  state?: LoadSessionResponseType['state'],
): import('../../context/types').ContextRef[] {
  if (!state?.skillStateJson) {
    return refs;
  }
  return refs.filter((ref) => ref.typeId !== SKILL_INSTRUCTION_TYPE_ID);
}

function getRestoredActiveSkillIds(state?: LoadSessionResponseType['state']): string[] {
  const parsedSkillState = parsePersistedSkillState(state?.skillStateJson);
  const fromStructured = normalizeStringArray(parsedSkillState?.manualPinnedSkillIds);
  if (fromStructured.length > 0) {
    return fromStructured;
  }

  if (!state?.activeSkillIdsJson) {
    return [];
  }

  try {
    return normalizeStringArray(JSON.parse(state.activeSkillIdsJson));
  } catch (error) {
    console.warn('[ChatStore] Failed to parse activeSkillIdsJson, falling back to empty:', error);
    return [];
  }
}

function getRestoredLoadedSkillIds(state?: LoadSessionResponseType['state']): string[] {
  const parsedSkillState = parsePersistedSkillState(state?.skillStateJson);
  const fromStructured = [
    ...normalizeStringArray(parsedSkillState?.agenticSessionSkillIds),
    ...normalizeStringArray(parsedSkillState?.modeRequiredBundleIds),
  ];

  if (fromStructured.length > 0) {
    return Array.from(new Set(fromStructured));
  }

  if (!state?.loadedSkillIdsJson) {
    return [];
  }

  try {
    return normalizeStringArray(JSON.parse(state.loadedSkillIdsJson));
  } catch (error) {
    console.warn('[ChatStore] Failed to parse loadedSkillIdsJson, falling back to empty:', error);
    return [];
  }
}

/**
 * Merge missing backend messages without assuming they all predate the current
 * window. Backend neighbours provide stable anchors; timestamps place messages
 * among local-only entries inside those bounds.
 */
export function mergeHistoryMessageOrder(
  currentOrder: string[],
  currentMessages: ReadonlyMap<string, Message>,
  backendMessages: LoadSessionResponseType['messages'],
  earlierBoundary?: number,
): string[] {
  const messageById = new Map<string, Pick<Message, 'timestamp'>>();
  for (const [id, message] of currentMessages) {
    messageById.set(id, message);
  }
  for (const message of backendMessages) {
    messageById.set(message.id, message);
  }

  const seenResponseIds = new Set<string>();
  const responseOrder = backendMessages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => a.message.timestamp - b.message.timestamp || a.index - b.index)
    .map(({ message }) => message.id)
    .filter((id) => {
      if (seenResponseIds.has(id)) return false;
      seenResponseIds.add(id);
      return true;
    });
  const currentPosition = new Map(currentOrder.map((id, index) => [id, index]));

  // Precompute response neighbours that already exist in the live order. This
  // makes anchor lookup O(1) for every missing message.
  const previousAnchorPositions: Array<number | undefined> = new Array(responseOrder.length);
  const nextAnchorPositions: Array<number | undefined> = new Array(responseOrder.length);
  let anchorPosition: number | undefined;
  for (let index = 0; index < responseOrder.length; index++) {
    previousAnchorPositions[index] = anchorPosition;
    const currentIndex = currentPosition.get(responseOrder[index]);
    if (currentIndex !== undefined) anchorPosition = currentIndex;
  }
  anchorPosition = undefined;
  for (let index = responseOrder.length - 1; index >= 0; index--) {
    nextAnchorPositions[index] = anchorPosition;
    const currentIndex = currentPosition.get(responseOrder[index]);
    if (currentIndex !== undefined) anchorPosition = currentIndex;
  }

  let currentOrderIsChronological = true;
  let previousTimestamp = Number.NEGATIVE_INFINITY;
  for (const messageId of currentOrder) {
    const timestamp = messageById.get(messageId)?.timestamp;
    if (timestamp === undefined) continue;
    if (timestamp < previousTimestamp) {
      currentOrderIsChronological = false;
      break;
    }
    previousTimestamp = timestamp;
  }

  const gapBuckets = new Map<number, string[]>();
  for (let responseIndex = 0; responseIndex < responseOrder.length; responseIndex++) {
    const messageId = responseOrder[responseIndex];
    if (currentPosition.has(messageId)) continue;

    const previousAnchor = previousAnchorPositions[responseIndex];
    const nextAnchor = nextAnchorPositions[responseIndex];
    let lowerBound = previousAnchor !== undefined ? previousAnchor + 1 : 0;
    let upperBound = nextAnchor ?? currentOrder.length;
    if (upperBound < lowerBound) {
      lowerBound = 0;
      upperBound = currentOrder.length;
    }

    let gap: number;
    if (currentOrderIsChronological) {
      const timestamp = messageById.get(messageId)?.timestamp ?? Number.POSITIVE_INFINITY;
      let low = lowerBound;
      let high = upperBound;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const candidateTimestamp =
          messageById.get(currentOrder[middle])?.timestamp ?? Number.POSITIVE_INFINITY;
        // A preceding page can end in the same millisecond the current page starts.
        // Its rows precede the tail even if their IDs would sort after it.
        if (candidateTimestamp < timestamp || (candidateTimestamp === timestamp && timestamp !== earlierBoundary)) {
          low = middle + 1;
        } else {
          high = middle;
        }
      }
      gap = low;
    } else {
      // Corrupt/legacy timestamp order: preserve the live order and use the
      // nearest backend neighbour as the deterministic insertion anchor.
      gap = nextAnchor ?? (previousAnchor !== undefined ? previousAnchor + 1 : currentOrder.length);
    }

    const bucket = gapBuckets.get(gap);
    if (bucket) bucket.push(messageId);
    else gapBuckets.set(gap, [messageId]);
  }

  if (gapBuckets.size === 0) return currentOrder;

  const merged: string[] = [];
  for (let gap = 0; gap <= currentOrder.length; gap++) {
    const bucket = gapBuckets.get(gap);
    if (bucket) merged.push(...bucket);
    if (gap < currentOrder.length) merged.push(currentOrder[gap]);
  }
  return merged;
}

export function createRestoreActions(
  set: SetState,
  getState: GetState,
) {
  // 🔧 P1 修复（2026-07-08 审阅 20 P1-3）：恢复代际计数器（每 store 实例一份闭包）。
  // restoreFromBackend 的异步恢复链跨多次网络级 await，期间用户可能编辑上下文引用
  // 或再次触发 loadSession；每次 set 前用代际 + sessionId 双重校验丢弃过期写回。
  let restoreGeneration = 0;

  return {
        /**
         * 尾部分块加载第二阶段：把全量响应中的缺失历史合并到正确位置。
         * 只补 messageMap/messageOrder/blocks，不触碰运行时状态。
         */
        prependHistoryFromBackend: (
          response: LoadSessionResponseType,
          baseline?: SessionRestoreBaseline,
        ): void => {
          const current = getState();
          // 会话已切换或数据未就绪时丢弃（补齐请求可能晚于切换返回）
          if (current.sessionId !== response.session.id || !current.isDataLoaded) {
            return;
          }

          // SQLite uses rowid to order equal timestamps. The page request ends
          // at the window start. A full fallback contains the tail as an anchor.
          const firstLoaded = baseline
            ? response.messages.findIndex((msg) => baseline.messageIds.has(msg.id))
            : -1;
          const prefixLength = firstLoaded >= 0
            ? firstLoaded
            : response.totalMessageCount === undefined ? 0 : response.messages.length;
          const missingMessages = response.messages.filter((msg, index) =>
            !current.messageMap.has(msg.id) && shouldRestoreMissingMessage(msg, baseline, index < prefixLength),
          );
          const retainedMessageIds = new Set(current.messageMap.keys());
          for (const message of missingMessages) retainedMessageIds.add(message.id);

          // Blocks belonging to a message that was deleted while the request
          // was in flight are excluded with that message. A block that existed
          // at request start but is now gone is also treated as an intentional
          // live deletion and is not resurrected.
          let blocksChanged = false;
          const messageMap = new Map(current.messageMap);
          const blocksMap = new Map(current.blocks);
          const backendMessageById = new Map(
            response.messages.map((message) => [message.id, message]),
          );
          for (const blk of response.blocks) {
            if (blocksMap.has(blk.id)) continue;
            if (!retainedMessageIds.has(blk.messageId)) continue;
            if (baseline?.blockIds.has(blk.id)) continue;
            blocksMap.set(blk.id, convertBackendBlock(blk, backendMessageById.get(blk.messageId)));
            blocksChanged = true;
          }

          let messagesChanged = false;
          for (const msg of response.messages) {
            const currentMessage = messageMap.get(msg.id);
            if (!currentMessage) {
              if (!retainedMessageIds.has(msg.id)) continue;
              messageMap.set(msg.id, convertBackendMessage(msg, blocksMap));
              messagesChanged = true;
              continue;
            }

            const mergedMessage = mergeExistingMessageReferences(
              currentMessage,
              msg,
              blocksMap,
            );
            if (mergedMessage !== currentMessage) {
              messageMap.set(msg.id, mergedMessage);
              messagesChanged = true;
            }
          }

          for (const blk of response.blocks) {
            if (current.blocks.has(blk.id) || blk.messageId === current.currentStreamingMessageId) continue;
            const block = blocksMap.get(blk.id);
            if (!block) continue;
            const unresolved = restoredParallelBlock(block, messageMap.get(blk.messageId));
            if (unresolved) blocksMap.set(blk.id, unresolved);
          }
          const retainedBackendMessages = response.messages.filter((msg) => retainedMessageIds.has(msg.id));
          const messageOrder = mergeHistoryMessageOrder(
            current.messageOrder,
            messageMap,
            retainedBackendMessages,
            baseline?.oldestMessageTimestamp,
          );
          const orderChanged = !hasSameIdOrder(messageOrder, current.messageOrder);
          // 分页状态重算：页响应带回总数时按合并后的已加载数更新；
          // 抵达最早一页时置 exhausted（仅分页发生后才可能为 true）。
          // totalMessageCount 为 undefined 表示该响应已是全量
          // （见 LoadSessionResponseType 注释）→ 直接视为无更早历史。
          const paginationUpdate = (() => {
            const total = response.totalMessageCount;
            const hasMore = typeof total === 'number'
              ? total > messageOrder.length
              : false;
            return {
              hasMoreHistory: hasMore,
              ...(hasMore ? {} : { earlierHistoryExhausted: true }),
            };
          })();
          if (applyStoppedBlockFlagsToMaps(messageMap, blocksMap, current.currentStreamingMessageId)) {
            blocksChanged = true;
          }
          if (
            !messagesChanged
            && !blocksChanged
            && !orderChanged
          ) {
            // 内容无变化（页内消息均已存在）也要同步分页标志——
            // 例如并发补页去重后正好抵达最早一页
            set(paginationUpdate);
            return;
          }

          set({
            messageMap,
            messageOrder,
            blocks: blocksMap,
            ...paginationUpdate,
          });

          console.log(
            '[ChatStore] Merged history from backend:',
            response.session.id,
            `+${missingMessages.length} messages`
          );
        },
        restoreFromBackend: (
          response: LoadSessionResponseType,
          baseline?: SessionRestoreBaseline,
        ): void => {
          const { session, messages, blocks, state } = response;
          const t0 = performance.now();

          // 🔧 P1: 递增恢复代际；后续异步链的每次写回前校验代际与会话未变
          const thisRestoreGeneration = ++restoreGeneration;
          const isRestoreStale = (): boolean =>
            restoreGeneration !== thisRestoreGeneration || getState().sessionId !== session.id;

          // 1. 按 timestamp 排序消息（确保消息顺序正确）
          const tSortStart = performance.now();
          const sortedMessages = [...messages].sort(
            (a, b) => a.timestamp - b.timestamp
          );
          const tSortEnd = performance.now();
          sessionSwitchPerf.mark('set_data_start', {
            phase: 'sort_messages',
            ms: tSortEnd - tSortStart,
          });

          // 2. 转换块数据（先处理，后面可能需要添加从 sources 恢复的块）
          const tBlockMapStart = performance.now();
          const blocksMap = new Map<string, Block>();
          // Legacy snapshots may contain malformed message rows. Build the
          // message map first and only retain blocks whose parent message can
          // be restored; this isolates corruption to one message/block.
          const backendMessageById = new Map(messages.map((message) => [message.id, message]));
          let skippedBlockCount = 0;
          for (const blk of blocks) {
            try {
              // A dangling block cannot be rendered safely. Keep the rest of
              // the session usable when old databases contain such rows.
              if (!backendMessageById.has(blk.messageId)) {
                skippedBlockCount++;
                continue;
              }
              blocksMap.set(blk.id, convertBackendBlock(blk, backendMessageById.get(blk.messageId)));
            } catch (error) {
              skippedBlockCount++;
              console.warn('[ChatStore] Skipping incompatible block during restore:', blk.id, error);
            }
          }
          const tBlockMapEnd = performance.now();
          sessionSwitchPerf.mark('set_data_end', {
            phase: 'build_blocks_map',
            ms: tBlockMapEnd - tBlockMapStart,
            blockCount: blocksMap.size,
          });

          // 3. 转换消息数据
          const tMsgMapStart = performance.now();
          const messageMap = new Map<string, Message>();
          const messageOrder: string[] = [];

          let skippedMessageCount = 0;
          for (const msg of sortedMessages) {
            try {
              if (!msg || typeof msg.id !== 'string' || msg.id.length === 0) {
                skippedMessageCount++;
                continue;
              }
              messageMap.set(msg.id, convertBackendMessage(msg, blocksMap));
              messageOrder.push(msg.id);
            } catch (error) {
              skippedMessageCount++;
              console.warn('[ChatStore] Skipping incompatible message during restore:', msg?.id, error);
            }
          }
          if (skippedMessageCount > 0 || skippedBlockCount > 0) {
            console.warn('[ChatStore] Restore isolated corrupt records:', {
              skippedMessageCount,
              skippedBlockCount,
              sessionId: session.id,
            });
          }
          const tMsgMapEnd = performance.now();
          sessionSwitchPerf.mark('set_data_end', {
            phase: 'build_messages_map',
            ms: tMsgMapEnd - tMsgMapStart,
            messageCount: messageOrder.length,
          });

          // 4. 转换状态数据
          // P1 修复：使用字段级合并而非整体替换，防止后端返回的部分字段为 null 时丢失默认值
          const chatParams = {
            ...createDefaultChatParams(),
            ...(state?.chatParams ?? {}),
          };
          const features = new Map(Object.entries(state?.features ?? {}));
          // InputBar/Composer state is an external persistence boundary:
          // preserve valid v0.9.44 fields, fill missing current keys, and drop
          // retired or malformed values before render paths call string APIs.
          const { inputValue, panelStates } = normalizeRestoredComposerState(state);
          const modeState = state?.modeState ?? null;

          // 🆕 Prompt 7: 恢复待发送的上下文引用
          //
          // 🛡️ 鲁棒性改造：多级降级解析（标准 → 逐元素 → 字符串扫描），
          // 防止 JSON 异常导致引用丢失。解析细节已抽出为可单测的纯模块
          // pendingContextRefsParser；此处只保留技能引用迁移与用户通知。
          let pendingContextRefs: import('../../context/types').ContextRef[] = [];
          let parseResult: 'success' | 'partial' | 'failed' = 'success';

          if (state?.pendingContextRefsJson) {
            const parsed = parsePendingContextRefsJson(state.pendingContextRefsJson);
            parseResult = parsed.parseResult;
            const stats = parsed.stats;

            // ★ P0-03 补齐旧数据迁移：历史数据可能没有 isSticky 字段
            // - legacy skill_instruction 仅作历史兼容读取，不再作为运行时真相源
            pendingContextRefs = filterSkillInstructionRefsWhenStructuredStateExists(
              parsed.refs.map((ref) => {
                if (ref.typeId === SKILL_INSTRUCTION_TYPE_ID) {
                  return { ...ref, isSticky: true };
                }
                return ref;
              }),
              state,
            );

            // 📊 最终统计日志
            console.log('[ChatStore] Pending context refs parse summary:', {
              parseResult,
              stats,
              finalCount: pendingContextRefs.length,
            });

            // 🔔 用户通知（部分恢复或失败时）
            if (parseResult === 'partial') {
              // 延迟通知，避免阻塞初始化
              setTimeout(() => {
                const message = stats.parsedCount > 0
                  ? i18n.t('chatV2:chat.context_restored', { parsedCount: stats.parsedCount, failedCount: stats.failedCount })
                  : i18n.t('chatV2:chat.context_partially_corrupted');

                console.warn('[ChatStore] 🔔 User notification:', message);
                showGlobalNotification('warning', message);
              }, 1000);
            } else if (parseResult === 'failed') {
              setTimeout(() => {
                const message = i18n.t('chatV2:chat.context_corrupted');
                console.error('[ChatStore] 🔔 User notification:', message);
                showGlobalNotification('error', message);
              }, 1000);
            }
          }

          // 5. 设置状态（重置运行时状态）
          // 🚀 性能优化 V2：使用 queueMicrotask 延迟 Promise 回调
          //
          // 问题分析：set() 触发 React 在微任务中同步渲染，阻塞后续微任务 ~300ms
          //
          // 解决方案：
          // 1. 一次性 set() 所有状态（避免 UI 闪烁）
          // 2. 在 set() 前用 queueMicrotask 预先安排一个"让步"点
          //    让 loadSession Promise 可以更快 resolve

          // 🔧 安全解析 activeSkillIdsJson（统一为一次解析，防止 JSON 异常中断恢复）
          let restoredActiveSkillIds: string[] = getRestoredActiveSkillIds(state);
          let restoredSkillStateJson: string | null = state?.skillStateJson ?? null;
          // 🔧 新会话（无持久化 activeSkillIdsJson）优先保留内存里 activateSkill 已设置的技能，否则回退到默认技能
          // 避免 loadSession 竞态覆写 activateSkill 已设置的 activeSkillIds / skillStateJson
          if (restoredActiveSkillIds.length === 0 && !state?.activeSkillIdsJson && !state?.skillStateJson) {
            const currentInMemory = getState();
            if ((currentInMemory?.activeSkillIds?.length ?? 0) > 0 || currentInMemory?.skillStateJson) {
              restoredActiveSkillIds = [...(currentInMemory?.activeSkillIds ?? [])];
              restoredSkillStateJson = currentInMemory.skillStateJson ?? null;
            } else {
              restoredActiveSkillIds = skillDefaults.getAll();
            }
          }

          // 📊 细粒度打点：set 开始
          sessionSwitchPerf.mark('set_start', {
            messageCount: messageOrder.length,
            blockCount: blocksMap.size,
          });

          // Listener registration and initial load deliberately run in
          // parallel. If a stream (or an edit/delete) advanced the live Store
          // while the backend snapshot was in flight, merge the snapshot into
          // that live state instead of replacing it with idle/null and losing
          // already received chunks.
          const liveState = getState();
          const liveStateAdvanced = !!baseline && (
            liveState.currentStreamingMessageId !== null
            || (baseline.messageMap !== undefined && liveState.messageMap !== baseline.messageMap)
            || (baseline.blocks !== undefined && liveState.blocks !== baseline.blocks)
            || liveState.sessionStatus !== baseline.sessionStatus
            || liveState.currentStreamingMessageId !== baseline.currentStreamingMessageId
            || hasIdentitySetChanged(liveState.messageMap.keys(), baseline.messageIds)
            || hasIdentitySetChanged(liveState.blocks.keys(), baseline.blockIds)
          );
          const hasLiveActiveStream = liveStateAdvanced && liveState.sessionStatus !== 'idle';

          let finalMessageMap = messageMap;
          let finalMessageOrder = messageOrder;
          let finalBlocksMap = blocksMap;
          let finalSessionStatus: ChatStore['sessionStatus'] = 'idle';
          let finalCurrentStreamingMessageId: string | null = null;
          let finalActiveBlockIds = new Set<string>();
          let finalStreamingVariantIds = new Set<string>();

          if (liveStateAdvanced) {
            finalBlocksMap = new Map(liveState.blocks);
            const retainedMessageIds = new Set(liveState.messageMap.keys());
            for (const backendMessage of sortedMessages) {
              if (
                liveState.messageMap.has(backendMessage.id)
                || shouldRestoreMissingMessage(backendMessage, baseline)
              ) {
                retainedMessageIds.add(backendMessage.id);
              }
            }
            for (const backendBlock of blocks) {
              if (finalBlocksMap.has(backendBlock.id)) continue;
              if (!retainedMessageIds.has(backendBlock.messageId)) continue;
              if (baseline?.blockIds.has(backendBlock.id)) continue;
              finalBlocksMap.set(
                backendBlock.id,
                convertBackendBlock(
                  backendBlock,
                  backendMessageById.get(backendBlock.messageId),
                ),
              );
            }

            finalMessageMap = new Map(liveState.messageMap);
            for (const backendMessage of sortedMessages) {
              const existingMessage = finalMessageMap.get(backendMessage.id);
              if (existingMessage) {
                finalMessageMap.set(
                  backendMessage.id,
                  mergeExistingMessageReferences(
                    existingMessage,
                    backendMessage,
                    finalBlocksMap,
                  ),
                );
              } else if (retainedMessageIds.has(backendMessage.id)) {
                finalMessageMap.set(backendMessage.id, convertBackendMessage(backendMessage, finalBlocksMap));
              }
            }
            const retainedBackendMessages = sortedMessages.filter((message) => retainedMessageIds.has(message.id));
            finalMessageOrder = mergeHistoryMessageOrder(
              liveState.messageOrder,
              finalMessageMap,
              retainedBackendMessages,
            );
            if (hasLiveActiveStream) {
              finalSessionStatus = liveState.sessionStatus;
              finalCurrentStreamingMessageId = liveState.currentStreamingMessageId;
              finalActiveBlockIds = new Set(liveState.activeBlockIds);
              finalStreamingVariantIds = new Set(liveState.streamingVariantIds);
            }
          }

          if (!hasLiveActiveStream) {
            const settleNow = Date.now();
            for (const [blockId, block] of finalBlocksMap) {
              const ownerMessage = finalMessageMap.get(block.messageId);
              const settled = settleStaleRestoredBlock(block, settleNow, ownerMessage, finalBlocksMap);
              if (settled !== block) {
                finalBlocksMap.set(blockId, settled);
              }
            }
            for (const [msgId, msg] of finalMessageMap) {
              // The host reconciles interrupted local reservations on startup.
              // A parallel reservation still open here has no known outcome.
              if (!isParallelReply(msg) && msg.variants?.some(isUnfinishedVariant)) {
                finalMessageMap.set(msgId, {
                  ...msg,
                  variants: msg.variants.map((v) =>
                    v.status === 'streaming' || v.status === 'pending'
                      ? { ...v, status: 'cancelled' as const }
                      : v
                  ),
                });
              }
            }
          }
          applyStoppedBlockFlagsToMaps(
            finalMessageMap,
            finalBlocksMap,
            hasLiveActiveStream ? liveState.currentStreamingMessageId : null,
          );

          // 同会话在 loadSession 返回前用户已添加待发送附件（例如首轮打开即贴图）时保留，
          // 避免清空 attachments 导致上传完成回调判定附件已删除并丢弃图片 ContextRef。
          // 过滤掉 status === 'error' 的失败附件，防止重载后复活永久 "Failed" chip。
          const liveNonErrorAttachments = Array.isArray(liveState.attachments)
            ? liveState.attachments.filter((att) => att.status !== 'error'
              && !(att.status === 'pending' && att.id === `draft-${att.resourceId}`))
            : [];
          const preserveLiveAttachments =
            liveState.sessionId === session.id
            && liveNonErrorAttachments.length > 0;
          // 🔧 P1 内存泄漏修复：跨会话恢复置空 attachments 前先释放 blob: 预览 URL
          if (!preserveLiveAttachments) {
            revokeAttachmentBlobUrls(getState().attachments);
          }
          const shouldResetTransientRuntimes =
            session.id !== liveState.sessionId
            || (!liveStateAdvanced && !liveState.pendingBlockingInteraction);
          if (shouldResetTransientRuntimes) {
            resetTransientRuntimes(getState().setPendingApproval);
          }

          // liveState 已前进（例如发送后清空了输入框）、或加载完成前已有本地未落盘输入
          // （例如桌面模式下对话窗尚未打开时从作文批改「追问 AI」/ PDF 划词预填），
          // 均保留当前 composer，避免后端快照里的旧/空草稿把预填内容冲掉。
          const hasUnsavedLiveInput =
            liveState.sessionId === session.id
            // An explicit clear must also suppress older tab and in-memory drafts.
            && liveState.inputValueDirty === true;
          const latestSentUserText = getLatestSentUserMessageText(
            finalMessageOrder,
            finalMessageMap,
            finalBlocksMap,
          );
          const sanitizedBackendInputValue =
            inputValue.trim().length > 0
            && latestSentUserText !== null
            && inputValue.trim() === latestSentUserText
              ? ''
              : inputValue;
          const resolvedInputValue = liveStateAdvanced
            || hasUnsavedLiveInput
            || (baseline?.inputValue !== undefined && liveState.inputValue !== baseline.inputValue)
            ? liveState.inputValue
            : sanitizedBackendInputValue;

          // 加载完成前已加进内存、还没保存的引用（工作台里对话窗口未打开时从 PDF 划词「添加到聊天」：
          // 引用先进草稿 store，窗口随后打开才真正从后端恢复）——整体替换会把它们丢掉，
          // 提示「已引用到对话」却在输入框里找不到。与快照按 resourceId 合并，保持 dirty 让其落盘。
          const unsavedLiveRefs = liveState.sessionId === session.id && liveState.pendingContextRefsDirty
            ? liveState.pendingContextRefs.filter(
              (ref) => !pendingContextRefs.some((restored) => restored.resourceId === ref.resourceId),
            )
            : [];
          // A re-load racing a send or an explicit removal must not resurrect the old refs.
          const useLiveRefs = liveState.sessionId === session.id && (
            (liveState.isDataLoaded && liveState.pendingContextRefsDirty)
            || (baseline?.pendingContextRefs !== undefined
              && liveState.pendingContextRefs !== baseline.pendingContextRefs
              && (liveState.isDataLoaded || liveStateAdvanced))
          );
          const resolvedPendingContextRefs = useLiveRefs
            ? liveState.pendingContextRefs
            : [...pendingContextRefs, ...unsavedLiveRefs];
          const draftFiles = restoreDraftFiles(resolvedPendingContextRefs, preserveLiveAttachments ? liveNonErrorAttachments : []);

          set({
            sessionId: session.id,
            mode: session.mode,
            title: session.title ?? '',
            description: '', // 文档 28 改造：description 由后端事件更新，恢复时初始化为空
            groupId: session.groupId ?? null,
            sessionMetadata: session.metadata ?? null,
            // 问一问 / 想一想已从 UI 下线，恢复会话一律回到做一做。
            authorityMode: 'craft',
            permissionPreset: (() => {
              const meta = session.metadata as Record<string, unknown> | null | undefined;
              const raw = meta?.permissionPreset ?? meta?.permission_preset;
              return raw === 'cautious'
                || raw === 'relaxed'
                || raw === 'full_access'
                || raw === 'danger_full_access'
                ? raw
                : 'relaxed';
            })(),
            authorityAskBlockedHint: false,
            sessionStatus: finalSessionStatus,
            isDataLoaded: true,
            // 历史分页状态：尾部首屏后总数更大则还有更早历史可加载；
            // 切换会话时重置 loading/error/exhausted
            hasMoreHistory: typeof response.totalMessageCount === 'number'
              && response.totalMessageCount > finalMessageOrder.length,
            isLoadingEarlier: false,
            loadEarlierError: null,
            earlierHistoryExhausted: false,
            messageMap: finalMessageMap,
            messageOrder: finalMessageOrder,
            blocks: finalBlocksMap,
            currentStreamingMessageId: finalCurrentStreamingMessageId,
            activeBlockIds: finalActiveBlockIds,
            streamingVariantIds: finalStreamingVariantIds,
            chatParams,
            features,
            modeState,
            inputValue: resolvedInputValue,
            inputValueDirty: hasUnsavedLiveInput,
            attachments: draftFiles.attachments,
            panelStates,
            pendingContextRefs: resolvedPendingContextRefs,
            pendingContextRefsDirty: useLiveRefs ? liveState.pendingContextRefsDirty : unsavedLiveRefs.length > 0,
            // 从安全解析的结果恢复（支持多选）
            activeSkillIds: restoredActiveSkillIds,
            skillStateJson: restoredSkillStateJson,
            ...(shouldResetTransientRuntimes
              ? {
                  pendingBlockingInteraction: null,
                  pendingApprovalRequest: null,
                }
              : {}),
          });

          if (skippedBlockCount > 0) {
            showGlobalNotification('warning', i18n.t('chatV2:blocks.skippedIncompatible', {
              count: skippedBlockCount,
              defaultValue: `${skippedBlockCount} incompatible historical blocks were skipped`,
            }));
          }

          // 📊 细粒度打点：set 结束
          sessionSwitchPerf.mark('set_end');
          
          // 📊 细粒度打点：微任务检查点
          Promise.resolve().then(() => {
            sessionSwitchPerf.mark('microtask_check');
          });
          sessionSwitchPerf.mark('set_data_end', {
            phase: 'restore_total',
            ms: performance.now() - t0,
          });
          
          console.log('[ChatStore] Session restored from backend:', session.id, 'isDataLoaded: true');

          // goal 模式 P0：恢复完成后拉取会话目标（fire-and-forget，不阻塞恢复链；
          // fetchGoal 内部已捕获错误，旧后端无该命令时静默降级为无目标）
          const fetchGoal = getState().fetchGoal;
          if (typeof fetchGoal === 'function') void fetchGoal();

          // 🔧 统一的异步恢复路径：资源验证 + 技能 ContextRef 重建
          // 合并原有的三条竞态路径为单一 queueMicrotask
          queueMicrotask(async () => {
            try {
              // 🔧 P1: 恢复链入口守卫——会话已切换或新一轮 restore 已开始时整体放弃
              if (isRestoreStale()) {
                console.log('[ChatStore] Skip unified restore chain: session/generation changed');
                return;
              }

              // === Step 0: 注入分组关联来源（pinned resources） ===
              const currentGroupId = getState().groupId;
              if (currentGroupId) {
                try {
                  const { invoke } = await import('@tauri-apps/api/core');
                  const group = await invoke<{ pinnedResourceIds?: string[] } | null>('chat_v2_get_group', { groupId: currentGroupId });
                  const pinnedIds = group?.pinnedResourceIds ?? [];
                  if (pinnedIds.length > 0) {
                    const { getResourceRefsV2 } = await import('../../context/vfsRefApi');
                    const { resourceStoreApi } = await import('../../resources');
                    const refsResult = await getResourceRefsV2(pinnedIds);
                    if (refsResult.ok && refsResult.value.refs.length > 0) {
                      // 🔧 P1: 只收集"待新增"的 pinned refs，写回时基于最新 state 做增量合并，
                      // 避免逐个 await 期间用户新增的引用被快照整体覆盖丢弃
                      const pinnedRefsToAdd: import('../../context/types').ContextRef[] = [];
                      const seenResourceIds = new Set(
                        getState().pendingContextRefs.map((r) => r.resourceId)
                      );
                      for (const vfsRef of refsResult.value.refs) {
                        try {
                          const resourceResult = await resourceStoreApi.createOrReuse({
                            type: vfsRef.type as import('../../context/types').ResourceType,
                            data: JSON.stringify({ refs: [vfsRef], totalCount: 1, truncated: false }),
                            sourceId: vfsRef.sourceId,
                            metadata: { name: vfsRef.name, title: vfsRef.name },
                          });
                          // Skip if same resourceId already in refs (exact content match via hash)
                          if (seenResourceIds.has(resourceResult.resourceId)) continue;
                          seenResourceIds.add(resourceResult.resourceId);

                          pinnedRefsToAdd.push({
                            resourceId: resourceResult.resourceId,
                            hash: resourceResult.hash,
                            typeId: vfsRef.type,
                            isSticky: true,
                            displayName: vfsRef.name,
                          });
                        } catch (refErr) {
                          console.warn('[ChatStore] Failed to create pinned resource ref:', vfsRef.sourceId, refErr);
                        }
                      }
                      if (pinnedRefsToAdd.length > 0 && !isRestoreStale()) {
                        // 基于写回时刻的最新 refs 增量合并；不复位 pendingContextRefsDirty，
                        // 避免破坏 editAndResend 三态语义（用户在恢复窗口内的编辑保持 dirty）
                        const latestRefs = getState().pendingContextRefs;
                        const latestIds = new Set(latestRefs.map((r) => r.resourceId));
                        const mergedRefs = [
                          ...latestRefs,
                          ...pinnedRefsToAdd.filter((r) => !latestIds.has(r.resourceId)),
                        ];
                        if (mergedRefs.length > latestRefs.length) {
                          set({ pendingContextRefs: mergedRefs });
                          console.log('[ChatStore] Injected group pinned resources:', mergedRefs.length - latestRefs.length);
                        }
                      }
                    }
                  }
                } catch (groupErr) {
                  console.warn('[ChatStore] Failed to inject group pinned resources:', groupErr);
                }
              }

              // 🔧 P1: Step 0 可能耗时较长，进入后续步骤前再次校验
              if (isRestoreStale()) {
                console.log('[ChatStore] Abort unified restore chain after Step 0: session/generation changed');
                return;
              }

              // === Step 1: 兼容恢复 — 如果 activeSkillIdsJson 为空但存在 legacy skill refs，从 refs 推断 ===
              if (restoredActiveSkillIds.length === 0 && pendingContextRefs.length > 0 && !state?.skillStateJson) {
                const orphanSkillRefs = pendingContextRefs.filter(
                  (ref) => ref.typeId === SKILL_INSTRUCTION_TYPE_ID && ref.isSticky
                );
                if (orphanSkillRefs.length > 0) {
                  const { resourceStoreApi } = await import('../../resources');
                  const inferredIds: string[] = [];
                  for (const skillRef of orphanSkillRefs) {
                    // 优先使用 ref.skillId（如果存在）
                    if (skillRef.skillId) {
                      if (!inferredIds.includes(skillRef.skillId)) {
                        inferredIds.push(skillRef.skillId);
                      }
                      continue;
                    }
                    // 否则从资源元数据推断
                    try {
                      const resource = await resourceStoreApi.get(skillRef.resourceId);

                      const skillId = (resource?.metadata as any)?.skillId as string | undefined;
                      if (skillId && !inferredIds.includes(skillId)) {
                        inferredIds.push(skillId);
                      }
                    } catch (e) {
                      console.warn('[ChatStore] Failed to infer skill from ref:', e);
                    }
                  }
                  if (inferredIds.length > 0 && !isRestoreStale()) {
                    set({ activeSkillIds: inferredIds } as Partial<ChatStoreState>);
                    console.log('[ChatStore] Inferred activeSkillIds from orphan refs:', inferredIds);
                  }
                }
              }

              // === Step 3: 验证资源有效性 ===
              // 🔧 使用 getState() 获取最新的 refs（包含 Step 1 新增的 skill refs）
              const currentRefsForValidation = getState().pendingContextRefs;
              if (currentRefsForValidation.length > 0) {
                const { resourceStoreApi } = await import('../../resources');

                // ★ 性能：exists 校验原为逐个 await 的串行 IPC（N 个引用 = N 次
                // 往返排队）；改为 Promise.all 并行发出，总时延 ≈ 单次最慢往返。
                // 单个校验失败仍保留引用（宁可多保留，避免丢失用户数据）。
                const resolvedFiles = new Map<ChatStoreState['attachments'][number], ChatStoreState['attachments'][number]>();
                const validationResults = await Promise.all(
                  currentRefsForValidation.map(async (ref) => {
                    try {
                      const file = draftFiles.loading.get(ref);
                      if (file) {
                        // A single lookup supplies both existence and the real media processing source.
                        const resource = await resourceStoreApi.get(ref.resourceId);
                        if (!resource) return ref;
                        if (!isRestoreStale() && getState().attachments.includes(file)) {
                          resolvedFiles.set(file, await resolveDraftFile(file, resource));
                        }
                        return null;
                      }
                      if (ref.typeId === 'folder') {
                        // Restore the members captured at drop time, even if the directory has since changed.
                        const resource = await resourceStoreApi.get(ref.resourceId);
                        if (!resource) return ref;
                        const members: unknown = JSON.parse(resource.data)?.refs;
                        if (Array.isArray(members) && !isRestoreStale() && getState().pendingContextRefs.includes(ref)) {
                          rememberDroppedFolder(ref, members.flatMap(member =>
                            typeof member?.sourceId === 'string' ? [member.sourceId] : []));
                        }
                        return null;
                      }
                      const exists = await resourceStoreApi.exists(ref.resourceId);
                      return exists ? null : ref;
                    } catch {
                      // 验证失败时保留引用（宁可多保留，避免丢失用户数据）
                      return null;
                    }
                  }),
                );
                const invalidRefs = new Set(validationResults.filter((ref) => ref !== null));

                if ((invalidRefs.size || draftFiles.loading.size) && !isRestoreStale()) {
                  // Only replace the original placeholders. A removal or a replacement with the
                  // same resource ID while loading belongs to the user, not this restore.
                  const latest = getState();
                  const removed = latest.pendingContextRefs.filter((ref) => invalidRefs.has(ref));
                  const loading = new Set(draftFiles.loading.values());
                  const attachments = latest.attachments.flatMap((file) => {
                    if (!loading.has(file)) return [file];
                    const resolved = resolvedFiles.get(file);
                    // On lookup failure keep the ref as a removable chip, never a stuck upload.
                    return resolved ? [resolved] : [];
                  });
                  if (removed.length || attachments.some((file, i) => file !== latest.attachments[i])
                    || attachments.length !== latest.attachments.length) {
                    set({
                      attachments,
                      ...(removed.length && { pendingContextRefs: latest.pendingContextRefs.filter((ref) => !invalidRefs.has(ref)) }),
                    });
                  }
                  if (removed.length) {
                    showGlobalNotification('warning', i18n.t('chatV2:chat.context_invalid_removed', { count: removed.length }));
                  }
                }
              }

              // 🔧 修复：会话恢复完成后修复 skill 状态一致性
              // repairSkillState 从 hasActiveSkill getter 中提取，避免 getter 副作用
              if (!isRestoreStale()) {
                getState().repairSkillState();
              }
            } catch (e) {
              console.error('[ChatStore] Failed during unified session restore:', e);
            }
          });

          // 🔧 Canvas 笔记引用恢复：始终发射事件以确保会话切换时状态正确同步

          const canvasNoteId = (modeState as any)?.canvasNoteId as string | undefined;

          const canvasNoteHistory = (modeState as any)?.canvasNoteHistory as string[] | undefined;
          
          // 始终发射事件，即使没有 Canvas 状态（用于清理上一个会话的状态）
          console.log('[ChatStore] Syncing canvas note reference:', { canvasNoteId, canvasNoteHistory });
          setTimeout(() => {
            window.dispatchEvent(new CustomEvent('canvas:restore-note', { 
              detail: { 
                noteId: canvasNoteId || null,
                noteHistory: canvasNoteHistory || [],
              } 
            }));
          }, 0);

          // 🆕 渐进披露：恢复已加载的 Skills
          // 🔧 增加 registry 就绪等待，避免 skills 尚未加载完成导致 notFound
          const restoredLoadedSkillIds = getRestoredLoadedSkillIds(state);
          if (restoredLoadedSkillIds.length > 0) {
            queueMicrotask(async () => {
              try {
                // 🔧 P1: 会话/代际守卫（syncLoadedSkillsFromBackend 按 session.id 隔离，
                // 此守卫避免为已切走的会话做无谓的等待与重试订阅）
                if (isRestoreStale()) return;
                // 等待 skillRegistry 初始化完成（带超时保护）
                const { skillRegistry } = await import('../../skills/registry');
                if (!skillRegistry.isInitialized()) {
                  const ready = await skillRegistry.waitForInitialized(5000);
                  if (!ready) {
                    console.warn('[ChatStore] Skill registry not ready after 5s, restoring loaded skills anyway');
                  }
                }

                const { syncLoadedSkillsFromBackend } = await import('../../skills/progressiveDisclosure');
                const attemptRestoreLoadedSkills = () =>
                  syncLoadedSkillsFromBackend(session.id, restoredLoadedSkillIds, { replace: true });
                const loadResult = attemptRestoreLoadedSkills();
                console.log('[ChatStore] Restored loaded skills:', {
                  sessionId: session.id,
                  requestedSkills: restoredLoadedSkillIds,
                  loadedCount: loadResult.loaded.length,
                  notFoundCount: loadResult.notFound.length,
                });

                // 🔧 如果部分技能未找到，可能是 skills 仍在加载中：订阅 registry 更新并重试（有限次数）
                if (loadResult.notFound.length > 0) {
                  const { subscribeToSkillRegistry } = await import('../../skills/registry');
                  let retries = 0;
                  const maxRetries = 3;
                  const unsubscribe = subscribeToSkillRegistry(() => {
                    retries++;
                    const retryResult = attemptRestoreLoadedSkills();
                    console.log('[ChatStore] Retry restoring loaded skills:', {
                      sessionId: session.id,
                      retry: retries,
                      loadedCount: retryResult.loaded.length,
                      notFoundCount: retryResult.notFound.length,
                    });

                    if (retryResult.notFound.length === 0 || retries >= maxRetries) {
                      unsubscribe();
                    }
                  });

                  // 超时兜底：避免极端情况下不触发更新导致订阅常驻
                  setTimeout(() => {
                    try {
                      unsubscribe();
                    } catch {
                      // ignore
                    }
                  }, 5000);
                }
              } catch (e) {
                console.warn('[ChatStore] Failed to restore loaded skills:', e);
              }
            });
          }
        },

  };
}
