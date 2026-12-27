import { AppError, CommandError } from '../../../platform/errors/api.ts';
import type { ApiConfig, ModelAssignments } from '../api.ts';
import { resolveAlwaysThinkingFallback } from './reasoning_level_map.ts';
import { applyRuntimeReasoningOverrides } from './runtime_reasoning.ts';

export const AUXILIARY_MODEL_KEY = 'llm.auxiliary.v1';
export type AuxiliaryTask = 'title' | 'translation' | 'compaction';
export type AuxiliaryEffort = 'lowest' | 'inherit';
type Selection = { mode: 'primary' | 'auxiliary' } | { mode: 'explicit'; modelId: string };
export interface AuxiliaryPolicy {
  modelId?: string;
  tasks?: Partial<Record<AuxiliaryTask, Selection & { reasoningEffort?: AuxiliaryEffort }>>;
}
export interface AuxiliaryRoute {
  config: ApiConfig;
  mode: Selection['mode'];
  reasoningEffort: AuxiliaryEffort;
}

function invalid(): never {
  throw new CommandError(AppError.configuration('辅助模型配置无效，请检查模型和任务设置'));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function modelId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) invalid();
  return value.trim();
}

/** Keep task preferences independent of older clients rewriting model assignments. */
export function parseAuxiliaryPolicy(raw: string | null): AuxiliaryPolicy {
  if (raw === null) return {};
  let data: unknown;
  try { data = JSON.parse(raw); } catch { invalid(); }
  if (!isRecord(data) || Object.keys(data).some(key => key !== 'modelId' && key !== 'tasks')) invalid();
  const result: AuxiliaryPolicy = {};
  if (data.modelId !== undefined) result.modelId = modelId(data.modelId);
  if (data.tasks === undefined) return result;
  if (!isRecord(data.tasks)) invalid();
  result.tasks = {};
  for (const [task, spec] of Object.entries(data.tasks)) {
    if (task !== 'title' && task !== 'translation' && task !== 'compaction') invalid();
    if (!isRecord(spec) || Object.keys(spec).some(key => !['mode', 'reasoningEffort', 'modelId'].includes(key))) invalid();
    const { mode, reasoningEffort } = spec;
    if (mode !== 'explicit' && mode !== 'primary' && mode !== 'auxiliary') invalid();
    if (mode !== 'explicit' && spec.modelId !== undefined) invalid();
    if (mode === 'auxiliary' && !result.modelId) invalid();
    if (reasoningEffort !== undefined && reasoningEffort !== 'lowest' && reasoningEffort !== 'inherit') invalid();
    const choice: Selection = mode === 'explicit' ? { mode, modelId: modelId(spec.modelId) } : { mode };
    result.tasks[task] = { ...choice, reasoningEffort };
  }
  return result;
}

export function selectAuxiliaryRoute(policy: AuxiliaryPolicy, task: AuxiliaryTask,
  assignments: ModelAssignments, primary?: string | null) {
  let selection = policy.tasks?.[task];
  if (!selection) {
    // Keep the active compaction prefix and existing dedicated assignments by default.
    if (!policy.modelId || task === 'compaction' || (task === 'title'
      ? assignments.chat_title_model_config_id : assignments.translation_model_config_id)) return null;
    selection = { mode: 'auxiliary' };
  }
  const { mode } = selection;
  const id = mode === 'explicit' ? selection.modelId : mode === 'auxiliary'
    ? policy.modelId : primary ?? assignments.model2_config_id;
  if (!id) invalid();
  const reasoningEffort = selection.reasoningEffort ?? (mode === 'primary' ? 'inherit' : 'lowest');
  return { id, mode, reasoningEffort };
}

/** Re-evaluate per failover candidate. Never send a synthetic effort level to an adapter. */
export function applyAuxiliaryEffort(config: ApiConfig, effort: AuxiliaryEffort): ApiConfig {
  const copy = { ...config };
  if (effort === 'inherit') return copy;
  const forced = resolveAlwaysThinkingFallback({ ...copy, reasoningEffort: 'none' });
  if (forced) return { ...forced, enableThinking: true, thinkingBudget: null };
  applyRuntimeReasoningOverrides(copy, false, null, null);
  return copy;
}
