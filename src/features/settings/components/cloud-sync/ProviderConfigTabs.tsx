import React from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { Label } from '@/components/ui/shad/Label';
import { Switch } from '@/components/ui/shad/Switch';
import { Tabs, TabsContent } from '@/components/ui/shad/Tabs';
import { TECHNICAL_INPUT_PROPS } from '@/components/ui/shad/technicalInputProps';
import type * as cloudApi from '@/utils/cloudStorageApi';
import { ApiKeyField } from '../ApiKeyField';

interface ProviderConfigTabsProps {
  provider: cloudApi.StorageProvider;
  setProvider: (provider: cloudApi.StorageProvider) => void;
  s3Enabled: boolean | null;
  shouldShowFtpOption: boolean;
  ftpDisabledOnMobile: boolean;
  webdavConfig: cloudApi.WebDavConfig;
  setWebdavConfig: React.Dispatch<React.SetStateAction<cloudApi.WebDavConfig>>;
  s3Config: cloudApi.S3Config;
  setS3Config: React.Dispatch<React.SetStateAction<cloudApi.S3Config>>;
  ftpConfig: cloudApi.FtpConfig & { endpoint: string };
  setFtpConfig: React.Dispatch<React.SetStateAction<cloudApi.FtpConfig & { endpoint: string }>>;
  root: string;
  setRoot: (root: string) => void;
  showPassword: boolean;
  setShowPassword: (show: boolean) => void;
  showSecretKey: boolean;
  setShowSecretKey: (show: boolean) => void;
  showFtpPassword: boolean;
  setShowFtpPassword: (show: boolean) => void;
}

