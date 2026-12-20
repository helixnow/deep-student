import React from 'react';
import { render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import zh from '@/locales/zh-CN/settings.json';
import en from '@/locales/en-US/settings.json';
import { SettingsDesktopDialogs } from '../SettingsDesktopDialogs';

vi.mock('../VendorConfigModal', () => ({ VendorConfigModal: () => null }));
vi.mock('../ShadApiEditModal', () => ({ ShadApiEditModal: () => null }));
vi.mock('@/components/ui/app-menu', () => ({ AppMenuDemo: () => null }));

type Props = React.ComponentProps<typeof SettingsDesktopDialogs>;

async function showDialog(lng: string, target: Pick<Props, 'modelDeleteDialog' | 'vendorDeleteDialog'>) {
  const language = createInstance();
  await language.init({
    lng, defaultNS: 'settings', fallbackLng: false,
    resources: { 'zh-CN': { settings: zh }, 'en-US': { settings: en } },
    interpolation: { escapeValue: false },
  });
  const noop = vi.fn();
  render(
    <SettingsDesktopDialogs
      {...target}
      t={language.t}
      modelEditor={null}
      editingVendor={null}
      vendorModalOpen={false}
      setModelEditor={noop}
      handleSaveModelProfile={noop}
      setEditingVendor={noop}
      setVendorModalOpen={noop}
      handleSaveVendorModal={noop}
      setModelDeleteDialog={noop}
      confirmDeleteModelProfile={noop}
      setVendorDeleteDialog={noop}
      confirmDeleteVendor={noop}
    />
  );
  return screen.findByRole('alertdialog');
}

describe('Settings deletion confirmations', () => {
  it('identifies a model by display name and ID and explains the affected assignments', async () => {
    const dialog = await showDialog('zh-CN', {
      modelDeleteDialog: {
        profile: {
          id: 'model', vendorId: 'provider', label: '复习助手', model: 'provider/study-v2',
          modelAdapter: 'general', enabled: true, isMultimodal: false, isReasoning: false,
          isEmbedding: false, isReranker: false,
        },
        referencingKeys: ['anki_card_model_config_id', 'translation_model_config_id'],
      },
      vendorDeleteDialog: null,
    });
    expect(dialog).toHaveTextContent('复习助手');
    expect(dialog).toHaveTextContent('provider/study-v2');
    expect(dialog).toHaveTextContent('2 个功能');
    expect(dialog).not.toHaveTextContent('anki_card_model_config_id');
  });

  it('names the provider once and warns about linked models without exposing credentials', async () => {
    const dialog = await showDialog('en-US', {
      modelDeleteDialog: null,
      vendorDeleteDialog: {
        id: 'provider', name: 'Study Labs', providerType: 'custom',
        baseUrl: 'https://example.test', apiKey: 'secret-test-key',
      },
    });
    expect(dialog.textContent?.match(/Study Labs/g)).toHaveLength(1);
    expect(dialog).toHaveTextContent('All linked models will be removed');
    expect(dialog).not.toHaveTextContent(/example\.test|secret-test-key/);
  });
});
