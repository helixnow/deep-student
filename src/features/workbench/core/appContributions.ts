/**
 * Workbench app contributions (FE-B4).
 *
 * The app modules (`apps/<name>/register.ts`, loaded with the Workbench chunk) call `contributeWorkbenchApp(def)`;
 * the official UI plugin `dstu.ui.workbench` contributes each definition through `ctx.ui.workbench.registerApp`, so
 * the apps belong to that plugin and disappear with it. Without that plugin (lightweight windows, tests without a
 * UI kernel) definitions go straight into `appRegistry`, as before.
 */
import { createLazyContributionPoint } from '@/ui-sdk/lazy';
import { appRegistry } from './appRegistry';
import type { ActivationContext, AppDefinition } from './types';

export const workbenchAppContributions = createLazyContributionPoint<AppDefinition>('workbench.apps', (def) => {
  appRegistry.register(def);
  return () => { appRegistry.unregister(def.typeId, def); };
});

// 需要保留调用顺序的应用可在开窗或等待挂载前登记请求，协议和载荷保持不变。
type PendingActivation = Pick<ActivationContext, 'action' | 'payload'>;
type ReserveActivation = (typeId: string, request: PendingActivation) => (() => void) | undefined;
const reservations = new WeakMap<AppDefinition, ReserveActivation>();

export function beginActivation(def: AppDefinition, req: PendingActivation) {
  const reserve = reservations.get(def);
  if (!reserve) return;
  const request = { action: req.action, payload: req.payload };
  const release = reserve(def.typeId, request);
  if (release) return { request, release };
}

export function contributeWorkbenchApp(def: AppDefinition, reserve?: ReserveActivation): void {
  if (reserve) reservations.set(def, reserve);
  workbenchAppContributions.announce(def);
}

/** Load only the chat definitions before the desktop mounts. */
export async function registerBuiltinChatApps(): Promise<void> {
  if (import.meta.env.VITE_DS_PLATFORM === 'mobile') return;
  const { registerChatApp } = await import('../apps/chat/definitions');
  registerChatApp();
}
