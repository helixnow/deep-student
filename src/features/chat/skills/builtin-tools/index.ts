/**
 * 内置工具组 Skills 索引
 *
 * 这些 Skills 完全替代原 builtinMcpServer.ts 中的工具定义，
 * 按功能分组以支持渐进披露架构。
 *
 * @see docs/design/Skills渐进披露架构设计.md
 */

export { knowledgeRetrievalSkill } from './knowledge-retrieval';
export { canvasNoteSkill } from './canvas-note';
export { vfsMemorySkill } from './vfs-memory';
export { insightRecallSkill } from './insight-recall';
export { learningResourceSkill } from './learning-resource';
export { dstuToolsSkill } from './dstu-tools';
export { mindmapToolsSkill } from './mindmap-tools';
export { ATTACHMENT_STAGE_TOOL, attachmentToolsSkill } from './attachment-tools';
export { todoToolsSkill } from './todo-tools';
export { qbankToolsSkill } from './qbank-tools';
export { workspaceToolsSkill } from './workspace-tools';
export { webFetchSkill } from './web-fetch';
export { browserToolsSkill } from './browser-tools';
export { mediaToolsSkill } from './media-tools';
export { officeFidelityToolsSkill } from './office-fidelity-tools';
export { rolePacksSkill } from './role-packs';
export { subagentWorkerSkill, SUBAGENT_WORKER_SYSTEM_PROMPT } from './subagent-worker';
export { templateDesignerSkill } from './template-designer';
export { askUserSkill } from './ask-user';
export { academicSearchSkill } from './academic-search';
export { docxToolsSkill } from './docx-tools';
export { pptxToolsSkill } from './pptx-tools';
export { xlsxToolsSkill } from './xlsx-tools';
export { sessionManagerSkill } from './session-manager';
export { userTodoToolsSkill } from './user-todo-tools';
export { imageGenerationSkill } from './image-generation';
export { generativeUiSkill } from './generative-ui';
export { toolPackSkill } from './tool-pack';
export { ptcRunSkill } from './ptc-run';
export { selfServiceToolsSkill } from './self-service-tools';
export { automationToolsSkill } from './automation-tools';
export { rootRequestToolsSkill } from './root-request-tools';
export { essayGradingSkill } from './essay-grading';
export { reviewPlanningSkill } from './review-planning';
export { documentProcessingSkill } from './document-processing';
export { workbenchToolsSkill } from './workbench-tools';
export { translationToolsSkill } from './translation-tools';
export { settingsToolsSkill } from './settings-tools';
export { llmUsageToolsSkill } from './llm-usage-tools';
export { dataGovernanceToolsSkill } from './data-governance-tools';
export { textbookPdfToolsSkill } from './textbook-pdf-tools';
export { learningOverviewToolsSkill } from './learning-overview-tools';
export { fsrsSettingsToolsSkill } from './fsrs-settings-tools';
export { indexWebpageToolsSkill } from './index-webpage-tools';
export { connectorToolsSkill } from './connector-tools';
export { fileManagerToolsSkill } from './file-manager-tools';
export { taskGovernanceToolsSkill } from './task-governance-tools';
export { goalToolsSkill } from './goal-tools';
export { selfConfigToolsSkill } from './self-config-tools';
export { pluginWorkshopToolsSkill } from './plugin-workshop-tools';

import { knowledgeRetrievalSkill } from './knowledge-retrieval';
import { canvasNoteSkill } from './canvas-note';
import { vfsMemorySkill } from './vfs-memory';
import { insightRecallSkill } from './insight-recall';
import { learningResourceSkill } from './learning-resource';
import { dstuToolsSkill } from './dstu-tools';
import { mindmapToolsSkill } from './mindmap-tools';
import { attachmentToolsSkill } from './attachment-tools';
import { todoToolsSkill } from './todo-tools';
import { qbankToolsSkill } from './qbank-tools';
import { workspaceToolsSkill } from './workspace-tools';
import { webFetchSkill } from './web-fetch';
import { browserToolsSkill } from './browser-tools';
import { mediaToolsSkill } from './media-tools';
import { officeFidelityToolsSkill } from './office-fidelity-tools';
import { rolePacksSkill } from './role-packs';
import { subagentWorkerSkill } from './subagent-worker';
import { templateDesignerSkill } from './template-designer';
import { askUserSkill } from './ask-user';
import { academicSearchSkill } from './academic-search';
import { docxToolsSkill } from './docx-tools';
import { pptxToolsSkill } from './pptx-tools';
import { xlsxToolsSkill } from './xlsx-tools';
import { sessionManagerSkill } from './session-manager';
import { userTodoToolsSkill } from './user-todo-tools';
import { imageGenerationSkill } from './image-generation';
import { generativeUiSkill } from './generative-ui';
import { toolPackSkill } from './tool-pack';
import { ptcRunSkill } from './ptc-run';
import { selfServiceToolsSkill } from './self-service-tools';
import { automationToolsSkill } from './automation-tools';
import { rootRequestToolsSkill } from './root-request-tools';
import { essayGradingSkill } from './essay-grading';
import { reviewPlanningSkill } from './review-planning';
import { documentProcessingSkill } from './document-processing';
import { workbenchToolsSkill } from './workbench-tools';
import { translationToolsSkill } from './translation-tools';
import { settingsToolsSkill } from './settings-tools';
import { llmUsageToolsSkill } from './llm-usage-tools';
import { dataGovernanceToolsSkill } from './data-governance-tools';
import { textbookPdfToolsSkill } from './textbook-pdf-tools';
import { learningOverviewToolsSkill } from './learning-overview-tools';
import { fsrsSettingsToolsSkill } from './fsrs-settings-tools';
import { indexWebpageToolsSkill } from './index-webpage-tools';
import { connectorToolsSkill } from './connector-tools';
import { fileManagerToolsSkill } from './file-manager-tools';
import { taskGovernanceToolsSkill } from './task-governance-tools';
import { goalToolsSkill } from './goal-tools';
import { selfConfigToolsSkill } from './self-config-tools';
import { pluginWorkshopToolsSkill } from './plugin-workshop-tools';
import type { SkillDefinition } from '../types';
import * as platformUtils from '@/utils/platform';

