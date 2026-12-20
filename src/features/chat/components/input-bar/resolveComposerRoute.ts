import type { DetectedMeshAgent } from '@/features/agent-mesh';
import type { ModelInfo } from '../../utils/parseModelMentions';
import type { AgentMentionItem } from './useModelMentionAutocomplete';

/** One routing decision for the draft preview, send preflight and actual submit. */
export function resolveComposerRoute(
  agents: readonly AgentMentionItem[],
  models: readonly ModelInfo[] | undefined,
  sessionCli: DetectedMeshAgent | null,
) {
  const single = agents.length === 1 ? agents[0] : null;
  const explicitExternalAgent = single?.isExternalCli && !models?.length ? single : null;
  const isSessionCliEngineTurn = !agents.length && !models?.length && Boolean(sessionCli);
  return {
    explicitExternalAgent,
    isSessionCliEngineTurn,
    isSingleExternalFastPath: Boolean(explicitExternalAgent) || isSessionCliEngineTurn,
    isMultiAgentCoordinatorRoute: agents.length >= 2 || Boolean(single?.isExternalCli && models?.length),
    isSwarmBroadcastFastPath: single?.driverKind === 'swarm_broadcast' && !models?.length,
  };
}
