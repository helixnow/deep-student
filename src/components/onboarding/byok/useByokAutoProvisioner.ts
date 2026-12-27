import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ByokProbeError, probeByokEndpoint } from './endpointProber';
import { detectByokProvider, sanitizeRawApiKey } from './keyDetector';
import { ByokProviderChangedError, provisionByokSlots } from './slotProvisioner';
import type {
  ByokAutoProvisionSummary,
  ByokErrorInfo,
  ByokPresetId,
  ByokProvisionerState,
  KeyDetectionResult,
} from './types';
import { provisionByokVectorProfile } from './vectorProfileProvisioner';

export interface UseByokAutoProvisionerOptions {
  fetcher?: typeof fetch;
  /** Display context: 'onboarding' hides raw HTTP status codes from first-time learners */
  mode?: 'onboarding' | 'settings';
  /** Auto-trigger probing 250ms after pasting a plausible unambiguous key */
  autoProbeOnPaste?: boolean;
  debounceMs?: number;
  onProvisioned?: (summary: ByokAutoProvisionSummary) => void;
}

export interface UseByokAutoProvisionerReturn {
  state: ByokProvisionerState;
  rawApiKey: string;
  customBaseUrl: string;
  selectedPresetId: ByokPresetId | null;
  detection: KeyDetectionResult;
  summary: ByokAutoProvisionSummary | null;
  error: ByokErrorInfo | null;
  isBusy: boolean;
  setRawApiKey: (nextKey: string) => void;
  handlePasteApiKey: (pastedText: string) => void;
  setCustomBaseUrl: (nextUrl: string) => void;
  setSelectedPresetId: (presetId: ByokPresetId | null) => void;
  submitProvision: (overrideKey?: string) => Promise<ByokAutoProvisionSummary | null>;
  cancelProbe: () => void;
  reset: () => void;
}

const DEFAULT_DEBOUNCE_MS = 250;

interface SetupFailure extends Omit<ByokErrorInfo, 'message'> {
  detail?: 'providerChanged' | 'vendorSaved' | 'profilesSaved';
}