export function filterBuiltinToolSkillsForPlatform(
  skills: readonly SkillDefinition[],
  platform: string,
): SkillDefinition[] {
  const isWebUi =
    'isWebUiShell' in platformUtils &&
    typeof (platformUtils as { isWebUiShell?: unknown }).isWebUiShell === 'function' &&
    Boolean((platformUtils as { isWebUiShell: () => boolean }).isWebUiShell());
  if (isWebUi) return [...skills];
  const p = platform.toLowerCase();
  // Desktop (Windows / macOS / Linux) and WebUI remote CDP surfaces support browser Agent tools.
  if (p === 'windows' || p === 'macos' || p === 'linux') return [...skills];
  return skills.filter((skill) => skill.id !== browserToolsSkill.id);
}

/**
 * 所有内置工具组 Skills
 *
 * 完全替代 builtinMcpServer.ts，所有内置工具通过 Skills 渐进披露加载。
 * LLM 通过 load_skills 工具按需加载。
 */
const allBuiltinToolSkills: SkillDefinition[] = [
  knowledgeRetrievalSkill,
  canvasNoteSkill,
  vfsMemorySkill,
  insightRecallSkill,
  learningResourceSkill,
  dstuToolsSkill,
  mindmapToolsSkill,
  attachmentToolsSkill,
  todoToolsSkill,
  qbankToolsSkill,
  workspaceToolsSkill,
  webFetchSkill,
  browserToolsSkill,
  mediaToolsSkill,
  officeFidelityToolsSkill,
  rolePacksSkill,
  subagentWorkerSkill,
  templateDesignerSkill,
  askUserSkill,
  academicSearchSkill,
  docxToolsSkill,
  pptxToolsSkill,
  xlsxToolsSkill,
  sessionManagerSkill,
  userTodoToolsSkill,
  imageGenerationSkill,
  generativeUiSkill,
  toolPackSkill,
  ptcRunSkill,
  selfServiceToolsSkill,
  automationToolsSkill,
  rootRequestToolsSkill,
  essayGradingSkill,
  reviewPlanningSkill,
  documentProcessingSkill,
  workbenchToolsSkill,
  translationToolsSkill,
  settingsToolsSkill,
  llmUsageToolsSkill,
  dataGovernanceToolsSkill,
  textbookPdfToolsSkill,
  learningOverviewToolsSkill,
  fsrsSettingsToolsSkill,
  indexWebpageToolsSkill,
  connectorToolsSkill,
  fileManagerToolsSkill,
  taskGovernanceToolsSkill,
  goalToolsSkill,
  selfConfigToolsSkill,
  pluginWorkshopToolsSkill,
];

// Internal model-facing tool bundles are progressively loaded by the agent runtime
// (or activated programmatically by dedicated slash workflows like /goal, /anki, /quiz)
// and should not clutter user-facing `/` skill autocomplete unless explicitly opted in.
// Wrapped in a pure IIFE so Rollup can tree-shake the 50-file builtin-tools catalog
// out of the startup entry chunk when only lightweight helpers are imported.
export const builtinToolSkills: SkillDefinition[] = /*#__PURE__*/ (() => {
  for (const skill of allBuiltinToolSkills) {
    if (skill.userInvocable === undefined) {
      skill.userInvocable = false;
    }
  }
  const runtimePlatform =
    typeof window === 'undefined' || typeof navigator === 'undefined'
      ? 'unknown'
      : platformUtils.getPlatform();
  return filterBuiltinToolSkillsForPlatform(allBuiltinToolSkills, runtimePlatform);
})();

/**
 * 获取所有内置工具组 Skills
 */
export function getBuiltinToolSkills(): SkillDefinition[] {
  return [...builtinToolSkills];
}

/**
 * 根据 ID 获取内置工具组 Skill
 */
export function getBuiltinToolSkillById(id: string): SkillDefinition | undefined {
  return builtinToolSkills.find(skill => skill.id === id);
}
