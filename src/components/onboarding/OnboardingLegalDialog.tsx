/**
 * OnboardingLegalDialog - 欢迎引导页内置法律文本弹窗
 *
 * 使用标签页（《用户协议》《隐私政策》《内容使用规范》）在固定可滚动视图中直接渲染完整正文，
 * 避免折叠区块在点击标题时收起正文导致空白。
 */
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { Z_INDEX } from '@/config/zIndex';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import {
  USER_AGREEMENT_ACCEPTED_KEY,
  USER_AGREEMENT_VERSION,
  persistLegalConsentRecord,
  readLegalConsentRecord,
  type LegalConsentRecord,
} from '@/components/legal/UserAgreementDialog';

export type OnboardingLegalTab = 'terms' | 'privacy' | 'safety';

export interface OnboardingLegalDialogProps {
  open: boolean;
  initialTab: OnboardingLegalTab;
  onClose: () => void;
  onAccept?: (record: LegalConsentRecord) => void;
}

export const OnboardingLegalDialog: React.FC<OnboardingLegalDialogProps> = ({
  open,
  initialTab,
  onClose,
  onAccept,
}) => {
  const { t } = useTranslation('common');
  const [activeTab, setActiveTab] = useState<OnboardingLegalTab>(initialTab);
  const [consentChecked, setConsentChecked] = useState<boolean>(() => readLegalConsentRecord() !== null);
  const panelRef = useFocusTrap<HTMLDivElement>(open);
  const readerRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Partial<Record<OnboardingLegalTab, HTMLButtonElement | null>>>({});

  useEffect(() => {
    if (readerRef.current) readerRef.current.scrollTop = 0;
  }, [activeTab]);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      setConsentChecked(readLegalConsentRecord() !== null);
    }
  }, [initialTab, open]);

  useEffect(() => {
    if (!open) return;
    return registerBackHandler(() => {
      onClose();
      return true;
    }, BACK_PRIORITY.overlay + 1);
  }, [onClose, open]);

  useEventRegistry(
    open
      ? [
          {
            target: 'document',
            type: 'keydown',
            options: true,
            listener: (rawEvent) => {
              const event = rawEvent as KeyboardEvent;
              if (event.key === 'Escape' && !event.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                onClose();
              }
            },
          },
        ]
      : [],
    [onClose, open],
  );

  if (!open || typeof document === 'undefined') return null;

  const isPrivacy = activeTab === 'privacy';
  const headingText = isPrivacy
    ? t('legal.privacyPolicy.title')
    : activeTab === 'safety' ? t('legal.userAgreement.contentSafetyTitle') : t('legal.userAgreement.welcomeTitle');
  const closeLabel = isPrivacy ? t('actions.close') : t('close');

  const tabs: Array<{ id: OnboardingLegalTab; label: string }> = [
    { id: 'terms', label: t('legal.userAgreement.agreementTitle') },
    { id: 'privacy', label: t('legal.userAgreement.privacyTitle') },
    { id: 'safety', label: t('legal.userAgreement.contentSafetyTitle') },
  ];

  const handleTabKey = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number;
    switch (event.key) {
      case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
      case 'ArrowRight': next = (index + 1) % tabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    const id = tabs[next].id;
    setActiveTab(id);
    tabRefs.current[id]?.focus();
  };

  const dialog = (
    <div
      data-testid="onboarding-legal-dialog"
      className="onboarding-legal-layer fixed inset-0 flex items-center justify-center p-3 sm:p-4"
      style={{
        zIndex: Z_INDEX.modal + 10,
        paddingTop: 'calc(0.75rem + var(--mobile-safe-area-top, 0px))',
        paddingBottom: 'calc(0.75rem + max(var(--mobile-safe-area-bottom, 0px), var(--keyboard-inset, 0px)))',
        paddingLeft: 'calc(0.75rem + var(--mobile-safe-area-left, 0px))',
        paddingRight: 'calc(0.75rem + var(--mobile-safe-area-right, 0px))',
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="pointer-events-none absolute inset-0 bg-[color:var(--overlay)]" aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={isPrivacy ? 'privacy-policy-title' : 'user-agreement-title'}
        tabIndex={-1}
        className={cn(
          'onboarding-legal-sheet relative flex w-full max-w-[560px] min-w-0 flex-col overflow-y-auto overscroll-contain [overflow-wrap:anywhere] rounded-dialog border border-[color:var(--dialog-shell-border)] bg-[color:var(--dialog-shell-surface)] shadow-floating outline-none',
        )}
        style={{
          maxHeight: 'min(82dvh, 100%)',
        }}
      >
        {/* 标题区 */}
        <div className="flex-shrink-0 border-b border-border/40 px-4 pb-3 pt-5 sm:px-6 sm:pt-6">
          <h1
            id={isPrivacy ? 'privacy-policy-title' : 'user-agreement-title'}
            className="text-xl font-semibold leading-tight text-foreground"
          >
            {headingText}
          </h1>
          <p className="mt-1 text-sm leading-relaxed text-foreground/60">
            {isPrivacy
              ? t('legal.privacyPolicy.subtitle')
              : t('legal.userAgreement.welcomeDesc')}
          </p>

          {/* 切换标签（始终展示对应文档全文，不折叠） */}
          <div
            role="tablist"
            aria-label={t('legal.userAgreement.agreementTitle')}
            className="mt-3 flex flex-wrap gap-1.5"
          >
            {tabs.map((tab, index) => {
              const selected = activeTab === tab.id;
              return (
                <DsButton
                  key={tab.id}
                  type="button"
                  variant="ghost"
                  size="sm"
                  ref={(node) => { tabRefs.current[tab.id] = node; }}
                  role="tab"
                  id={`onboarding-tab-${tab.id}`}
                  tabIndex={selected ? 0 : -1}
                  aria-selected={selected}
                  aria-controls="onboarding-document"
                  onKeyDown={(event) => handleTabKey(event, index)}
                  data-testid={`onboarding-legal-tab-${tab.id}`}
                  onClick={() => setActiveTab(tab.id)}
                  className={cn(
                    '!h-auto max-w-full !whitespace-normal rounded-md border px-2.5 py-1.5 text-xs font-medium !leading-snug transition-colors',
                    selected
                      ? 'border-primary/40 bg-primary/10 text-primary'
                      : 'border-border/50 bg-transparent text-foreground/70 hover:bg-muted/60 hover:text-foreground',
                  )}
                >
                  {tab.label}
                </DsButton>
              );
            })}
          </div>
        </div>

        {/* 可滚动正文区：始终非空展示 */}
        <div
          ref={readerRef}
          role="tabpanel"
          tabIndex={0}
          id="onboarding-document"
          aria-labelledby={`onboarding-tab-${activeTab}`}
          data-testid="onboarding-legal-body"
          className="min-h-0 flex-auto overflow-y-auto focus-visible:outline-offset-[-2px] px-4 py-4 text-ui leading-relaxed text-foreground/80 scroll-area--native sm:px-6"
          onWheel={(e) => e.stopPropagation()}
        >
          {activeTab === 'terms' && (
            <div className="space-y-3">
              <p>{t('legal.userAgreement.agreementContent.intro')}</p>
              <div className="space-y-2.5">
                <section>
                  <h2 className="text-ui font-semibold text-foreground">
                    {t('legal.userAgreement.agreementContent.aiFeatures')}
                  </h2>
                  <p className="mt-0.5 text-foreground/65">
                    {t('legal.userAgreement.agreementContent.aiFeaturesDesc')}
                  </p>
                </section>
                <section>
                  <h2 className="text-ui font-semibold text-foreground">
                    {t('legal.userAgreement.agreementContent.dataProcessing')}
                  </h2>
                  <p className="mt-0.5 text-foreground/65">
                    {t('legal.userAgreement.agreementContent.dataProcessingDesc')}
                  </p>
                </section>
                <section>
                  <h2 className="text-ui font-semibold text-foreground">
                    {t('legal.userAgreement.agreementContent.userRights')}
                  </h2>
                  <p className="mt-0.5 text-foreground/65">
                    {t('legal.userAgreement.agreementContent.userRightsDesc')}
                  </p>
                </section>
                <section>
                  <h2 className="text-ui font-semibold text-foreground">
                    {t('legal.userAgreement.agreementContent.intellectualProperty')}
                  </h2>
                  <p className="mt-0.5 text-foreground/65">
                    {t('legal.userAgreement.agreementContent.intellectualPropertyDesc')}
                  </p>
                </section>
                <section>
                  <h2 className="text-ui font-semibold text-foreground">
                    {t('legal.userAgreement.agreementContent.crossBorderData')}
                  </h2>
                  <p className="mt-0.5 text-foreground/65">
                    {t('legal.userAgreement.agreementContent.crossBorderDataDesc')}
                  </p>
                </section>
              </div>
            </div>
          )}

          {activeTab === 'privacy' && (
            <div className="space-y-3">
              <p>{t('legal.privacyPolicy.sections.overview.content')}</p>
              <div className="space-y-2.5">
                <section>
                  <h2 className="text-ui font-semibold text-foreground">
                    {t('legal.privacyPolicy.sections.localStorage.title')}
                  </h2>
                  <p className="mt-0.5 text-foreground/65">
                    {t('legal.privacyPolicy.sections.localStorage.content')}
                  </p>
                </section>
                <section>
                  <h2 className="text-ui font-semibold text-foreground">
                    {t('legal.privacyPolicy.sections.llmApi.title')}
                  </h2>
                  <p className="mt-0.5 text-foreground/65">
                    {t('legal.privacyPolicy.sections.llmApi.content')}
                  </p>
                </section>
                <section>
                  <h2 className="text-ui font-semibold text-foreground">
                    {t('legal.privacyPolicy.sections.errorReporting.title')}
                  </h2>
                  <p className="mt-0.5 text-foreground/65">
                    {t('legal.privacyPolicy.sections.errorReporting.content')}
                  </p>
                </section>
                <section>
                  <h2 className="text-ui font-semibold text-foreground">
                    {t('legal.privacyPolicy.sections.noTracking.title')}
                  </h2>
                  <p className="mt-0.5 text-foreground/65">
                    {t('legal.privacyPolicy.sections.noTracking.content')}
                  </p>
                </section>
              </div>
            </div>
          )}

          {activeTab === 'safety' && (
            <div className="space-y-3">
              <p>{t('legal.userAgreement.contentSafety.intro')}</p>
              <ul className="list-disc pl-4 space-y-1.5 text-foreground/70">
                {[1, 2, 3, 4, 5, 6, 7].map((i) => (
                  <li key={i}>
                    {t(`legal.userAgreement.contentSafety.rule${i}`)}
                  </li>
                ))}
              </ul>
              <p className="rounded-md border border-warning/25 bg-warning/[0.06] px-3 py-2 text-sm font-medium text-warning">
                {t('legal.userAgreement.contentSafety.note')}
              </p>
            </div>
          )}
        </div>

        {/* 底部显式同意勾选 + 操作栏 */}
        <div className="flex-shrink-0 space-y-3 border-t border-border/40 px-4 py-3.5 sm:px-6">
          <label className="flex cursor-pointer items-start gap-2.5 select-none text-sm leading-relaxed text-foreground/80">
            <input
              type="checkbox"
              data-testid="onboarding-legal-consent-checkbox"
              checked={consentChecked}
              onChange={(event) => setConsentChecked(event.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-border accent-primary"
            />
            <span>{t('legal.userAgreement.explicitConsentLabel')}</span>
          </label>
          <div className="flex items-center gap-2">
            <DsButton
              variant="ghost"
              size="lg"
              data-testid="onboarding-legal-close"
              className="min-w-0 !h-auto !whitespace-normal !px-2 py-2 !leading-snug flex-1 justify-center text-ui font-medium"
              onClick={onClose}
            >
              {closeLabel}
            </DsButton>
            <DsButton
              variant="ghost"
              size="lg"
              data-testid="onboarding-legal-agree-continue"
              disabled={!consentChecked}
              className="min-w-0 !h-auto !whitespace-normal !px-2 py-2 !leading-snug flex-1 justify-center !border-primary !bg-primary !text-primary-foreground hover:!bg-primary/90 hover:!text-primary-foreground disabled:!opacity-50 text-ui font-medium"
              onClick={() => {
                if (!consentChecked) return;
                const record = persistLegalConsentRecord();
                void Promise.resolve(
                  invoke('save_setting', {
                    key: USER_AGREEMENT_ACCEPTED_KEY,
                    value: USER_AGREEMENT_VERSION,
                  }),
                ).catch(() => {});
                onAccept?.(record);
                onClose();
              }}
            >
              {t('legal.userAgreement.agreeAndContinueCta')}
            </DsButton>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(dialog, document.body);
};

export default OnboardingLegalDialog;
