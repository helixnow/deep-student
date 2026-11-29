import React from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Minus } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import type {
  GatewayProbeProtocol,
  GatewayProtocolProbeResult,
} from '@/components/onboarding/byok/endpointProber';
import type { ApiProtocol } from '@/types';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  getAllowedProtocolsForProviderType,
  providerSupportsOpenAiResponses,
} from '@/utils/providerProtocolRegistry';

export type PromptCacheRoutingMode = 'auto' | 'on' | 'off';

export const toPromptCacheRoutingMode = (value?: boolean | null): PromptCacheRoutingMode =>
  value === true ? 'on' : value === false ? 'off' : 'auto';

export const fromPromptCacheRoutingMode = (mode: string): boolean | null =>
  mode === 'on' ? true : mode === 'off' ? false : null;

export const PROBED_GATEWAY_PROTOCOLS: readonly GatewayProbeProtocol[] = [
  'openai_chat_completions',
  'openai_responses',
  'anthropic_messages',
];

export const safeParseOrigin = (url?: string | null): string | null => {
  const trimmed = (url ?? '').trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
};

export const resolveVendorSupportsOpenAIResponses = (args: {
  providerType?: string | null;
  baseUrl?: string | null;
  apiProtocol?: ApiProtocol | null;
  existingSupport?: boolean | null;
  protocolExplicitlySwitched?: boolean;
}): boolean => {
  if (!getAllowedProtocolsForProviderType(args.providerType).includes('openai_responses')) {
    return false;
  }
  if (args.apiProtocol === 'openai_responses') {
    return true;
  }
  // 注册表已确认支持 Responses 的供应商（如 qwen/zhipu/moonshot/mimo/ernie/openrouter/ollama/
  // doubao/minimax/deepseek/grok/mistral/官方 openai），即使默认协议为 chat_completions 或
  // anthropic_messages，也应保留 Responses 可选能力而不误关。
  if (
    providerSupportsOpenAiResponses({
      providerType: args.providerType,
      baseUrl: args.baseUrl,
      supportsOpenAIResponses: false,
    })
  ) {
    return true;
  }
  if (args.protocolExplicitlySwitched) {
    return false;
  }
  return args.existingSupport === true;
};

/**
 * Only overwrite `supportsOpenAIResponses` when the probe is conclusive
 * (`supported === true` or `reason === 'not_supported'`). Inconclusive states
 * (`auth_required`, `timeout`, `network_error`) preserve the existing setting.
 */
export const resolveNextSupportsOpenAIResponsesFromProbe = (
  result: GatewayProtocolProbeResult,
  existingSupport?: boolean | null,
): boolean | undefined => {
  const responsesProbe = result.protocols.openai_responses;
  if (responsesProbe.supported) {
    return true;
  }
  if (responsesProbe.reason === 'not_supported') {
    return false;
  }
  return existingSupport ?? undefined;
};

type TranslateLike = (key: string, options?: { defaultValue?: string }) => string;

export const localizeProtocolProbeError = (error: unknown, t: TranslateLike): string => {
  const message = getErrorMessage(error);
  if (message === 'Invalid base URL') {
    return t('settings:vendor_modal.detect_protocols_error_invalid_url', {
      defaultValue: 'Invalid base URL',
    });
  }
  if (message === 'Unsupported base URL protocol') {
    return t('settings:vendor_modal.detect_protocols_error_unsupported_protocol', {
      defaultValue: 'Base URL must start with http:// or https://',
    });
  }
  if (message === 'Base URL is empty') {
    return t('settings:vendor_modal.validation_base_url', {
      defaultValue: 'Base URL is required',
    });
  }
  return message;
};

interface GatewayProtocolProbeStatusRowProps {
  result: GatewayProtocolProbeResult;
  selectedProtocol?: ApiProtocol | null;
  allowedProtocols: readonly ApiProtocol[];
  onSelectProtocol: (protocol: GatewayProbeProtocol) => void;
  className?: string;
}

export const GatewayProtocolProbeStatusRow: React.FC<GatewayProtocolProbeStatusRowProps> = ({
  result,
  selectedProtocol,
  allowedProtocols,
  onSelectProtocol,
  className,
}) => {
  const { t } = useTranslation(['settings']);
  const hasAnySelectable = PROBED_GATEWAY_PROTOCOLS.some(
    (proto) => result.protocols[proto].supported && allowedProtocols.includes(proto),
  );
  const hasAuthRequired = PROBED_GATEWAY_PROTOCOLS.some(
    (proto) => allowedProtocols.includes(proto) && result.protocols[proto].reason === 'auth_required',
  );

  return (
    <div
      className={cn('space-y-1.5 text-xs', className)}
      data-testid="gateway-protocol-probe-status"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {PROBED_GATEWAY_PROTOCOLS.map((proto) => {
          const item = result.protocols[proto];
          const shortLabel = t(`settings:vendor_modal.detect_protocols_short.${proto}`, {
            defaultValue:
              proto === 'openai_chat_completions'
                ? 'OpenAI Chat'
                : proto === 'openai_responses'
                  ? 'OpenAI Responses'
                  : 'Anthropic Messages',
          });
          const isActive = selectedProtocol === proto;
          const isSelectable = item.supported && allowedProtocols.includes(proto);
          if (isSelectable) {
            return (
              <DsButton
                key={proto}
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onSelectProtocol(proto)}
                className={cn(
                  'gap-1 px-2 text-xs',
                  isActive && 'bg-primary/10 text-primary',
                )}
                aria-pressed={isActive}
              >
                <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                <span>{shortLabel}</span>
              </DsButton>
            );
          }
          return (
            <span
              key={proto}
              className="inline-flex items-center gap-1 px-2 py-1 text-muted-foreground"
            >
              <Minus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{shortLabel}</span>
            </span>
          );
        })}
      </div>
      {!hasAnySelectable && (
        <p
          className="text-xs text-muted-foreground"
          data-testid="gateway-protocol-probe-empty-hint"
        >
          {hasAuthRequired
            ? t('settings:vendor_modal.detect_protocols_auth_required_hint', {
                defaultValue:
                  'Authentication required — enter a valid API key to detect supported protocols.',
              })
            : t('settings:vendor_modal.detect_protocols_unreachable_hint', {
                defaultValue: 'Could not reach this endpoint or detect any supported protocol.',
              })}
        </p>
      )}
    </div>
  );
};
