import { useId, useRef, type Ref, type Dispatch, type SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import { Input, type InputProps } from '@/components/ui/shad/Input';
import type { McpPolicyModalState, McpPolicyNumber } from './types';

type McpPolicyInputProps = Omit<InputProps, 'id'> & {
  label: string;
  labelClassName: string;
  inputRef?: Ref<HTMLInputElement>;
  error?: string;
};

export function McpPolicyInput({ label, labelClassName, inputRef, error, ...input }: McpPolicyInputProps) {
  const id = useId();
  return (
    <>
      <label htmlFor={id} className={labelClassName}>{label}</label>
      <Input id={id} ref={inputRef} aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined} {...input} />
      {error && <p role="alert" id={`${id}-error`} className="text-xs text-destructive">{error}</p>}
    </>
  );
}

// Keep incomplete input editable. Number inputs support scientific notation,
// so parse the entire value instead of silently saving a truncated prefix.
type SetPolicy = Dispatch<SetStateAction<McpPolicyModalState>>;

function usePolicyNumber(
  policy: McpPolicyModalState, setPolicy: SetPolicy, field: McpPolicyNumber, min: number, t: TFunction,
) {
  const ref = useRef<HTMLInputElement>(null);
  // Both layouts edit this same draft, including incomplete input and its error.
  const { raw, touched } = policy.numberFields?.[field] ?? { raw: String(policy[field]), touched: false };
  const update = (text: string, showError: boolean) => setPolicy(prev => ({
    ...prev,
    numberFields: { ...prev.numberFields, [field]: { raw: text, touched: showError } },
  }));
  const value = Number(raw);
  const valid = raw.trim() !== '' && Number.isSafeInteger(value) && value >= min;
  const input: Omit<McpPolicyInputProps, 'label' | 'labelClassName'> = {
    inputRef: ref,
    type: 'number',
    min,
    required: true,
    value: raw,
    onChange: (event) => update(event.target.value, touched),
    onBlur: () => update(valid ? String(value) : raw, true),
    error: touched && !valid ? t('settings:mcp_policy.invalid_integer', { min }) : undefined,
  };
  return { input, value, validate: () => {
    if (valid) return true;
    update(raw, true);
    ref.current?.focus();
    return false;
  } };
}

export function useMcpPolicyNumbers(policy: McpPolicyModalState, setPolicy: SetPolicy, t: TFunction) {
  const timeoutMs = usePolicyNumber(policy, setPolicy, 'timeoutMs', 1000, t);
  const rateLimit = usePolicyNumber(policy, setPolicy, 'rateLimit', 1, t);
  const cacheMax = usePolicyNumber(policy, setPolicy, 'cacheMax', 0, t);
  const cacheTtlMs = usePolicyNumber(policy, setPolicy, 'cacheTtlMs', 0, t);
  return {
    timeoutMs: timeoutMs.input,
    rateLimit: rateLimit.input,
    cacheMax: cacheMax.input,
    cacheTtlMs: cacheTtlMs.input,
    read() {
      if (![timeoutMs, rateLimit, cacheMax, cacheTtlMs].every(field => field.validate())) return null;
      return {
        timeoutMs: timeoutMs.value,
        rateLimit: rateLimit.value,
        cacheMax: cacheMax.value,
        cacheTtlMs: cacheTtlMs.value,
      };
    },
  };
}
