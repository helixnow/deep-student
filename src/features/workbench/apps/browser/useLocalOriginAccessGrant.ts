/**
 * useLocalOriginAccessGrant — security authorization workflow for local/intranet
 * browser origins (grant once/session + post-grant navigation or reload).
 */
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  browserApi,
  useBrowserSessionStore,
  type BrowserLocalAccessScope,
} from '@/features/browser';

export interface LocalOriginAccessGrantOptions {
  navigate: (url: string, opts?: { forceUserControl?: boolean }) => Promise<void>;
  reload: () => Promise<void>;
  clearError: () => void;
}

export function useLocalOriginAccessGrant({
  navigate,
  reload,
  clearError,
}: LocalOriginAccessGrantOptions) {
  const { t } = useTranslation('workbench');
  const pendingLocalOriginPrompt = useBrowserSessionStore((s) => s.pendingLocalOriginPrompt);
  const dismissLocalOriginPrompt = useBrowserSessionStore((s) => s.dismissLocalOriginPrompt);
  const [grantingLocalAccess, setGrantingLocalAccess] = useState(false);

  const handleGrantLocalOrigin = useCallback(
    (scope: BrowserLocalAccessScope) => {
      const prompt = pendingLocalOriginPrompt;
      if (!prompt || grantingLocalAccess) return;
      setGrantingLocalAccess(true);
      void browserApi
        .grantLocalAccess(prompt.origin, scope)
        .then(async (result) => {
          if (!result.ok) {
            throw new Error(
              result.error ||
                t('browser.localAccess.grantFailedGeneric', { defaultValue: '本地访问授权失败' }),
            );
          }
          if (useBrowserSessionStore.getState().pendingLocalOriginPrompt !== prompt) return;
          dismissLocalOriginPrompt();
          clearError();
          showGlobalNotification(
            'success',
            scope === 'session'
              ? t('browser.localAccess.grantedSession', {
                  origin: prompt.origin,
                  defaultValue: '已在本次会话允许访问 {{origin}}',
                })
              : t('browser.localAccess.grantedOnce', {
                  origin: prompt.origin,
                  defaultValue: '已允许本次访问 {{origin}}',
                }),
          );
          if (prompt.url) {
            await navigate(prompt.url, { forceUserControl: true }).catch(() => undefined);
          } else {
            await reload().catch(() => undefined);
          }
        })
        .catch((err: unknown) => {
          showGlobalNotification(
            'error',
            t('browser.localAccess.grantFailed', {
              error: getErrorMessage(err),
              defaultValue: '授权失败：{{error}}',
            }),
          );
        })
        .finally(() => {
          setGrantingLocalAccess(false);
        });
    },
    [
      clearError,
      dismissLocalOriginPrompt,
      grantingLocalAccess,
      navigate,
      pendingLocalOriginPrompt,
      reload,
      t,
    ],
  );

  return {
    pendingLocalOriginPrompt,
    grantingLocalAccess,
    handleGrantLocalOrigin,
    dismissLocalOriginPrompt,
  };
}