export function useByokAutoProvisioner(
  options: UseByokAutoProvisionerOptions = {},
): UseByokAutoProvisionerReturn {
  const { t } = useTranslation('onboarding');
  const {
    fetcher,
    mode = 'settings',
    autoProbeOnPaste = false,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    onProvisioned,
  } = options;

  const [state, setState] = useState<ByokProvisionerState>('idle');
  const [rawApiKey, setRawApiKeyState] = useState('');
  const [customBaseUrl, setCustomBaseUrlState] = useState('');
  const [selectedPresetId, setSelectedPresetIdState] = useState<ByokPresetId | null>(null);
  const [summary, setSummary] = useState<ByokAutoProvisionSummary | null>(null);
  const [failure, setFailure] = useState<SetupFailure | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const pasteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const partial = useRef<{ vendorId: string; stage: 'vendor' | 'profiles' } | null>(null);
  const onProvisionedRef = useRef(onProvisioned);
  onProvisionedRef.current = onProvisioned;

  const clearPasteTimer = useCallback(() => {
    if (pasteTimerRef.current) {
      clearTimeout(pasteTimerRef.current);
      pasteTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearPasteTimer();
      abortRef.current?.abort();
    };
  }, [clearPasteTimer]);

  const detection = useMemo(
    () =>
      detectByokProvider({
        rawApiKey,
        customBaseUrl,
        selectedPresetId,
      }),
    [rawApiKey, customBaseUrl, selectedPresetId],
  );

  // Keep display language out of request callbacks, including debounced pastes.
  const error = useMemo<ByokErrorInfo | null>(() => {
    if (!failure) return null;
    const { code, httpStatus, detail } = failure;
    const key = detail ?? (code === 'auth_failed' && mode === 'onboarding' ? 'keyRejected' : code);
    return { code, httpStatus, message: t(`setup.errors.${key}`, { status: httpStatus }) };
  }, [failure, mode, t]);

  const submitProvision = useCallback(
    async (overrideKey?: string): Promise<ByokAutoProvisionSummary | null> => {
      clearPasteTimer();
      if (abortRef.current && !abortRef.current.signal.aborted) return null;

      const activeDetection =
        overrideKey !== undefined
          ? detectByokProvider({
              rawApiKey: overrideKey,
              customBaseUrl,
              selectedPresetId,
            })
          : detection;

      if (activeDetection.sanitizedApiKey !== detection.sanitizedApiKey) partial.current = null;
      if (!activeDetection.sanitizedApiKey) {
        setFailure({ code: 'empty_key' });
        setState('error');
        return null;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      setFailure(null);
      setSummary(null);
      setState('probing');

      try {
        const probeResult = await probeByokEndpoint(activeDetection, {
          fetcher,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return null;

        setState('provisioning');

        const slotResult = await provisionByokSlots(
          probeResult,
          activeDetection.sanitizedApiKey,
          {
            signal: controller.signal,
            resumeVendorId: partial.current?.vendorId,
            onSaved: (vendorId, stage) => {
              if (!controller.signal.aborted) partial.current = { vendorId, stage };
            },
          },
        );
        if (controller.signal.aborted) return null;

        const vectorResult = await provisionByokVectorProfile({
          embeddingResult: probeResult.embeddingResult,
          embeddingConfigId: slotResult.embeddingConfigId,
        });
        if (controller.signal.aborted) return null;

        const totalDiscoveredCount =
          probeResult.chatModels.length +
          probeResult.embeddingCandidates.length +
          probeResult.rerankCandidates.length;

        const finalSummary: ByokAutoProvisionSummary = {
          status: vectorResult.status,
          preset: probeResult.resolvedPreset,
          baseUrl: probeResult.resolvedBaseUrl,
          probedModelCount: totalDiscoveredCount,
          enabledModelCount: slotResult.enabledModelProfiles.length,
          assignedSlotCount: slotResult.assignedSlotCount,
          slots: slotResult.slots,
          dimension: vectorResult.dimension,
          keptExistingDefaultDimension: vectorResult.keptExistingDefaultDimension,
          latencyMs: probeResult.latencyMs,
        };

        partial.current = null;
        setSummary(finalSummary);
        setState(vectorResult.status);
        onProvisionedRef.current?.(finalSummary);
        return finalSummary;
      } catch (err) {
        if (controller.signal.aborted) return null;
        if (err instanceof ByokProviderChangedError) {
          partial.current = null;
          setRawApiKeyState('');
          setFailure({ code: 'probe_failed', detail: 'providerChanged' });
        } else if (partial.current) {
          setFailure({
            code: 'probe_failed',
            detail: partial.current.stage === 'vendor' ? 'vendorSaved' : 'profilesSaved',
          });
        } else if (err instanceof ByokProbeError && err.code === 'auth_failed') {
          setFailure({ code: err.code, httpStatus: err.httpStatus ?? 401 });
        } else {
          setFailure({ code: err instanceof ByokProbeError ? err.code : 'probe_failed' });
        }
        setState('error');
        return null;
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [clearPasteTimer, customBaseUrl, detection, fetcher, selectedPresetId],
  );

  const setRawApiKey = useCallback(
    (nextKey: string) => {
      clearPasteTimer();
      if (sanitizeRawApiKey(nextKey) !== detection.sanitizedApiKey) partial.current = null;
      abortRef.current?.abort();
      setSummary(null);
      setRawApiKeyState(nextKey);
      setFailure(null);
      setState(nextKey.trim() ? 'detecting' : 'idle');
    },
    [clearPasteTimer, detection.sanitizedApiKey],
  );

  const handlePasteApiKey = useCallback(
    (pastedText: string) => {
      setRawApiKey(pastedText);

      const nextDetection = detectByokProvider({
        rawApiKey: pastedText,
        customBaseUrl,
        selectedPresetId,
      });

      if (!nextDetection.sanitizedApiKey) {
        setState('idle');
        return;
      }

      if (
        autoProbeOnPaste &&
        nextDetection.sanitizedApiKey.length >= 20 &&
        !nextDetection.isAmbiguous
      ) {
        pasteTimerRef.current = setTimeout(() => {
          pasteTimerRef.current = null;
          void submitProvision(pastedText);
        }, debounceMs);
      }
    },
    [autoProbeOnPaste, customBaseUrl, debounceMs, selectedPresetId, setRawApiKey, submitProvision],
  );

  const setCustomBaseUrl = useCallback(
    (nextUrl: string) => {
      clearPasteTimer();
      if (nextUrl.trim() !== customBaseUrl.trim()) partial.current = null;
      abortRef.current?.abort();
      setSummary(null);
      setCustomBaseUrlState(nextUrl);
      setFailure(null);
      if (rawApiKey.trim()) {
        setState('detecting');
      }
    },
    [clearPasteTimer, customBaseUrl, rawApiKey],
  );

  const setSelectedPresetId = useCallback(
    (presetId: ByokPresetId | null) => {
      clearPasteTimer();
      if (presetId !== selectedPresetId) partial.current = null;
      abortRef.current?.abort();
      setSummary(null);
      setSelectedPresetIdState(presetId);
      setFailure(null);
      if (rawApiKey.trim()) {
        setState('detecting');
      }
    },
    [clearPasteTimer, rawApiKey, selectedPresetId],
  );

  const cancelProbe = useCallback(() => {
    clearPasteTimer();
    abortRef.current?.abort();
    setState((current) => current === 'probing' || current === 'detecting' ? 'idle' : current);
  }, [clearPasteTimer]);

  const reset = useCallback(() => {
    partial.current = null;
    clearPasteTimer();
    abortRef.current?.abort();
    setRawApiKeyState('');
    setCustomBaseUrlState('');
    setSelectedPresetIdState(null);
    setSummary(null);
    setFailure(null);
    setState('idle');
  }, [clearPasteTimer]);

  const isBusy = state === 'probing' || state === 'provisioning';

  return {
    state,
    rawApiKey,
    customBaseUrl,
    selectedPresetId,
    detection,
    summary,
    error,
    isBusy,
    setRawApiKey,
    handlePasteApiKey,
    setCustomBaseUrl,
    setSelectedPresetId,
    submitProvision,
    cancelProbe,
    reset,
  };
}