export const ProviderConfigTabs: React.FC<ProviderConfigTabsProps> = ({
  provider,
  setProvider,
  s3Enabled,
  shouldShowFtpOption,
  ftpDisabledOnMobile,
  webdavConfig,
  setWebdavConfig,
  s3Config,
  setS3Config,
  ftpConfig,
  setFtpConfig,
  root,
  setRoot,
  showPassword,
  setShowPassword,
  showSecretKey,
  setShowSecretKey,
  showFtpPassword,
  setShowFtpPassword,
}) => {
  const { t } = useTranslation(['cloudStorage', 'common']);

  return (
    <>
      <div className="grid grid-cols-1 gap-3 [@container_(min-width:540px)]:grid-cols-2">
        <DsButton
          variant="ghost"
          size="sm"
          onClick={() => setProvider('webdav')}
          aria-pressed={provider === 'webdav'}
          className={`relative min-w-0 !h-auto !justify-start flex-col items-start gap-1 !rounded-xl border !p-3 text-left !whitespace-normal [overflow-wrap:anywhere] ${
            provider === 'webdav'
              ? 'border-primary/50 bg-primary/5'
              : 'border-border/40 bg-background/60'
          }`}
        >
          {provider === 'webdav' && (
            <div className="absolute right-2 top-2">
              <CheckCircle size={16} className="text-primary" aria-hidden />
            </div>
          )}
          <span className="font-medium">{t('cloudStorage:provider.webdav')}</span>
          <span className="text-xs text-muted-foreground whitespace-normal">
            {t('cloudStorage:provider.webdavDesc')}
          </span>
        </DsButton>
        <DsButton
          variant="ghost"
          size="sm"
          onClick={() => s3Enabled !== false && setProvider('s3')}
          aria-pressed={provider === 's3'}
          disabled={s3Enabled === false}
          className={`relative min-w-0 !h-auto !justify-start flex-col items-start gap-1 !rounded-xl border !p-3 text-left !whitespace-normal [overflow-wrap:anywhere] ${
            s3Enabled === false
              ? 'opacity-50 border-border/40'
              : provider === 's3'
                ? 'border-primary/50 bg-primary/5 hover:bg-primary/10'
                : 'border-border/40 bg-background/60 hover:bg-[var(--interactive-hover)]'
          }`}
        >
          {provider === 's3' && s3Enabled !== false && (
            <div className="absolute right-2 top-2">
              <CheckCircle size={16} className="text-primary" aria-hidden />
            </div>
          )}
          <span className={`font-medium ${s3Enabled === false ? 'line-through' : ''}`}>
            {t('cloudStorage:provider.s3')}
          </span>
          <span className={`text-xs whitespace-normal ${s3Enabled === false ? 'text-destructive/70' : 'text-muted-foreground'}`}>
            {s3Enabled === false
              ? t('cloudStorage:provider.s3Disabled')
              : t('cloudStorage:provider.s3Desc')}
          </span>
        </DsButton>
        {shouldShowFtpOption && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => !ftpDisabledOnMobile && setProvider('ftp')}
            aria-pressed={provider === 'ftp'}
            disabled={ftpDisabledOnMobile}
            className={`relative min-w-0 !h-auto !justify-start flex-col items-start gap-1 !rounded-xl border !p-3 text-left !whitespace-normal [overflow-wrap:anywhere] ${
              ftpDisabledOnMobile
                ? 'opacity-50 border-border/40'
                : provider === 'ftp'
                  ? 'border-primary/50 bg-primary/5'
                  : 'border-border/40 bg-background/60 hover:bg-[var(--interactive-hover)]'
            }`}
          >
            {provider === 'ftp' && !ftpDisabledOnMobile && (
              <div className="absolute right-2 top-2">
                <CheckCircle size={16} className="text-primary" aria-hidden />
              </div>
            )}
            <span className={`font-medium ${ftpDisabledOnMobile ? 'line-through' : ''}`}>
              {t('cloudStorage:provider.ftp')}
            </span>
            <span className={`text-xs whitespace-normal ${
              ftpDisabledOnMobile ? 'text-destructive/70' : 'text-warning'
            }`}>
              {ftpDisabledOnMobile
                ? t('cloudStorage:provider.ftpDisabledMobile')
                : t('cloudStorage:provider.ftpDescExperimental')}
            </span>
          </DsButton>
        )}
      </div>

      <Tabs
        value={provider}
        onValueChange={(v) => {
          if (v === 'ftp' && ftpDisabledOnMobile) return;
          setProvider(v as cloudApi.StorageProvider);
        }}
      >
        <TabsContent value="webdav" className="space-y-4 mt-0">
          <div className="space-y-2">
            <Label htmlFor="webdav-endpoint">{t('cloudStorage:webdav.endpoint')}</Label>
            <Input
              {...TECHNICAL_INPUT_PROPS}
              id="webdav-endpoint"
              name="cloud_webdav_endpoint"
              autoComplete="url"
              placeholder={t('cloudStorage:webdav.endpointPlaceholder')}
              value={webdavConfig.endpoint}
              onChange={(e) => setWebdavConfig({ ...webdavConfig, endpoint: e.target.value })}
            />
            <p className="text-xs text-muted-foreground">{t('cloudStorage:webdav.endpointHint')}</p>
          </div>
          <div className="grid grid-cols-1 [@container_(min-width:540px)]:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="webdav-username">{t('cloudStorage:webdav.username')}</Label>
              <Input
                {...TECHNICAL_INPUT_PROPS}
                id="webdav-username"
                name="cloud_webdav_username"
                autoComplete="username"
                placeholder={t('cloudStorage:webdav.usernamePlaceholder')}
                value={webdavConfig.username}
                onChange={(e) => setWebdavConfig({ ...webdavConfig, username: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="webdav-password">{t('cloudStorage:webdav.password')}</Label>
              <ApiKeyField
                id="webdav-password"
                name="cloud_webdav_app_password"
                autoComplete="new-password"
                placeholder={t('cloudStorage:webdav.passwordPlaceholder')}
                value={webdavConfig.password}
                onChange={(e) => setWebdavConfig({ ...webdavConfig, password: e.target.value })}
                revealed={showPassword}
                canReveal
                onToggle={() => setShowPassword(!showPassword)}
                showLabel={t('common:securePassword.showPassword')}
                hideLabel={t('common:securePassword.hidePassword')}
              />
              <p className="text-xs text-muted-foreground">{t('cloudStorage:webdav.passwordHint')}</p>
            </div>
          </div>
        </TabsContent>

        <TabsContent value="s3" className="space-y-4 mt-0">
          <div className="grid grid-cols-1 [@container_(min-width:540px)]:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="s3-endpoint">{t('cloudStorage:s3.endpoint')}</Label>
              <Input
                {...TECHNICAL_INPUT_PROPS}
                id="s3-endpoint"
                name="cloud_s3_endpoint"
                placeholder={t('cloudStorage:s3.endpointPlaceholder')}
                value={s3Config.endpoint}
                onChange={(e) => setS3Config({ ...s3Config, endpoint: e.target.value })}
              />
              <p className="text-xs text-muted-foreground">{t('cloudStorage:s3.endpointHint')}</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="s3-bucket">{t('cloudStorage:s3.bucket')}</Label>
              <Input
                {...TECHNICAL_INPUT_PROPS}
                id="s3-bucket"
                name="cloud_s3_bucket"
                placeholder={t('cloudStorage:s3.bucketPlaceholder')}
                value={s3Config.bucket}
                onChange={(e) => setS3Config({ ...s3Config, bucket: e.target.value })}
              />
            </div>
          </div>
          <div className="grid grid-cols-1 [@container_(min-width:540px)]:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="s3-access-key">{t('cloudStorage:s3.accessKeyId')}</Label>
              <Input
                {...TECHNICAL_INPUT_PROPS}
                id="s3-access-key"
                name="cloud_s3_access_key_id"
                placeholder={t('cloudStorage:s3.accessKeyIdPlaceholder')}
                value={s3Config.accessKeyId}
                onChange={(e) => setS3Config({ ...s3Config, accessKeyId: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="s3-secret-key">{t('cloudStorage:s3.secretAccessKey')}</Label>
              <ApiKeyField
                id="s3-secret-key"
                name="cloud_s3_secret_access_key"
                autoComplete="new-password"
                placeholder={t('cloudStorage:s3.secretAccessKeyPlaceholder')}
                value={s3Config.secretAccessKey}
                onChange={(e) => setS3Config({ ...s3Config, secretAccessKey: e.target.value })}
                revealed={showSecretKey}
                canReveal={s3Config.secretAccessKey.trim().length > 0}
                onToggle={() => setShowSecretKey(!showSecretKey)}
                showLabel={t('common:securePassword.showPassword')}
                hideLabel={t('common:securePassword.hidePassword')}
              />
            </div>
          </div>
          <div className="grid grid-cols-1 [@container_(min-width:540px)]:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="s3-region">{t('cloudStorage:s3.region')}</Label>
              <Input
                {...TECHNICAL_INPUT_PROPS}
                id="s3-region"
                placeholder={t('cloudStorage:s3.regionPlaceholder')}
                value={s3Config.region || ''}
                onChange={(e) => setS3Config({ ...s3Config, region: e.target.value || undefined })}
              />
              <p className="text-xs text-muted-foreground">{t('cloudStorage:s3.regionHint')}</p>
            </div>
            <div className="space-y-2 flex items-center pt-6">
              <Switch
                id="s3-path-style"
                checked={s3Config.pathStyle}
                onCheckedChange={(checked) => setS3Config({ ...s3Config, pathStyle: checked })}
              />
              <Label htmlFor="s3-path-style" className="ml-2 flex flex-col justify-center [@media(pointer:coarse)]:min-h-11">
                {t('cloudStorage:s3.pathStyle')}
                <span className="block text-xs text-muted-foreground font-normal">
                  {t('cloudStorage:s3.pathStyleHint')}
                </span>
              </Label>
            </div>
          </div>
        </TabsContent>

        <TabsContent value="ftp" className="space-y-4 mt-0">
          <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning">
            {t('cloudStorage:ftp.experimentalWarning')}
          </div>
          <div className="space-y-2">
            <Label htmlFor="ftp-endpoint">{t('cloudStorage:ftp.endpoint')}</Label>
            <Input
              {...TECHNICAL_INPUT_PROPS}
              id="ftp-endpoint"
              name="cloud_ftp_endpoint"
              placeholder={t('cloudStorage:ftp.endpointPlaceholder')}
              value={ftpConfig.endpoint}
              onChange={(e) => setFtpConfig({ ...ftpConfig, endpoint: e.target.value })}
            />
            <p className="text-xs text-muted-foreground">{t('cloudStorage:ftp.endpointHint')}</p>
          </div>
          <div className="grid grid-cols-1 [@container_(min-width:540px)]:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="ftp-username">{t('cloudStorage:ftp.username')}</Label>
              <Input
                {...TECHNICAL_INPUT_PROPS}
                id="ftp-username"
                name="cloud_ftp_username"
                autoComplete="username"
                placeholder={t('cloudStorage:ftp.usernamePlaceholder')}
                value={ftpConfig.username}
                onChange={(e) => setFtpConfig({ ...ftpConfig, username: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ftp-password">{t('cloudStorage:ftp.password')}</Label>
              <ApiKeyField
                id="ftp-password"
                name="cloud_ftp_password"
                autoComplete="new-password"
                placeholder={t('cloudStorage:ftp.passwordPlaceholder')}
                value={ftpConfig.password}
                onChange={(e) => setFtpConfig({ ...ftpConfig, password: e.target.value })}
                revealed={showFtpPassword}
                canReveal={ftpConfig.password.trim().length > 0}
                onToggle={() => setShowFtpPassword(!showFtpPassword)}
                showLabel={t('common:securePassword.showPassword')}
                hideLabel={t('common:securePassword.hidePassword')}
              />
            </div>
          </div>
        </TabsContent>
      </Tabs>

      <div className="space-y-2">
        <Label htmlFor="cloud-storage-root">{t('cloudStorage:root.label')}</Label>
        <Input
          {...TECHNICAL_INPUT_PROPS}
          id="cloud-storage-root"
          name="cloud_storage_sync_root"
          autoComplete="off"
          data-lpignore="true"
          placeholder={t('cloudStorage:root.placeholder')}
          value={root}
          onChange={(e) => setRoot(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">{t('cloudStorage:root.hint')}</p>
      </div>
    </>
  );
};
