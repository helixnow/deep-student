import React from 'react';
import { useTranslation } from 'react-i18next';
import { BracketsCurly, Export, FileText } from '@phosphor-icons/react';
import { AppMenuItem, AppMenuSub, AppMenuSubContent, AppMenuSubTrigger } from '@/components/ui/app-menu/AppMenu';

export type ExportThread = (options: {
  sessionId: string;
  title: string;
  format: 'markdown' | 'json';
}) => Promise<void>;

interface SessionExportMenuProps {
  sessionId: string;
  title: string;
  label: string;
  onExport: ExportThread;
}

export function SessionExportMenu({ sessionId, title, label, onExport }: SessionExportMenuProps) {
  const { t } = useTranslation('common');
  return (
    <AppMenuSub openOnClick>
      <AppMenuSubTrigger icon={<Export size={16} />}>{label}</AppMenuSubTrigger>
      <AppMenuSubContent>
        <AppMenuItem
          icon={<FileText size={16} />}
          onClick={() => { void onExport({ sessionId, title, format: 'markdown' }); }}
        >
          {t('common:fileFormats.markdown')}
        </AppMenuItem>
        <AppMenuItem
          icon={<BracketsCurly size={16} />}
          onClick={() => { void onExport({ sessionId, title, format: 'json' }); }}
        >
          {t('common:fileFormats.json')}
        </AppMenuItem>
      </AppMenuSubContent>
    </AppMenuSub>
  );
}
