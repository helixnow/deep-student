import { dispatchTypedEvent } from './registry';

export const DATA_GOVERNANCE_EVENTS = {
  LOCAL_CHANGE: 'data-governance:local-change',
  CLOUD_CONFIG_CHANGED: 'data-governance:cloud-config-changed',
  JUMP_TO_CONFLICTS: 'data-governance:jump-to-conflicts',
} as const;

export function notifyLocalDataChange(): void {
  dispatchTypedEvent(DATA_GOVERNANCE_EVENTS.LOCAL_CHANGE);
}
