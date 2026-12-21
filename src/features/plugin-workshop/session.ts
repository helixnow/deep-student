import i18n from 'i18next';
import { sessionTitleFromText } from '@/shared/chat/sessionTitleFromText';

export interface WorkshopSessionTarget { pluginId: string; version: string; workshopId: string; revision: number }

/** Root/chat assembly supplies existing session APIs; no global Agent setters or send API are exposed. */
export interface WorkshopSessionPort {
  create(options: { mode: 'chat'; title: string; metadata: Record<string, unknown> }): Promise<{ id: string }>;
  activateSkill(sessionId: string, skillId: string): Promise<boolean>;
  bindSession(workshopId: string, revision: number, sessionId: string): Promise<void>;
  navigate(sessionId: string): void;
  /** Put a starter sentence in the session's input box. It is never sent on the user's behalf. */
  prefill?(sessionId: string, text: string): void | Promise<void>;
  /** Send text the user explicitly submitted in the workshop composer. */
  submit?(sessionId: string, text: string): Promise<void>;
  /** Move keyboard focus to that session's composer. */
  focus?(sessionId: string): void;
  /** Whether a conversation still exists (it may have been deleted). */
  exists?(sessionId: string): Promise<boolean>;
  /** Show (or clear with null) the 「正在修改：<名> v<版本>」 strip above that session's composer. */
  setEditing?(sessionId: string, label: string | null): void;
}

function readActiveUiLocale(explicitLocale?: string): string {
  const candidates: Array<string | null | undefined> = [
    explicitLocale,
    i18n.isInitialized ? (i18n.resolvedLanguage || i18n.language) : undefined,
  ];
  try {
    candidates.push(globalThis.localStorage?.getItem?.('i18nextLng'));
  } catch {
    // Ignore storage access errors in restricted environments.
  }
  if (typeof document !== 'undefined') {
    candidates.push(document.documentElement?.lang);
  }
  if (typeof navigator !== 'undefined') {
    candidates.push(navigator.language);
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return 'en-US';
}

export const WORKSHOP_SESSION_TITLE_READY_EVENT = 'workshop:session-title-ready';

const rememberedWorkshopSessionTitles = new Map<string, string>();
const MAX_REMEMBERED_TITLES = 64;

export function rememberWorkshopSessionTitle(sessionId: string, title: string): void {
  const normalizedId = sessionId.trim();
  const normalizedTitle = title.trim();
  if (!normalizedId || !normalizedTitle) return;
  if (rememberedWorkshopSessionTitles.size >= MAX_REMEMBERED_TITLES) {
    const oldestKey = rememberedWorkshopSessionTitles.keys().next().value;
    if (oldestKey !== undefined) rememberedWorkshopSessionTitles.delete(oldestKey);
  }
  rememberedWorkshopSessionTitles.set(normalizedId, normalizedTitle);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent(WORKSHOP_SESSION_TITLE_READY_EVENT, {
        detail: { sessionId: normalizedId, title: normalizedTitle },
      }),
    );
  }
}

export function getRememberedWorkshopSessionTitle(sessionId: string | null | undefined): string | undefined {
  if (!sessionId) return undefined;
  return rememberedWorkshopSessionTitles.get(sessionId);
}

export function resolveWorkshopSessionTitle(target?: WorkshopSessionTarget, explicitLocale?: string): string {
  const activeLocale = readActiveUiLocale(explicitLocale);
  const isZh = activeLocale.toLowerCase().startsWith('zh');
  const normalizedLocale = isZh ? 'zh-CN' : 'en-US';
  const key = target ? 'workshop.sessionTitle.modify' : 'workshop.sessionTitle.create';
  const fallback = target
    ? (isZh ? '修改插件' : 'Modify Plugin')
    : (isZh ? '插件工坊' : 'Plugin Workshop');

  if (i18n.isInitialized && i18n.hasResourceBundle(normalizedLocale, 'plugin_manager')) {
    const translated = i18n.t(`plugin_manager:${key}`, { lng: normalizedLocale, defaultValue: '' });
    const trimmed = typeof translated === 'string' ? translated.trim() : '';
    if (trimmed && trimmed !== key && trimmed !== `plugin_manager:${key}`) {
      return trimmed;
    }
  }
  return fallback;
}

export async function openWorkshopSession(
  port: WorkshopSessionPort, target?: WorkshopSessionTarget, prompt?: string, intent: 'prefill' | 'submit' = 'prefill',
): Promise<string> {
  const text = prompt?.trim();
  // Name the new conversation at creation, before a later rename can race an automatic title update.
  const title = sessionTitleFromText(text) ?? resolveWorkshopSessionTitle(target);
  const session = await port.create({
    mode: 'chat', title,
    metadata: { dstuWorkshop: { kind: target ? 'modify' : 'create', ...target } },
  });
  rememberWorkshopSessionTitle(session.id, title);
  if (target) await port.bindSession(target.workshopId, target.revision, session.id);
  // Only this new session is touched. Existing session input/attachments and global defaults are preserved.
  const activated = await port.activateSkill(session.id, 'dstu-plugin-development');
  // Only starters are editable. An explicit request already has a recovery copy in WorkshopComposer.
  if (text && intent === 'prefill') await port.prefill?.(session.id, text);
  port.navigate(session.id);
  if (!activated) throw new Error('WORKSHOP_SKILL_MISSING: workshop skill is not ready; the new conversation was kept');
  if (text && intent === 'submit') {
    if (!port.submit) throw new Error('WORKSHOP_UNAVAILABLE: direct submission is unavailable');
    await port.submit(session.id, text);
  }
  return session.id;
}
