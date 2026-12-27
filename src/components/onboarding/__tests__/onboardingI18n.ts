import path from 'node:path';
import { createInstance } from 'i18next';
import { beforeAll, beforeEach, vi } from 'vitest';
import { initReactI18next } from 'react-i18next';
import zhCommon from '@/locales/zh-CN/common.json';
import zhSettings from '@/locales/zh-CN/settings.json';
import zhOnboarding from '@/locales/zh-CN/onboarding.json';
import enCommon from '@/locales/en-US/common.json';
import enSettings from '@/locales/en-US/settings.json';
import enOnboarding from '@/locales/en-US/onboarding.json';

// The shared test alias only loads Chinese strings and skips interactive Trans children.
vi.mock('react-i18next', () =>
  vi.importActual<typeof import('react-i18next')>(
    path.resolve(process.cwd(), 'node_modules/react-i18next/dist/es/index.js'),
  ),
);

export const onboardingI18n = createInstance();

beforeAll(async () => {
  await onboardingI18n.use(initReactI18next).init({
    lng: 'zh-CN',
    fallbackLng: false,
    defaultNS: 'common',
    ns: ['common', 'settings', 'onboarding'],
    resources: {
      'zh-CN': { common: zhCommon, settings: zhSettings, onboarding: zhOnboarding },
      'en-US': { common: enCommon, settings: enSettings, onboarding: enOnboarding },
    },
    interpolation: { escapeValue: false },
    react: { useSuspense: false, bindI18nStore: 'added' },
  });
});

beforeEach(async () => {
  await onboardingI18n.changeLanguage('zh-CN');
});
