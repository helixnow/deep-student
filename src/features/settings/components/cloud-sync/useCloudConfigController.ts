import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import * as cloudApi from '@/utils/cloudStorageApi';
import { parseCommandErrorEnvelope } from '@/api/tauriClient';
import { isMobilePlatform } from '@/utils/platform';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import {
  localizeCloudStorageError,
  notifyErrorDeduped,
} from '../data-governance/localizeCloudError';
import {
  CONFIG_STORAGE_KEY,
  FTP_RISK_WARNING_KEY,
  FTP_STORAGE_EXPERIMENTAL_ENABLED,
  hasEmbeddedUrlCredentials,
  hasRootPathTraversal,
  isExplicitCloudEncryptionPasswordTooShort,
  type SyncOpProgress,
} from './types';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

interface UseCloudConfigControllerOptions {
  t: TFunction;
  language?: string;
  pairingRevision: number;
  onConfigChanged?: () => void;
  setOpProgress: React.Dispatch<React.SetStateAction<SyncOpProgress | null>>;
}

export function useCloudConfigController({
  t,
  language,
  pairingRevision,
  onConfigChanged,
  setOpProgress,
}: UseCloudConfigControllerOptions) {
  const [provider, setProvider] = useState<cloudApi.StorageProvider>('webdav');
  const [webdavConfig, setWebdavConfig] = useState<cloudApi.WebDavConfig>({
    endpoint: '',
    username: '',
    password: '',
  });
  const [s3Config, setS3Config] = useState<cloudApi.S3Config>({
    endpoint: '',
    bucket: '',
    accessKeyId: '',
    secretAccessKey: '',
    region: '',
    pathStyle: false,
  });
  const [ftpConfig, setFtpConfig] = useState<cloudApi.FtpConfig & { endpoint: string }>({
    endpoint: '',
    host: '',
    port: 21,
    username: '',
    password: '',
    useTls: false,
  });
  const [root, setRoot] = useState('deep-student-sync');
  const [allowInsecure, setAllowInsecure] = useState(false);

  const [encryptionPassword, setEncryptionPassword] = useState('');
  const [showEncryptionPwd, setShowEncryptionPwd] = useState(false);

  const [showPassword, setShowPassword] = useState(false);
  const [showSecretKey, setShowSecretKey] = useState(false);
  const [showFtpPassword, setShowFtpPassword] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [connectionStatus, setConnectionStatus] = useState<'unknown' | 'connected' | 'failed'>('unknown');
  const [configPhase, setConfigPhase] = useState<'draft' | 'published'>('draft');
  const [hasSavedConfig, setHasSavedConfig] = useState(false);
  const [hasUserEdited, setHasUserEdited] = useState(false);
  const savedConfigRef = useRef<cloudApi.CloudStorageConfig | null>(null);
  const [draftTestError, setDraftTestError] = useState<string | null>(null);
  const hydratingFormRef = useRef(false);
  const prevFormKeyRef = useRef<string | null>(null);
  const userEditedRef = useRef(false);
  const formRevisionRef = useRef(0);
  const [secureStoreIssue, setSecureStoreIssue] = useState<string | null>(null);
  const [credentialStatus, setCredentialStatus] = useState<cloudApi.CloudStorageCredentialStatus>({
    webdavPasswordConfigured: false,
    s3SecretAccessKeyConfigured: false,
    ftpPasswordConfigured: false,
    encryptionPasswordConfigured: false,
  });

  const [syncStatus, setSyncStatus] = useState<cloudApi.SyncStatus | null>(null);
  const [remoteSyncObjectsPresent, setRemoteSyncObjectsPresent] = useState(false);
  const [versions, setVersions] = useState<cloudApi.BackupVersion[]>([]);
  const [hasStoredFtpConfig, setHasStoredFtpConfig] = useState(false);
  const [s3Enabled, setS3Enabled] = useState<boolean | null>(null);

  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [disableEncryptionConfirmOpen, setDisableEncryptionConfirmOpen] = useState(false);
  const [showInsecureFtpWarning, setShowInsecureFtpWarning] = useState(false);
  const [showInsecureWebdavWarning, setShowInsecureWebdavWarning] = useState(false);
  const [showInsecureS3Warning, setShowInsecureS3Warning] = useState(false);
  const [insecureWarningAction, setInsecureWarningAction] = useState<'save' | 'test' | null>(null);
  const [shortPasswordConfirm, setShortPasswordConfirm] = useState<
    { action: 'save' | 'test'; allowInsecure: boolean } | null
  >(null);

  const tRef = useRef(t);
  tRef.current = t;

  const localizeCloudError = useCallback(
    (error: unknown): string => localizeCloudStorageError(error, tRef.current, language),
    [language],
  );

  const markSecureStoreIssue = useCallback(
    (error: unknown, operation: 'read' | 'write'): string | null => {
      const envelope = parseCommandErrorEnvelope(error);
      if (!envelope?.code.startsWith('SECURE_STORE_')) return null;
      const message = tRef.current(
        operation === 'read'
          ? 'cloudStorage:messages.secureStoreReadFailed'
          : 'cloudStorage:messages.secureStoreWriteFailed',
      );
      setSecureStoreIssue(message);
      return message;
    },
    [],
  );

  const probeRemoteSyncDataset = useCallback(
    async (config: cloudApi.CloudStorageConfig): Promise<boolean> => {
      try {
        if (typeof cloudApi.listFiles !== 'function') return false;
        const files = await cloudApi.listFiles(config, 'data_governance/');
        return Array.isArray(files) && files.length > 0;
      } catch {
        return false;
      }
    },
    [],
  );

  useEffect(() => {
    const currentFormKey = JSON.stringify([
      provider,
      webdavConfig,
      s3Config,
      ftpConfig,
      root,
      encryptionPassword,
    ]);
    if (prevFormKeyRef.current === null || prevFormKeyRef.current === currentFormKey) {
      prevFormKeyRef.current = currentFormKey;
      hydratingFormRef.current = false;
      return;
    }
    prevFormKeyRef.current = currentFormKey;
    if (hydratingFormRef.current) {
      hydratingFormRef.current = false;
      return;
    }
    formRevisionRef.current += 1;
    userEditedRef.current = true;
    setHasUserEdited(true);
    setConfigPhase('draft');
    setConnectionStatus('unknown');
    setDraftTestError(null);
    setRemoteSyncObjectsPresent(false);
  }, [provider, webdavConfig, s3Config, ftpConfig, root, encryptionPassword]);

  const hasUnsavedDraft = configPhase === 'draft' && (hasSavedConfig || hasUserEdited);
  useEffect(() => {
    useGlobalSyncStore?.getState?.()?.setHasUnsavedCloudDraft?.(hasUnsavedDraft);
  }, [hasUnsavedDraft]);

  useEffect(() => {
    return () => {
      useGlobalSyncStore?.getState?.()?.setHasUnsavedCloudDraft?.(false);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const loadConfig = async () => {
      let loadedFtpConfig = false;
      const s3Available = await cloudApi.isS3Enabled();
      if (active) setS3Enabled(s3Available);

      try {
        const config = await cloudApi.resolveCloudStorageConfig();
        if (config && active) {
          savedConfigRef.current = {
            ...config,
            webdav: config.webdav ? { ...config.webdav, password: '' } : undefined,
            s3: config.s3 ? { ...config.s3, secretAccessKey: '' } : undefined,
            ftp: config.ftp ? { ...config.ftp, password: '' } : undefined,
          };
          setHasSavedConfig(true);
          if (!userEditedRef.current) {
            const willChangeHydratedFields =
              Boolean(config.webdav || config.s3 || config.ftp || config.provider !== provider || (config.root && config.root !== root));
            hydratingFormRef.current = willChangeHydratedFields;
            setConfigPhase('published');
            setDraftTestError(null);
            setProvider(config.provider);
            loadedFtpConfig = config.provider === 'ftp' || Boolean(config.ftp);
            setHasStoredFtpConfig(loadedFtpConfig);
            if (config.webdav) {
              setWebdavConfig(prev => ({ ...prev, ...config.webdav, password: '' }));
            }
            if (config.s3) {
              setS3Config(prev => ({ ...prev, ...config.s3, secretAccessKey: '' }));
            }
            if (config.ftp) {
              const scheme = config.ftp.useTls ? 'ftps' : 'ftp';
              const hostPort = config.ftp.port ? `:${config.ftp.port}` : '';
              const endpoint = `${scheme}://${config.ftp.host}${hostPort}`;
              setFtpConfig(prev => ({ ...prev, ...config.ftp, password: '', endpoint }));
            }
            if (config.root) setRoot(config.root);
            setAllowInsecure(config.allowInsecure ?? false);
            void (async () => {
              try {
                if (typeof cloudApi.getSyncStatus === 'function') {
                  const status = await cloudApi.getSyncStatus(config);
                  if (!active || userEditedRef.current) return;
                  if (status) {
                    setSyncStatus(status);
                    if (status.connected !== false) {
                      setConnectionStatus('connected');
                    }
                  }
                }
                if (typeof cloudApi.listVersions === 'function') {
                  const versionList = await cloudApi.listVersions(config);
                  if (!active || userEditedRef.current) return;
                  if (Array.isArray(versionList)) {
                    setVersions(versionList);
                  }
                }
              } catch (refreshError: unknown) {
                console.warn('Failed to hydrate cloud status/versions on mount:', refreshError);
              }
            })();
          }
          void probeRemoteSyncDataset(config).then((hasRemote) => {
            if (active && !userEditedRef.current) {
              setRemoteSyncObjectsPresent(hasRemote);
            }
          });
        } else if (!config && active && !userEditedRef.current) {
          hydratingFormRef.current = false;
          savedConfigRef.current = null;
          setHasStoredFtpConfig(false);
          setAllowInsecure(false);
          setHasSavedConfig(false);
          setRemoteSyncObjectsPresent(false);
        }
      } catch (e: unknown) {
        console.error('Failed to resolve backend cloud storage config:', e);
        const secureMessage = markSecureStoreIssue(e, 'read');
        showGlobalNotification(
          'error',
          secureMessage ?? `${tRef.current('cloudStorage:messages.configSsotFailed')}: ${localizeCloudError(e)}`,
        );
      }

      if (!active) return;

      try {
        const status = await cloudApi.getCredentialStatus();
        if (!active) return;
        setSecureStoreIssue(null);
        setCredentialStatus(status);
      } catch (e: unknown) {
        console.warn('Failed to load credentials from secure storage:', e);
        const secureMessage = markSecureStoreIssue(e, 'read');
        showGlobalNotification(
          'warning',
          secureMessage ?? tRef.current('cloudStorage:messages.secureStoreReadFailed'),
        );
      }

      if (
        loadedFtpConfig &&
        localStorage.getItem(FTP_RISK_WARNING_KEY) !== 'shown'
      ) {
        showGlobalNotification('warning', tRef.current('cloudStorage:ftp.experimentalWarning'));
        localStorage.setItem(FTP_RISK_WARNING_KEY, 'shown');
      }
    };

    void loadConfig();
    return () => {
      active = false;
    };
  }, [localizeCloudError, markSecureStoreIssue, probeRemoteSyncDataset, pairingRevision]);

  const buildConfig = useCallback((
    allowInsecureOverride = allowInsecure,
  ): cloudApi.CloudStorageConfig => {
    let ftp: cloudApi.FtpConfig | undefined;
    if (provider === 'ftp') {
      try {
        const url = new URL(ftpConfig.endpoint);
        ftp = {
          host: url.hostname,
          port: parseInt(url.port, 10) || 21,
          username: ftpConfig.username,
          password: ftpConfig.password,
          useTls: url.protocol === 'ftps:',
        };
      } catch {
        ftp = {
          host: ftpConfig.host,
          port: ftpConfig.port || 21,
          username: ftpConfig.username,
          password: ftpConfig.password,
          useTls: ftpConfig.useTls,
        };
      }
    }
    return {
      provider,
      webdav: provider === 'webdav' ? webdavConfig : undefined,
      s3: provider === 's3' ? s3Config : undefined,
      ftp,
      root,
      allowInsecure: allowInsecureOverride,
      encryptionPassword: encryptionPassword || undefined,
    };
  }, [provider, webdavConfig, s3Config, ftpConfig, root, allowInsecure, encryptionPassword]);

  const buildFormCredentials = useCallback((): cloudApi.CloudStorageCredentials => ({
    webdavPassword:
      provider === 'webdav' && webdavConfig.password.trim()
        ? webdavConfig.password
        : undefined,
    s3SecretAccessKey:
      provider === 's3' && s3Config.secretAccessKey.trim()
        ? s3Config.secretAccessKey
        : undefined,
    ftpPassword:
      provider === 'ftp' && ftpConfig.password.trim()
        ? ftpConfig.password
        : undefined,
    encryptionPassword: encryptionPassword.trim() ? encryptionPassword : undefined,
  }), [provider, webdavConfig.password, s3Config.secretAccessKey, ftpConfig.password, encryptionPassword]);

  const doSaveConfig = useCallback(async (
    allowInsecureOverride = false,
    acceptPreexistingShortPassword = false,
  ) => {
    if (savingRef.current) return;
    if (
      !acceptPreexistingShortPassword
      && isExplicitCloudEncryptionPasswordTooShort(encryptionPassword)
    ) {
      setShortPasswordConfirm({ action: 'save', allowInsecure: allowInsecureOverride });
      return;
    }

    savingRef.current = true;
    setSaving(true);
    const savedRevision = formRevisionRef.current;
    try {
      const config = buildConfig(allowInsecureOverride);

      let published: cloudApi.CloudConfigPublishResponse;
      const formCredentials = buildFormCredentials();
      try {
        published = await cloudApi.publishCloudConfig(config, formCredentials, {
          encryptionPasswordIsPreexisting: acceptPreexistingShortPassword,
        });
      } catch (e: unknown) {
        console.error('Failed to publish cloud configuration:', e);
        const secureMessage = markSecureStoreIssue(e, 'write');
        showGlobalNotification(
          'error',
          `${secureMessage ?? t('cloudStorage:messages.configPublishFailed')}: ${localizeCloudError(e)}`,
        );
        return;
      }

      setSecureStoreIssue(null);
      setShowPassword(false);
      setShowSecretKey(false);
      setShowFtpPassword(false);
      setShowEncryptionPwd(false);
      if (savedRevision === formRevisionRef.current) {
        const nextAllowInsecure = published.config.allow_insecure ?? false;
        savedConfigRef.current = {
          provider: published.config.provider,
          webdav:
            published.config.provider === 'webdav'
              ? { ...published.config.webdav, password: '' }
              : undefined,
          s3:
            published.config.provider === 's3'
              ? { ...published.config.s3, secretAccessKey: '' }
              : undefined,
          ftp:
            published.config.provider === 'ftp'
              ? { ...published.config.ftp, password: '' }
              : undefined,
          root: published.config.root ?? root,
          allowInsecure: nextAllowInsecure,
        };
        const hasPlaintextSecretsInForm = Boolean(
          webdavConfig.password
          || s3Config.secretAccessKey
          || ftpConfig.password
          || encryptionPassword,
        );
        if (hasPlaintextSecretsInForm) {
          hydratingFormRef.current = true;
          if (webdavConfig.password) {
            setWebdavConfig((prev) => ({ ...prev, password: '' }));
          }
          if (s3Config.secretAccessKey) {
            setS3Config((prev) => ({ ...prev, secretAccessKey: '' }));
          }
          if (ftpConfig.password) {
            setFtpConfig((prev) => ({ ...prev, password: '' }));
          }
          if (encryptionPassword) {
            setEncryptionPassword('');
          }
        }
        setCredentialStatus((prev) => ({
          webdavPasswordConfigured: prev.webdavPasswordConfigured || Boolean(formCredentials.webdavPassword),
          s3SecretAccessKeyConfigured: prev.s3SecretAccessKeyConfigured || Boolean(formCredentials.s3SecretAccessKey),
          ftpPasswordConfigured: prev.ftpPasswordConfigured || Boolean(formCredentials.ftpPassword),
          encryptionPasswordConfigured: prev.encryptionPasswordConfigured || Boolean(formCredentials.encryptionPassword),
        }));
        setAllowInsecure(nextAllowInsecure);
        userEditedRef.current = false;
        setHasUserEdited(false);
        setConfigPhase('published');
        setHasSavedConfig(true);
        setDraftTestError(null);
      }
      localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(published.config));
      localStorage.setItem(cloudApi.CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY, '1');
      showGlobalNotification('success', t('cloudStorage:messages.configSaved'));
      window.dispatchEvent(new CustomEvent('data-governance:cloud-config-changed', { detail: { source: 'cloud-storage-section' } }));
      onConfigChanged?.();

      try {
        setCredentialStatus(await cloudApi.getCredentialStatus());
      } catch (e: unknown) {
        console.warn('Failed to refresh credential status after publish:', e);
      }

      try {
        const status = await cloudApi.getSyncStatus(config);
        if (savedRevision !== formRevisionRef.current) return;
        setSyncStatus(status);
        if (status && status.connected !== false) {
          setConnectionStatus('connected');
        }
        const versionList = await cloudApi.listVersions(config);
        if (savedRevision === formRevisionRef.current) setVersions(versionList);
      } catch (e: unknown) {
        console.warn('Failed to refresh cloud status after publish:', e);
      }
      const hasRemoteDataset = await probeRemoteSyncDataset(config);
      if (savedRevision === formRevisionRef.current) {
        setRemoteSyncObjectsPresent(hasRemoteDataset);
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [buildConfig, buildFormCredentials, encryptionPassword, localizeCloudError, markSecureStoreIssue, probeRemoteSyncDataset, t, onConfigChanged, root, webdavConfig.password, s3Config.secretAccessKey, ftpConfig.password]);

  const validationErrors = useMemo(() => {
    const errors: string[] = [];
    if (hasRootPathTraversal(root)) {
      errors.push(t('cloudStorage:validation.rootPathTraversal'));
    }
    if (provider === 'webdav') {
      const endpoint = webdavConfig.endpoint.trim();
      if (hasEmbeddedUrlCredentials(endpoint)) {
        errors.push(t('cloudStorage:validation.embeddedCredentials'));
      } else if (endpoint && !allowInsecure && cloudApi.isPublicHttpEndpoint(endpoint)) {
        errors.push(t('cloudStorage:validation.insecureHttpUrl'));
      }
    } else if (provider === 's3') {
      const endpoint = s3Config.endpoint.trim();
      if (hasEmbeddedUrlCredentials(endpoint)) {
        errors.push(t('cloudStorage:validation.embeddedCredentials'));
      } else if (endpoint && !allowInsecure && cloudApi.isPublicHttpEndpoint(endpoint)) {
        errors.push(t('cloudStorage:validation.insecureHttpUrl'));
      }
    } else {
      const endpoint = ftpConfig.endpoint.trim();
      if (hasEmbeddedUrlCredentials(endpoint)) {
        errors.push(t('cloudStorage:validation.embeddedCredentials'));
      }
    }
    return errors;
  }, [provider, webdavConfig.endpoint, s3Config.endpoint, ftpConfig.endpoint, root, allowInsecure, t]);

  const disabledValidationReasons = useMemo(() => {
    const reasons: string[] = [];
    if (hasRootPathTraversal(root)) {
      reasons.push(t('cloudStorage:validation.rootPathTraversal'));
    }
    if (provider === 'webdav') {
      const endpoint = webdavConfig.endpoint.trim();
      if (!endpoint) {
        reasons.push(t('cloudStorage:validation.webdavEndpointRequired'));
      } else {
        try {
          const url = new URL(endpoint);
          if (!['http:', 'https:'].includes(url.protocol)) {
            reasons.push(t('cloudStorage:validation.webdavEndpointInvalid'));
          } else if (url.username || url.password) {
            reasons.push(t('cloudStorage:validation.embeddedCredentials'));
          }
        } catch {
          reasons.push(t('cloudStorage:validation.webdavEndpointInvalid'));
        }
      }
      if (!webdavConfig.username.trim()) {
        reasons.push(t('cloudStorage:validation.webdavUsernameRequired'));
      }
      if (!webdavConfig.password.trim() && !credentialStatus.webdavPasswordConfigured) {
        reasons.push(t('cloudStorage:validation.webdavPasswordRequired'));
      }
    } else if (provider === 's3') {
      const endpoint = s3Config.endpoint.trim();
      if (!endpoint) {
        reasons.push(t('cloudStorage:validation.s3EndpointRequired'));
      } else {
        try {
          const url = new URL(endpoint);
          if (!['http:', 'https:'].includes(url.protocol)) {
            reasons.push(t('cloudStorage:validation.s3EndpointInvalid'));
          } else if (url.username || url.password) {
            reasons.push(t('cloudStorage:validation.embeddedCredentials'));
          }
        } catch {
          reasons.push(t('cloudStorage:validation.s3EndpointInvalid'));
        }
      }
      if (!s3Config.bucket.trim()) {
        reasons.push(t('cloudStorage:validation.s3BucketRequired'));
      }
      if (!s3Config.accessKeyId.trim()) {
        reasons.push(t('cloudStorage:validation.s3AccessKeyRequired'));
      }
      if (!s3Config.secretAccessKey.trim() && !credentialStatus.s3SecretAccessKeyConfigured) {
        reasons.push(t('cloudStorage:validation.s3SecretKeyRequired'));
      }
    } else {
      const endpoint = ftpConfig.endpoint.trim();
      if (!endpoint) {
        reasons.push(t('cloudStorage:validation.ftpEndpointRequired'));
      } else {
        try {
          const url = new URL(endpoint);
          if (!['ftp:', 'ftps:'].includes(url.protocol)) {
            reasons.push(t('cloudStorage:validation.ftpEndpointInvalid'));
          } else if (url.username || url.password) {
            reasons.push(t('cloudStorage:validation.embeddedCredentials'));
          }
        } catch {
          reasons.push(t('cloudStorage:validation.ftpEndpointInvalid'));
        }
      }
      if (!ftpConfig.username.trim()) {
        reasons.push(t('cloudStorage:validation.ftpUsernameRequired'));
      }
      if (!ftpConfig.password.trim() && !credentialStatus.ftpPasswordConfigured) {
        reasons.push(t('cloudStorage:validation.ftpPasswordRequired'));
      }
    }
    return reasons;
  }, [provider, webdavConfig, s3Config, ftpConfig, root, credentialStatus, t]);

  const isConfigValid = useCallback(() => {
    if (hasRootPathTraversal(root)) return false;
    if (provider === 'webdav') {
      const endpoint = webdavConfig.endpoint.trim();
      if (
        !endpoint
        || !webdavConfig.username.trim()
        || (!webdavConfig.password.trim() && !credentialStatus.webdavPasswordConfigured)
      ) return false;
      try {
        const url = new URL(endpoint);
        if (!['http:', 'https:'].includes(url.protocol)) return false;
        if (url.username || url.password) return false;
      } catch { return false; }
      return true;
    } else if (provider === 's3') {
      const endpoint = s3Config.endpoint.trim();
      if (
        !endpoint
        || !s3Config.bucket.trim()
        || !s3Config.accessKeyId.trim()
        || (!s3Config.secretAccessKey.trim() && !credentialStatus.s3SecretAccessKeyConfigured)
      ) return false;
      try {
        const url = new URL(endpoint);
        if (!['http:', 'https:'].includes(url.protocol)) return false;
        if (url.username || url.password) return false;
      } catch { return false; }
      return true;
    } else {
      const endpoint = ftpConfig.endpoint.trim();
      const username = ftpConfig.username.trim();
      const password = ftpConfig.password.trim();
      if (!endpoint || !username || (!password && !credentialStatus.ftpPasswordConfigured)) return false;
      try {
        const url = new URL(endpoint);
        if (!['ftp:', 'ftps:'].includes(url.protocol)) return false;
        if (url.username || url.password) return false;
      } catch { return false; }
      return true;
    }
  }, [provider, webdavConfig, s3Config, ftpConfig, root, credentialStatus]);

  const saveConfig = useCallback(async () => {
    if (!isConfigValid()) return;
    const config = buildConfig();
    if (
      (config.provider === 'webdav'
        && !webdavConfig.password.trim()
        && !credentialStatus.webdavPasswordConfigured) ||
      (config.provider === 's3'
        && !s3Config.secretAccessKey.trim()
        && !credentialStatus.s3SecretAccessKeyConfigured) ||
      (config.provider === 'ftp'
        && !ftpConfig.password.trim()
        && !credentialStatus.ftpPasswordConfigured)
    ) {
      showGlobalNotification('error', t('cloudStorage:errors.passwordRequired'));
      return;
    }

    if (config.provider === 'ftp' && cloudApi.requiresInsecureTransportOptIn(config)) {
      setInsecureWarningAction('save');
      setShowInsecureFtpWarning(true);
      return;
    }

    if (config.provider === 'webdav' && cloudApi.requiresInsecureTransportOptIn(config)) {
      setInsecureWarningAction('save');
      setShowInsecureWebdavWarning(true);
      return;
    }

    if (config.provider === 's3' && cloudApi.requiresInsecureTransportOptIn(config)) {
      setInsecureWarningAction('save');
      setShowInsecureS3Warning(true);
      return;
    }

    await doSaveConfig(false);
  }, [isConfigValid, buildConfig, credentialStatus, webdavConfig.password, s3Config.secretAccessKey, ftpConfig, t, doSaveConfig]);

  const canTestWithStoredCredentials = useCallback((config: cloudApi.CloudStorageConfig): boolean => {
    const saved = savedConfigRef.current;
    if (!hasSavedConfig || !saved) return false;
    if (encryptionPassword.trim()) return false;
    if (config.provider !== saved.provider) return false;
    if ((config.root ?? '').trim() !== (saved.root ?? '').trim()) return false;
    if (Boolean(config.allowInsecure) !== Boolean(saved.allowInsecure)) return false;

    if (config.provider === 'webdav') {
      if (webdavConfig.password.trim() || !credentialStatus.webdavPasswordConfigured) return false;
      return Boolean(
        config.webdav
        && saved.webdav
        && config.webdav.endpoint.trim() === saved.webdav.endpoint.trim()
        && config.webdav.username.trim() === saved.webdav.username.trim(),
      );
    }
    if (config.provider === 's3') {
      if (s3Config.secretAccessKey.trim() || !credentialStatus.s3SecretAccessKeyConfigured) return false;
      return Boolean(
        config.s3
        && saved.s3
        && config.s3.endpoint.trim() === saved.s3.endpoint.trim()
        && config.s3.bucket.trim() === saved.s3.bucket.trim()
        && config.s3.accessKeyId.trim() === saved.s3.accessKeyId.trim()
        && (config.s3.region ?? '').trim() === (saved.s3.region ?? '').trim()
        && Boolean(config.s3.pathStyle) === Boolean(saved.s3.pathStyle),
      );
    }
    if (ftpConfig.password.trim() || !credentialStatus.ftpPasswordConfigured) return false;
    return Boolean(
      config.ftp
      && saved.ftp
      && config.ftp.host.trim() === saved.ftp.host.trim()
      && config.ftp.port === saved.ftp.port
      && config.ftp.username.trim() === saved.ftp.username.trim()
      && Boolean(config.ftp.useTls) === Boolean(saved.ftp.useTls),
    );
  }, [
    hasSavedConfig,
    encryptionPassword,
    webdavConfig.password,
    s3Config.secretAccessKey,
    ftpConfig.password,
    credentialStatus,
  ]);

  const doTestWithStoredCredentials = useCallback(async (allowInsecureOverride = allowInsecure) => {
    setTesting(true);
    setConnectionStatus('unknown');
    setDraftTestError(null);
    const testedRevision = formRevisionRef.current;
    try {
      const config = buildConfig(allowInsecureOverride);
      const connected = await cloudApi.checkConnection(config);
      if (testedRevision !== formRevisionRef.current) return;
      if (connected) {
        setConnectionStatus('connected');
        setDraftTestError(null);
        showGlobalNotification('success', t('cloudStorage:messages.connectionSuccess'));
        try {
          const status = await cloudApi.getSyncStatus(config);
          if (testedRevision !== formRevisionRef.current) return;
          setSyncStatus(status);
          const versionList = await cloudApi.listVersions(config);
          if (testedRevision === formRevisionRef.current) setVersions(versionList);
        } catch (refreshError: unknown) {
          console.warn('Failed to refresh cloud status after stored connection check:', refreshError);
        }
        const hasRemote = await probeRemoteSyncDataset(config);
        if (testedRevision === formRevisionRef.current) {
          setRemoteSyncObjectsPresent(hasRemote);
        }
      } else {
        setConnectionStatus('failed');
        const reason = t('cloudStorage:errors.connectionFailed');
        setDraftTestError(reason);
        notifyErrorDeduped('error', reason);
      }
    } catch (e: unknown) {
      if (testedRevision !== formRevisionRef.current) return;
      setConnectionStatus('failed');
      const secureMessage = markSecureStoreIssue(e, 'read');
      const reason = secureMessage ?? localizeCloudError(e);
      setDraftTestError(reason);
      notifyErrorDeduped('error', `${t('cloudStorage:errors.connectionFailed')}: ${reason}`);
    } finally {
      setTesting(false);
    }
  }, [allowInsecure, buildConfig, localizeCloudError, markSecureStoreIssue, probeRemoteSyncDataset, t]);

  const doTestConnection = useCallback(async (
    allowInsecureOverride = allowInsecure,
    acceptPreexistingShortPassword = false,
  ) => {
    if (
      !acceptPreexistingShortPassword
      && isExplicitCloudEncryptionPasswordTooShort(encryptionPassword)
    ) {
      setShortPasswordConfirm({ action: 'test', allowInsecure: allowInsecureOverride });
      return;
    }

    setTesting(true);
    setConnectionStatus('unknown');
    setDraftTestError(null);
    const testedRevision = formRevisionRef.current;
    try {
      const config = buildConfig(allowInsecureOverride);
      await cloudApi.testConnectionDraft(config, buildFormCredentials(), {
        encryptionPasswordIsPreexisting: acceptPreexistingShortPassword,
      });
      if (testedRevision !== formRevisionRef.current) return;
      setConnectionStatus('connected');
      setDraftTestError(null);
      showGlobalNotification('success', t('cloudStorage:messages.connectionSuccess'));
    } catch (e: unknown) {
      if (testedRevision !== formRevisionRef.current) return;
      setConnectionStatus('failed');
      const secureMessage = markSecureStoreIssue(e, 'read');
      const reason = secureMessage ?? localizeCloudError(e);
      setDraftTestError(reason);
      notifyErrorDeduped(
        'error',
        `${t('cloudStorage:errors.connectionFailed')}: ${reason}`,
      );
    } finally {
      setTesting(false);
    }
  }, [
    allowInsecure,
    buildConfig,
    buildFormCredentials,
    encryptionPassword,
    localizeCloudError,
    markSecureStoreIssue,
    t,
  ]);

  const handleConfirmInsecureFtpSave = useCallback(async () => {
    setShowInsecureFtpWarning(false);
    if (insecureWarningAction === 'test') {
      const config = buildConfig(true);
      if (canTestWithStoredCredentials(config)) {
        await doTestWithStoredCredentials(true);
      } else {
        await doTestConnection(true);
      }
    } else {
      await doSaveConfig(true);
    }
    setInsecureWarningAction(null);
  }, [insecureWarningAction, buildConfig, canTestWithStoredCredentials, doTestWithStoredCredentials, doSaveConfig, doTestConnection]);

  const handleConfirmInsecureWebdavSave = useCallback(async () => {
    setShowInsecureWebdavWarning(false);
    if (insecureWarningAction === 'test') {
      const config = buildConfig(true);
      if (canTestWithStoredCredentials(config)) {
        await doTestWithStoredCredentials(true);
      } else {
        await doTestConnection(true);
      }
    } else {
      await doSaveConfig(true);
    }
    setInsecureWarningAction(null);
  }, [insecureWarningAction, buildConfig, canTestWithStoredCredentials, doTestWithStoredCredentials, doSaveConfig, doTestConnection]);

  const handleConfirmInsecureS3Save = useCallback(async () => {
    setShowInsecureS3Warning(false);
    if (insecureWarningAction === 'test') {
      const config = buildConfig(true);
      if (canTestWithStoredCredentials(config)) {
        await doTestWithStoredCredentials(true);
      } else {
        await doTestConnection(true);
      }
    } else {
      await doSaveConfig(true);
    }
    setInsecureWarningAction(null);
  }, [insecureWarningAction, buildConfig, canTestWithStoredCredentials, doTestWithStoredCredentials, doSaveConfig, doTestConnection]);

  const clearConfig = useCallback(async () => {
    let clearFailed = false;
    try {
      await cloudApi.clearCloudConfigSsot();
    } catch (e: unknown) {
      clearFailed = true;
      console.warn('Failed to clear cloud config backend SSOT:', e);
    }
    localStorage.removeItem(CONFIG_STORAGE_KEY);
    localStorage.removeItem(cloudApi.CLOUD_STORAGE_LEGACY_STORAGE_KEY);
    localStorage.setItem(cloudApi.CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY, '1');
    setOpProgress(null);
    setHasStoredFtpConfig(false);
    setWebdavConfig({ endpoint: '', username: '', password: '' });
    setS3Config({ endpoint: '', bucket: '', accessKeyId: '', secretAccessKey: '', region: '', pathStyle: false });
    setFtpConfig({ host: '', port: 21, username: '', password: '', useTls: false, endpoint: '' });
    setRoot('deep-student-sync');
    setAllowInsecure(false);
    setEncryptionPassword('');
    if (!clearFailed) {
      setCredentialStatus({
        webdavPasswordConfigured: false,
        s3SecretAccessKeyConfigured: false,
        ftpPasswordConfigured: false,
        encryptionPasswordConfigured: false,
      });
    }
    setConnectionStatus('unknown');
    userEditedRef.current = false;
    setHasUserEdited(false);
    setConfigPhase('draft');
    savedConfigRef.current = null;
    setHasSavedConfig(false);
    setDraftTestError(null);
    setSyncStatus(null);
    setVersions([]);
    setRemoteSyncObjectsPresent(false);
    showGlobalNotification(
      clearFailed ? 'error' : 'info',
      t(clearFailed ? 'cloudStorage:messages.configClearPartial' : 'cloudStorage:messages.configCleared'),
    );
    window.dispatchEvent(new CustomEvent('data-governance:cloud-config-changed', { detail: { source: 'cloud-storage-section' } }));
    onConfigChanged?.();
  }, [t, onConfigChanged, setOpProgress]);

  const disableEncryption = useCallback(async () => {
    try {
      const status = await cloudApi.clearEncryptionPassword();
      setCredentialStatus(status);
      setEncryptionPassword('');
      setShowEncryptionPwd(false);
      setSecureStoreIssue(null);
      showGlobalNotification('info', t('cloudStorage:encryption.disabledNotice'));
      window.dispatchEvent(new CustomEvent('data-governance:cloud-config-changed', { detail: { source: 'cloud-storage-section' } }));
      onConfigChanged?.();
    } catch (e: unknown) {
      console.error('Failed to disable end-to-end encryption:', e);
      const secureMessage = markSecureStoreIssue(e, 'write');
      showGlobalNotification(
        'error',
        `${secureMessage ?? t('cloudStorage:encryption.disableFailed')}: ${getErrorMessage(e)}`,
      );
    }
  }, [markSecureStoreIssue, t, onConfigChanged]);

  const shouldShowFtpOption = FTP_STORAGE_EXPERIMENTAL_ENABLED || hasStoredFtpConfig || provider === 'ftp';
  const ftpDisabledOnMobile = isMobilePlatform();

  const testConnection = useCallback(async () => {
    if (!isConfigValid()) return;
    const config = buildConfig();
    if (provider === 'ftp' && cloudApi.requiresInsecureTransportOptIn(config)) {
      setInsecureWarningAction('test');
      setShowInsecureFtpWarning(true);
      return;
    }

    if (provider === 'webdav' && cloudApi.requiresInsecureTransportOptIn(config)) {
      setInsecureWarningAction('test');
      setShowInsecureWebdavWarning(true);
      return;
    }

    if (provider === 's3' && cloudApi.requiresInsecureTransportOptIn(config)) {
      setInsecureWarningAction('test');
      setShowInsecureS3Warning(true);
      return;
    }

    if (canTestWithStoredCredentials(config)) {
      await doTestWithStoredCredentials(false);
      return;
    }

    await doTestConnection(false);
  }, [isConfigValid, provider, buildConfig, canTestWithStoredCredentials, doTestWithStoredCredentials, doTestConnection]);

  const refreshStatus = useCallback(async () => {
    if (!hasSavedConfig || configPhase !== 'published') return;
    if (connectionStatus === 'failed') return;
    try {
      const config = buildConfig();
      const status = await cloudApi.getSyncStatus(config);
      setSyncStatus(status);
      if (status && status.connected !== false) {
        setConnectionStatus('connected');
      }
      const versionList = await cloudApi.listVersions(config);
      setVersions(versionList);
      setRemoteSyncObjectsPresent(await probeRemoteSyncDataset(config));
    } catch (e: unknown) {
      console.error('Failed to refresh status:', e);
    }
  }, [buildConfig, configPhase, connectionStatus, hasSavedConfig, probeRemoteSyncDataset]);

  const persistedInsecureRisk =
    allowInsecure && cloudApi.requiresInsecureTransportOptIn(buildConfig());
  const persistedInsecureRiskMessage =
    provider === 'ftp'
      ? t('cloudStorage:ftp.insecureWarning.description')
      : provider === 's3'
        ? t('cloudStorage:s3.insecureWarning.description')
        : t('cloudStorage:webdav.insecureWarning.description');

  return {
    provider,
    setProvider,
    webdavConfig,
    setWebdavConfig,
    s3Config,
    setS3Config,
    ftpConfig,
    setFtpConfig,
    root,
    setRoot,
    allowInsecure,
    encryptionPassword,
    setEncryptionPassword,
    showEncryptionPwd,
    setShowEncryptionPwd,
    showPassword,
    setShowPassword,
    showSecretKey,
    setShowSecretKey,
    showFtpPassword,
    setShowFtpPassword,
    testing,
    saving,
    connectionStatus,
    configPhase,
    hasSavedConfig,
    draftTestError,
    secureStoreIssue,
    credentialStatus,
    syncStatus,
    versions,
    remoteSyncObjectsPresent,
    s3Enabled,
    shouldShowFtpOption,
    ftpDisabledOnMobile,
    validationErrors,
    disabledValidationReasons,
    isConfigValid,
    buildConfig,
    localizeCloudError,
    saveConfig,
    doSaveConfig,
    testConnection,
    doTestConnection,
    clearConfig,
    disableEncryption,
    refreshStatus,
    clearConfirmOpen,
    setClearConfirmOpen,
    disableEncryptionConfirmOpen,
    setDisableEncryptionConfirmOpen,
    showInsecureFtpWarning,
    setShowInsecureFtpWarning,
    showInsecureWebdavWarning,
    setShowInsecureWebdavWarning,
    showInsecureS3Warning,
    setShowInsecureS3Warning,
    handleConfirmInsecureFtpSave,
    handleConfirmInsecureWebdavSave,
    handleConfirmInsecureS3Save,
    shortPasswordConfirm,
    setShortPasswordConfirm,
    persistedInsecureRisk,
    persistedInsecureRiskMessage,
  };
}
