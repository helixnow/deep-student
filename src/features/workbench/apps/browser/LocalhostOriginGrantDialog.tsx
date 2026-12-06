/**
 * LocalhostOriginGrantDialog — 本地/内网精确 Origin 按需授权弹窗
 *
 * 严守 AGENTS.md §2–§3：
 * - 统一复用 DsDialog + DsButton + @phosphor-icons/react + 语义设计令牌，零 Emoji；
 * - 显式展示被拦截的精确 origin（含端口）与原因，由学习者主动选择「仅本次」或「本次会话」。
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldWarning } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialog } from '@/components/ui/DsDialog';
import type { BrowserLocalAccessScope } from '@/features/browser/types';

export interface LocalhostOriginGrantDialogProps {
  open: boolean;
  origin: string;
  url: string;
  reason?: string | null;
  submitting?: boolean;
  onGrant: (scope: BrowserLocalAccessScope) => void;
  onCancel: () => void;
}

export const LocalhostOriginGrantDialog: React.FC<LocalhostOriginGrantDialogProps> = ({
  open,
  origin,
  url,
  reason,
  submitting = false,
  onGrant,
  onCancel,
}) => {
  const { t } = useTranslation('workbench');

  return (
    <DsDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) onCancel();
      }}
      maxWidth="max-w-md"
      aria-label={t('browser.localAccess.title', { defaultValue: '允许访问本地或内网地址' })}
    >
      <div
        className="flex flex-col gap-4 p-5"
        data-testid="wb-browser-local-origin-dialog"
      >
        <div className="flex items-start gap-3">
          <ShieldWarning
            size={20}
            weight="bold"
            aria-hidden
            className="mt-0.5 shrink-0 text-warning"
          />
          <div className="min-w-0 flex-1 space-y-1.5">
            <h2 className="text-sm font-semibold text-foreground">
              {t('browser.localAccess.title', { defaultValue: '允许访问本地或内网地址' })}
            </h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('browser.localAccess.description', {
                defaultValue:
                  '内置浏览器默认拦截本地端口与校园/局域网地址以保护本机服务安全。确认来源可信后再授权访问：',
              })}
            </p>
          </div>
        </div>

        <div className="space-y-1.5 rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-xs">
          <div className="flex items-baseline gap-2">
            <span className="shrink-0 text-muted-foreground">
              {t('browser.localAccess.originLabel', { defaultValue: '授权来源' })}
            </span>
            <code
              className="min-w-0 truncate font-mono text-foreground"
              data-testid="wb-browser-local-origin-value"
            >
              {origin}
            </code>
          </div>
          {url && url !== origin ? (
            <div className="flex items-baseline gap-2">
              <span className="shrink-0 text-muted-foreground">
                {t('browser.localAccess.urlLabel', { defaultValue: '目标页面' })}
              </span>
              <span className="min-w-0 truncate text-muted-foreground">{url}</span>
            </div>
          ) : null}
          {reason ? (
            <p className="pt-0.5 text-caption leading-snug text-muted-foreground">{reason}</p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <DsButton
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={onCancel}
            data-testid="wb-browser-grant-cancel-btn"
          >
            {t('browser.localAccess.cancel', { defaultValue: '取消' })}
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => onGrant('once')}
            data-testid="wb-browser-grant-once-btn"
          >
            {t('browser.localAccess.allowOnce', { defaultValue: '仅本次允许' })}
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => onGrant('session')}
            className="border border-primary/35 bg-primary/10 font-medium text-primary hover:bg-primary/15"
            data-testid="wb-browser-grant-session-btn"
          >
            {submitting
              ? t('browser.localAccess.granting', { defaultValue: '正在授权…' })
              : t('browser.localAccess.allowSession', { defaultValue: '本次会话允许' })}
          </DsButton>
        </div>
      </div>
    </DsDialog>
  );
};
