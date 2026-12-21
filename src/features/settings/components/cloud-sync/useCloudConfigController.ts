import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import * as cloudApi from '@/utils/cloudStorageApi';
import { parseCommandErrorEnvelope } from '@/api/tauriClient';
import { isMobilePlatform } from '@/utils/platform';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import {
  localizeCloudStorageError,
  readCloudStorageErrorCode,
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

function sameServiceAccount(config: cloudApi.CloudStorageConfig, saved: cloudApi.CloudStorageConfig | null): boolean {
  if (!saved || config.provider !== saved.provider) return false;
  const endpoint = (value: string) => value.trim().replace(/\/+$/, '');
  switch (config.provider) {
    case 'webdav':
      return Boolean(config.webdav && saved.webdav
        && endpoint(config.webdav.endpoint) === endpoint(saved.webdav.endpoint)
        && config.webdav.username.trim() === saved.webdav.username.trim());
    case 's3':
      return Boolean(config.s3 && saved.s3
        && endpoint(config.s3.endpoint) === endpoint(saved.s3.endpoint)
        && config.s3.bucket.trim() === saved.s3.bucket.trim()
        && config.s3.accessKeyId.trim() === saved.s3.accessKeyId.trim()
        && (config.s3.region ?? '').trim() === (saved.s3.region ?? '').trim()
        && Boolean(config.s3.pathStyle) === Boolean(saved.s3.pathStyle));
    case 'ftp':
      return Boolean(config.ftp && saved.ftp
        && config.ftp.host.trim() === saved.ftp.host.trim()
        && (config.ftp.port ?? 21) === (saved.ftp.port ?? 21)
        && config.ftp.username.trim() === saved.ftp.username.trim()
        && Boolean(config.ftp.useTls) === Boolean(saved.ftp.useTls));
  }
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
  const [savedConfig, setSavedConfig] = useState<cloudApi.CloudStorageConfig | null>(null);
  const hasSavedConfig = savedConfig !== null;
  const [hasUserEdited, setHasUserEdited] = useState(false);
  const [draftTestError, setDraftTestError] = useState<string | null>(null);
  const hydratingFormRef = useRef(false);
  const prevFormKeyRef = useRef<string | null>(null);
  const userEditedRef = useRef(false);
  const formRevisionRef = useRef(0);
  const getConfigRevision = useCallback(() => formRevisionRef.current, []);
  const [secureStoreIssue, setSecureStoreIssue] = useState<string | null>(null);
  const [credentialState, setCredentialState] = useState<'checking' | 'ready' | 'unavailable'>('checking');
  const [credentialStatus, setCredentialStatus] = useState<cloudApi.CloudStorageCredentialStatus>({
    webdavPasswordConfigured: false,
    s3SecretAccessKeyConfigured: false,
    ftpPasswordConfigured: false,
    encryptionPasswordConfigured: false,
  });

  const [accessIssue, setAccessIssue] = useState<'stale' | 'interrupted' | null>(null);
  const [needsCredentialReview, setNeedsCredentialReview] = useState(false);
  const expected = useMemo(() => ({
    config: savedConfig,
    ...(credentialStatus.generation === undefined ? {} : { generation: credentialStatus.generation }),
    ...(accessIssue === 'interrupted' ? { interrupted: true } : {}),
  }), [savedConfig, credentialStatus.generation, accessIssue]);

  const [syncStatus, setSyncStatus] = useState<cloudApi.SyncStatus | null>(null);
  const [remoteSyncObjectsPresent, setRemoteSyncObjectsPresent] = useState(false);
  const [versions, setVersions] = useState<cloudApi.BackupVersion[]>([]);
  const [historyState, setHistoryState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [historyErrorCode, setHistoryErrorCode] = useState<string>();
  const historyRequest = useRef(0);

  const clearHistory = useCallback(() => {
    historyRequest.current += 1;
    setVersions([]);
    setSyncStatus(null);
    setHistoryErrorCode(undefined);
    setHistoryState('idle');
  }, []);

  const handleAccessError = useCallback((error: unknown) => {
    const code = readCloudStorageErrorCode(error);
    if (code !== 'E_CLOUD_CONFIG_TARGET_CHANGED' && code !== 'E_CLOUD_CONFIG_PUBLICATION_INCOMPLETE') return false;
    clearHistory();
    setConnectionStatus('failed');
    setConfigPhase('draft');
    setRemoteSyncObjectsPresent(false);
    setAccessIssue(code === 'E_CLOUD_CONFIG_TARGET_CHANGED' ? 'stale' : 'interrupted');
    return true;
  }, [clearHistory]);

  const loadHistory = useCallback(async (config: cloudApi.CloudStorageConfig) => {
    const request = ++historyRequest.current;
    setHistoryState('loading');
    setHistoryErrorCode(undefined);
    setVersions([]);
    // 切换仓库时 clearHistory 已清空状态。同仓库刷新只清空历史数据，
    // 保留操作区的 DOM 和焦点，避免连接检查结束前刚聚焦的按钮被卸载。
    let receivedStatus = false;
    try {
      const status = await cloudApi.getSyncStatus(config);
      if (request !== historyRequest.current) return;
      receivedStatus = true;
      setSyncStatus(status);
      if (status?.connected === false) {
        setConnectionStatus('unknown');
        setHistoryState('failed');
        setHistoryErrorCode('CLOUD_FOLDER_UNAVAILABLE');
        return;
      }
      if (status) setConnectionStatus('connected');
      const list = await cloudApi.listVersions(config);
      if (request !== historyRequest.current) return;
      if (!Array.isArray(list)) throw new Error('Invalid cloud version list');
      // History comes from a newer manifest read, sorted newest first. A
      // second device can publish or remove the latest version between calls.
      if (status) setSyncStatus({ ...status, cloudVersionCount: list.length, latestVersion: list[0], error: undefined });
      setVersions(list);
      setHistoryState('ready');
    } catch (error) {
      if (request !== historyRequest.current) return;
      if (handleAccessError(error)) return;
      if (!receivedStatus) setSyncStatus(null);
      setHistoryState('failed');
      setHistoryErrorCode(readCloudStorageErrorCode(error));
      console.warn('Cloud backup history unavailable', error);
    }
  }, [handleAccessError]);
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
    (error: unknown): string => {
      handleAccessError(error);
      return localizeCloudStorageError(error, tRef.current, language);
    },
    [language, handleAccessError],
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
    clearHistory();
    userEditedRef.current = true;
    setHasUserEdited(true);
    setConfigPhase('draft');
    setConnectionStatus('unknown');
    setDraftTestError(null);
    setRemoteSyncObjectsPresent(false);
  }, [provider, webdavConfig, s3Config, ftpConfig, root, encryptionPassword, clearHistory]);

  const hasUnsavedDraft = accessIssue !== null || needsCredentialReview || (configPhase === 'draft' && (hasSavedConfig || hasUserEdited));
  useEffect(() => {
    useGlobalSyncStore?.getState?.()?.setHasUnsavedCloudDraft?.(hasUnsavedDraft);
  }, [hasUnsavedDraft]);

  useEffect(() => {
    return () => {
      formRevisionRef.current += 1;
      useGlobalSyncStore?.getState?.()?.setHasUnsavedCloudDraft?.(false);
    };
  }, []);

  // 配对回填不会触发用户编辑分支。读取新配置前先让旧请求和确认失效。
  useEffect(() => {
    if (!pairingRevision) return;
    setAccessIssue(userEditedRef.current ? 'stale' : null);
    setNeedsCredentialReview(false);
    formRevisionRef.current += 1;
    setSavedConfig(null);
    clearHistory();
    setConfigPhase('draft');
    setConnectionStatus('unknown');
    setRemoteSyncObjectsPresent(false);
    setDraftTestError(null);
    setClearConfirmOpen(false);
    setDisableEncryptionConfirmOpen(false);
    setShowInsecureFtpWarning(false);
    setShowInsecureWebdavWarning(false);
    setShowInsecureS3Warning(false);
    setInsecureWarningAction(null);
    setShortPasswordConfirm(null);
  }, [pairingRevision, clearHistory]);

  useEffect(() => {
    let active = true;
    const loadConfig = async () => {
      setCredentialState('checking');
      let loadedFtpConfig = false;
      const s3Available = await cloudApi.isS3Enabled();
      if (active) setS3Enabled(s3Available);

      try {
        let review = false;
        const config = await cloudApi.resolveCloudStorageConfig().catch((error: unknown) => {
          const code = readCloudStorageErrorCode(error);
          if (code !== 'E_CLOUD_CREDENTIAL_TARGET_CHANGED' && code !== 'E_CLOUD_ENCRYPTION_ACCOUNT_REQUIRED') throw error;
          const candidate = cloudApi.pendingCloudConfigForReview();
          if (!candidate) throw error;
          review = true;
          return candidate;
        });
        if (config && active) {
          setNeedsCredentialReview(review);
          setSavedConfig(review ? null : {
            ...config,
            webdav: config.webdav ? { ...config.webdav, password: '' } : undefined,
            s3: config.s3 ? { ...config.s3, secretAccessKey: '' } : undefined,
            ftp: config.ftp ? { ...config.ftp, password: '' } : undefined,
          });
          if (!userEditedRef.current) {
            const willChangeHydratedFields =
              Boolean(config.webdav || config.s3 || config.ftp || config.provider !== provider || (config.root ?? 'deep-student-sync') !== root);
            hydratingFormRef.current = willChangeHydratedFields;
            setConfigPhase(review ? 'draft' : 'published');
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
            setRoot(config.root ?? 'deep-student-sync');
            setAllowInsecure(config.allowInsecure ?? false);
            clearHistory();
            if (!review) {
              void loadHistory(config);
              void probeRemoteSyncDataset(config).then((hasRemote) => {
                if (active && !userEditedRef.current) setRemoteSyncObjectsPresent(hasRemote);
              });
            }
          }
        } else if (!config && active && !userEditedRef.current) {
          hydratingFormRef.current = false;
          setSavedConfig(null);
          setHasStoredFtpConfig(false);
          setAllowInsecure(false);
          setRemoteSyncObjectsPresent(false);
        }
      } catch (e: unknown) {
        if (!active) return;
        console.error('Failed to resolve backend cloud storage config:', e);
        const secureMessage = markSecureStoreIssue(e, 'read');
        showGlobalNotification(
          'error',
          secureMessage ?? `${tRef.current('cloudStorage:messages.configSsotFailed')}: ${localizeCloudError(e)}`,
        );
      }

      if (!active) return;

      try {
        const status = await cloudApi.getCredentialStatus({ includeGeneration: true });
        if (!active) return;
        setSecureStoreIssue(null);
        setCredentialStatus(status);
        setCredentialState('ready');
      } catch (e: unknown) {
        if (!active) return;
        setCredentialState('unavailable');
        if (handleAccessError(e)) return;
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
      historyRequest.current++;
    };
  }, [handleAccessError, localizeCloudError, markSecureStoreIssue, probeRemoteSyncDataset, pairingRevision, clearHistory, loadHistory]);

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
    if (savingRef.current || accessIssue) return;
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
          expected,
          encryptionPasswordIsPreexisting: acceptPreexistingShortPassword,
        });
      } catch (e: unknown) {
        console.error('Failed to publish cloud configuration:', e);
        if (savedRevision !== formRevisionRef.current) return;
        const secureMessage = markSecureStoreIssue(e, 'write');
        showGlobalNotification(
          'error',
          `${secureMessage ?? t('cloudStorage:messages.configPublishFailed')}: ${localizeCloudError(e)}`,
        );
        return;
      }

      if (savedRevision === formRevisionRef.current) {
        setSecureStoreIssue(null);
        setShowPassword(false);
        setShowSecretKey(false);
        setShowFtpPassword(false);
        setShowEncryptionPwd(false);
        const nextAllowInsecure = published.config.allow_insecure ?? false;
        setSavedConfig({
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
        });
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
          generation: published.generation,
          webdavPasswordConfigured: prev.webdavPasswordConfigured || Boolean(formCredentials.webdavPassword),
          s3SecretAccessKeyConfigured: prev.s3SecretAccessKeyConfigured || Boolean(formCredentials.s3SecretAccessKey),
          ftpPasswordConfigured: prev.ftpPasswordConfigured || Boolean(formCredentials.ftpPassword),
          encryptionPasswordConfigured: prev.encryptionPasswordConfigured || Boolean(formCredentials.encryptionPassword),
        }));
        setNeedsCredentialReview(false);
        setAllowInsecure(nextAllowInsecure);
        userEditedRef.current = false;
        setHasUserEdited(false);
        clearHistory();
        setConfigPhase('published');
        setDraftTestError(null);
        localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(published.config));
        localStorage.removeItem(cloudApi.CLOUD_STORAGE_LEGACY_STORAGE_KEY);
        localStorage.setItem(cloudApi.CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY, '1');
        showGlobalNotification('success', t('cloudStorage:messages.configSaved'));
      }
      window.dispatchEvent(new CustomEvent('data-governance:cloud-config-changed', { detail: { source: 'cloud-storage-section' } }));
      onConfigChanged?.();

      try {
        const status = await cloudApi.getCredentialStatus({ includeGeneration: true });
        if (savedRevision === formRevisionRef.current) {
          if (status.generation !== undefined && status.generation !== published.generation) {
            handleAccessError({ code: 'E_CLOUD_CONFIG_TARGET_CHANGED' });
            return;
          }
          setCredentialStatus({ ...status, generation: status.generation ?? published.generation });
          setCredentialState('ready');
        }
      } catch (e: unknown) {
        if (savedRevision !== formRevisionRef.current || handleAccessError(e)) return;
        console.warn('Failed to refresh credential status after publish:', e);
      }

      if (savedRevision !== formRevisionRef.current) return;
      await loadHistory(config);
      if (savedRevision !== formRevisionRef.current) return;
      const hasRemoteDataset = await probeRemoteSyncDataset(config);
      if (savedRevision === formRevisionRef.current) {
        setRemoteSyncObjectsPresent(hasRemoteDataset);
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [accessIssue, expected, handleAccessError, clearHistory, loadHistory, buildConfig, buildFormCredentials, encryptionPassword, localizeCloudError, markSecureStoreIssue, probeRemoteSyncDataset, t, onConfigChanged, root, webdavConfig.password, s3Config.secretAccessKey, ftpConfig.password]);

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

  const sameAccount = sameServiceAccount(buildConfig(), savedConfig);
  const canReuseProviderCredential = sameAccount && (provider === 'webdav'
    ? credentialStatus.webdavPasswordConfigured
    : provider === 's3' ? credentialStatus.s3SecretAccessKeyConfigured : credentialStatus.ftpPasswordConfigured);
  const enteredCredential = provider === 'webdav' ? webdavConfig.password
    : provider === 's3' ? s3Config.secretAccessKey : ftpConfig.password;
  const useStoredProviderCredential = canReuseProviderCredential && !enteredCredential.trim();
  const credentialRequired = hasSavedConfig && !sameAccount && !enteredCredential.trim();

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
      if (!webdavConfig.password.trim() && !canReuseProviderCredential) {
        reasons.push(t(credentialRequired ? 'cloudStorage:errors.credentialTargetChanged' : 'cloudStorage:validation.webdavPasswordRequired'));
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
      if (!s3Config.secretAccessKey.trim() && !canReuseProviderCredential) {
        reasons.push(t(credentialRequired ? 'cloudStorage:errors.credentialTargetChanged' : 'cloudStorage:validation.s3SecretKeyRequired'));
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
      if (!ftpConfig.password.trim() && !canReuseProviderCredential) {
        reasons.push(t(credentialRequired ? 'cloudStorage:errors.credentialTargetChanged' : 'cloudStorage:validation.ftpPasswordRequired'));
      }
    }
    return reasons;
  }, [provider, webdavConfig, s3Config, ftpConfig, root, canReuseProviderCredential, credentialRequired, t]);

  const isConfigValid = useCallback(() => !accessIssue && disabledValidationReasons.length === 0, [accessIssue, disabledValidationReasons]);

  const saveConfig = useCallback(async () => {
    if (!isConfigValid()) return;
    const config = buildConfig();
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
  }, [isConfigValid, buildConfig, doSaveConfig]);

  const canTestWithStoredCredentials = useCallback((config: cloudApi.CloudStorageConfig): boolean => (
    savedConfig !== null && useStoredProviderCredential && !encryptionPassword.trim()
    && (config.root ?? '').trim() === (savedConfig.root ?? '').trim()
    && Boolean(config.allowInsecure) === Boolean(savedConfig.allowInsecure)
  ), [savedConfig, useStoredProviderCredential, encryptionPassword]);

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
        await loadHistory(config);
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
  }, [loadHistory, allowInsecure, buildConfig, localizeCloudError, markSecureStoreIssue, probeRemoteSyncDataset, t]);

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
        ...(useStoredProviderCredential ? { useStoredProviderCredential: true } : {}),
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
    useStoredProviderCredential,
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

  const resetForm = useCallback(() => {
    formRevisionRef.current += 1;
    hydratingFormRef.current = true;
    userEditedRef.current = false;
    setHasUserEdited(false);
    setAccessIssue(null);
    setNeedsCredentialReview(false);
    setSecureStoreIssue(null);
    setOpProgress(null);
    setHasStoredFtpConfig(false);
    setProvider('webdav');
    setWebdavConfig({ endpoint: '', username: '', password: '' });
    setS3Config({ endpoint: '', bucket: '', accessKeyId: '', secretAccessKey: '', region: '', pathStyle: false });
    setFtpConfig({ host: '', port: 21, username: '', password: '', useTls: false, endpoint: '' });
    setRoot('deep-student-sync');
    setAllowInsecure(false);
    setEncryptionPassword('');
    setShowEncryptionPwd(false);
    setShowSecretKey(false);
    setShowPassword(false);
    setShowFtpPassword(false);
    setConnectionStatus('unknown');
    setConfigPhase('draft');
    setSavedConfig(null);
    setDraftTestError(null);
    clearHistory();
    setRemoteSyncObjectsPresent(false);
  }, [clearHistory, setOpProgress]);

  const clearConfig = useCallback(async () => {
    if (accessIssue === 'stale' || savingRef.current) return;
    const revision = formRevisionRef.current;
    savingRef.current = true;
    setSaving(true);
    let clearFailed = false;
    try {
      await cloudApi.clearCloudConfigSsot(expected);
    } catch (e: unknown) {
      if (revision !== formRevisionRef.current) return;
      const code = readCloudStorageErrorCode(e);
      if (code === 'E_CLOUD_CONFIG_TARGET_CHANGED' || code === 'E_CLOUD_CONFIG_PUBLICATION_INCOMPLETE'
        || code === 'E_CLOUD_CONFIG_RESTORE_BUSY' || code === 'E_CLOUD_CONFIG_STORAGE' || code?.startsWith('SECURE_STORE_')) {
        showGlobalNotification('error', markSecureStoreIssue(e, 'write') ?? localizeCloudError(e));
        return;
      }
      clearFailed = true;
      console.warn('Failed to clear cloud config backend SSOT:', e);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
    if (revision !== formRevisionRef.current) {
      // A new pairing or edits made while the dialog was closing own the form.
      if (userEditedRef.current) handleAccessError({ code: 'E_CLOUD_CONFIG_TARGET_CHANGED' });
      window.dispatchEvent(new CustomEvent('data-governance:cloud-config-changed', { detail: { source: 'cloud-storage-section' } }));
      onConfigChanged?.();
      return;
    }
    localStorage.removeItem(CONFIG_STORAGE_KEY);
    localStorage.removeItem(cloudApi.CLOUD_STORAGE_LEGACY_STORAGE_KEY);
    localStorage.setItem(cloudApi.CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY, '1');
    resetForm();
    if (!clearFailed) {
      setCredentialState('ready');
      setCredentialStatus({
        webdavPasswordConfigured: false,
        s3SecretAccessKeyConfigured: false,
        ftpPasswordConfigured: false,
        encryptionPasswordConfigured: false,
      });
    }
    showGlobalNotification(
      clearFailed ? 'error' : 'info',
      t(clearFailed ? 'cloudStorage:messages.configClearPartial' : 'cloudStorage:messages.configCleared'),
    );
    window.dispatchEvent(new CustomEvent('data-governance:cloud-config-changed', { detail: { source: 'cloud-storage-section' } }));
    onConfigChanged?.();
  }, [accessIssue, expected, handleAccessError, localizeCloudError, markSecureStoreIssue, resetForm, t, onConfigChanged]);

  const disableEncryption = useCallback(async () => {
    if (accessIssue) return;
    try {
      const status = await cloudApi.clearEncryptionPassword(expected);
      setCredentialStatus(prev => ({ ...status, generation: status.generation ?? prev.generation }));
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
        `${secureMessage ?? t('cloudStorage:encryption.disableFailed')}: ${localizeCloudError(e)}`,
      );
    }
  }, [accessIssue, expected, localizeCloudError, markSecureStoreIssue, t, onConfigChanged]);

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
    // An upload or deletion may finish after a different directory was published.
    const config = savedConfig;
    if (!config || userEditedRef.current || !hasSavedConfig || configPhase !== 'published') return;
    const revision = formRevisionRef.current;
    await loadHistory(config);
    if (revision !== formRevisionRef.current) return;
    const present = await probeRemoteSyncDataset(config);
    if (revision === formRevisionRef.current) setRemoteSyncObjectsPresent(present);
  }, [configPhase, hasSavedConfig, savedConfig, probeRemoteSyncDataset, loadHistory]);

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
    getConfigRevision,
    hasSavedConfig,
    sameAccount,
    hasUserEdited,
    accessIssue,
    handleAccessError,
    needsCredentialReview,
    resetForm,
    draftTestError,
    secureStoreIssue,
    credentialState,
    credentialStatus,
    syncStatus,
    versions,
    historyState,
    historyErrorCode,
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
