import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import {
  DsDialog, DsDialogBody, DsDialogDescription, DsDialogFooter, DsDialogHeader, DsDialogTitle,
} from '@/components/ui/DsDialog';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { Input } from '@/components/ui/shad/Input';
import { Label } from '@/components/ui/shad/Label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/shad/Select';
import type { ModelProfile, VendorConfig } from '@/types';
import type { ModelBatchPatch } from './VendorSettingsContext';
import {
  allowedBulkProtocols, applyModelBatchPatch, conflictsWithImageModel, imageConflicts, modelParameters,
  parameterRanges, parseBulkParameters, type ModelParameter,
} from './bulkModelEdit';

const adapters = [
  'general', 'google', 'anthropic', 'deepseek', 'qwen', 'zhipu', 'doubao',
  'moonshot', 'grok', 'minimax', 'mimo', 'ernie', 'mistral',
];
const capabilities = ['isMultimodal', ...imageConflicts, 'isImageGeneration'] as const;
const choices = ['keep', 'on', 'off'] as const;

interface BulkModelEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  vendor: VendorConfig;
  profiles: readonly ModelProfile[];
  busy?: boolean;
  onApply: (patch: ModelBatchPatch) => Promise<boolean>;
}

export function BulkModelEditDialog(props: BulkModelEditDialogProps) {
  if (!props.open) return null;
  const selection = JSON.stringify([props.vendor.id, ...props.profiles.map(profile => profile.id).sort()]);
  return <EditSession key={selection} {...props} />;
}

function EditSession({ profiles, vendor, onApply, onOpenChange, busy }: BulkModelEditDialogProps) {
  const { t } = useTranslation(['settings', 'common']);
  const id = useId();
  const [changes, setChanges] = useState<ModelBatchPatch>({});
  const [numbers, setNumbers] = useState<Partial<Record<ModelParameter, string>>>({});
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  useEffect(() => () => { pending.current = false; }, []);

  const targets = useMemo(() => profiles.filter(profile =>
    profile.vendorId === vendor.id && !profile.isBuiltin && !profile.isReadOnly,
  ), [profiles, vendor.id]);
  const skipped = profiles.length - targets.length;
  const protocols = useMemo(() => allowedBulkProtocols(vendor, targets, changes.modelAdapter),
    [vendor, targets, changes.modelAdapter]);
  const protocol = 'apiProtocol' in changes ? changes.apiProtocol ?? 'inherit' : 'keep';
  const incompatible = changes.apiProtocol
    ? !protocols.includes(changes.apiProtocol)
    : protocol === 'keep' && changes.modelAdapter && targets.some(profile =>
      profile.apiProtocol && !allowedBulkProtocols(vendor, [profile], changes.modelAdapter).includes(profile.apiProtocol),
    );
  const parsed = parseBulkParameters(numbers);
  const patch = { ...changes, ...parsed.patch };
  const conflicts = targets.filter(profile => conflictsWithImageModel(profile, patch));
  const count = conflicts.length ? 0 : targets.filter(profile => applyModelBatchPatch(profile, patch) !== profile).length;
  const locked = busy || saving;
  const canApply = !locked && !incompatible && parsed.invalid.length === 0 && count > 0;
  const imageOn = changes.isImageGeneration;
  const imageOff = imageConflicts.some(key => changes[key]);

  const update = <K extends keyof ModelBatchPatch>(key: K, value: ModelBatchPatch[K] | 'keep') => {
    setFailed(false);
    setChanges(previous => {
      const next = { ...previous };
      if (value === 'keep') delete next[key];
      else next[key] = value;
      if (value === true && key === 'isImageGeneration') {
        for (const other of imageConflicts) if (next[other]) delete next[other];
      } else if (value === true && imageConflicts.some(other => other === key) && next.isImageGeneration) {
        delete next.isImageGeneration;
      }
      return next;
    });
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canApply || pending.current) return;
    pending.current = true;
    setSaving(true);
    setFailed(false);
    let applied = false;
    try {
      applied = await onApply(patch);
    } catch {
      // Keep the current draft available for retry.
    }
    if (!pending.current) return;
    pending.current = false;
    setSaving(false);
    if (applied) onOpenChange(false);
    else setFailed(true);
  };

  return (
    <DsDialog open onOpenChange={open => { if (!locked) onOpenChange(open); }}
      maxWidth="max-w-xl" aria-labelledby={id + '-title'} showClose={!locked} closeOnOverlay={!locked}>
      <DsDialogHeader className="pt-3 sm:pt-4">
        <DsDialogTitle id={id + '-title'}>{t('settings:bulk_model_edit.title')}</DsDialogTitle>
        <DsDialogDescription className="text-foreground/80">
          {t('settings:bulk_model_edit.summary', { count: profiles.length })}
          {skipped > 0 && ' ' + t('settings:bulk_model_edit.skipped', { count: skipped })}
        </DsDialogDescription>
      </DsDialogHeader>
      <DsDialogBody className="scroll-py-4 py-4">
        <form id={id} onSubmit={submit} aria-busy={locked} noValidate>
          <fieldset disabled={locked} className="min-w-0 space-y-4">
            <div className="space-y-2">
              <h4 className="text-sm font-semibold">{t('settings:api.modal.capabilities.title')}</h4>
              <div className="grid gap-x-3 gap-y-2 sm:grid-cols-3">
                {capabilities.map(key => {
                  const label = t(`settings:bulk_model_edit.capability.${key}`);
                  const forced = key === 'isImageGeneration' ? imageOff : key !== 'isMultimodal' && imageOn;
                  const selected = forced ? 'off' : changes[key] == null ? 'keep' : changes[key] ? 'on' : 'off';
                  return (
                    <div key={key} className="grid min-w-0 grid-cols-[1fr_60%] items-center gap-2 sm:grid-cols-1 sm:gap-1">
                      <span className="text-sm font-medium">{label}</span>
                      <SegmentedControl
                        ariaLabel={label}
                        size="compact"
                        className="w-full !flex-nowrap"
                        itemClassName="!h-8 flex-1 !px-1 !text-sm data-[selected=true]:font-semibold"
                        value={selected}
                        options={choices.map(value => ({
                          value, label: t(`settings:bulk_model_edit.${value}`), disabled: forced && value === 'keep',
                        }))}
                        onValueChange={value => update(key, value === 'keep' ? 'keep' : value === 'on')}
                      />
                    </div>
                  );
                })}
              </div>
              <p role="status" className="text-ui text-foreground/80">
                {imageOff ? t('settings:bulk_model_edit.otherHint') : t('settings:bulk_model_edit.imageHint')}
              </p>
            </div>
            <div className="grid gap-3 border-t border-border/60 pt-4 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={id + '-adapter'}>{t('settings:api.modal.model_adapter')}</Label>
                <Select value={changes.modelAdapter ?? 'keep'} onValueChange={value => { if (value) update('modelAdapter', value); }}>
                  <SelectTrigger id={id + '-adapter'}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="keep">{t('settings:bulk_model_edit.keep')}</SelectItem>
                    {adapters.map(adapter => <SelectItem key={adapter} value={adapter}>
                      {t(`common:api_config_modal.adapter_${adapter}`)}
                    </SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={id + '-protocol'}>{t('settings:api.modal.protocol_label')}</Label>
                <Select value={protocol} onValueChange={value => {
                  if (value) update('apiProtocol', value === 'keep' ? 'keep' : protocols.find(option => option === value));
                }}>
                  <SelectTrigger id={id + '-protocol'} aria-invalid={!!incompatible} aria-describedby={incompatible ? id + '-protocol-error' : undefined}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="keep">{t('settings:bulk_model_edit.keep')}</SelectItem>
                    <SelectItem value="inherit">{t('settings:bulk_model_edit.inherit')}</SelectItem>
                    {incompatible && changes.apiProtocol && <SelectItem disabled value={changes.apiProtocol}>
                      {t(`settings:api.modal.protocols.${changes.apiProtocol}.label`)}
                    </SelectItem>}
                    {protocols.map(option => <SelectItem key={option} value={option}>
                      {t(`settings:api.modal.protocols.${option}.label`)}
                    </SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              {incompatible && <p role="alert" id={id + '-protocol-error'} className="text-ui text-foreground sm:col-span-2">
                {t('settings:bulk_model_edit.incompatible')}
              </p>}
            </div>
            <div className="space-y-2">
              <p className="text-ui text-foreground/80">{t('settings:bulk_model_edit.parameterHint')}</p>
              <div className="grid grid-cols-2 gap-3">
                {modelParameters.map(key => {
                  const invalid = parsed.invalid.includes(key);
                  const [min, max] = parameterRanges[key];
                  const inputId = id + '-' + key;
                  return (
                    <div key={key} className="min-w-0 space-y-1.5">
                      <Label htmlFor={inputId}>{t(`settings:bulk_model_edit.parameter.${key}`)}</Label>
                      <Input id={inputId} inputMode={key === 'temperature' ? 'decimal' : 'numeric'}
                        autoComplete="off" value={numbers[key] ?? ''} placeholder={t('settings:bulk_model_edit.keep')}
                        onFocus={event => event.currentTarget.scrollIntoView?.({ block: 'nearest' })}
                        className="placeholder:text-foreground/70 aria-[invalid=true]:border-destructive"
                        aria-invalid={invalid} aria-describedby={invalid ? inputId + '-error' : undefined}
                        onChange={event => {
                          setFailed(false);
                          setNumbers({ ...numbers, [key]: event.target.value });
                        }}
                      />
                      {invalid && <p role="alert" id={inputId + '-error'} className="text-ui text-foreground">
                        {key === 'temperature'
                          ? t('settings:bulk_model_edit.numberRange', { min, max })
                          : t('settings:bulk_model_edit.integerRange', { min, max })}
                      </p>}
                    </div>
                  );
                })}
              </div>
            </div>
          </fieldset>
        </form>
      </DsDialogBody>
      <DsDialogFooter className="flex-wrap py-3">
        {conflicts.length > 0 && (
          <p role="alert" id={id + '-conflict'} className="max-h-[20dvh] min-w-0 basis-full overflow-y-auto text-ui font-medium text-foreground [overflow-wrap:anywhere]">
            {t('settings:bulk_model_edit.imageConflict', { count: conflicts.length, model: conflicts[0].model })}
          </p>
        )}
        {failed && <p role="alert" className="mr-auto text-ui">{t('settings:bulk_model_edit.failed')}</p>}
        <DsButton disabled={locked} onClick={() => onOpenChange(false)}>{t('common:cancel')}</DsButton>
        <DsButton form={id} type="submit" disabled={!canApply} aria-describedby={conflicts.length ? id + '-conflict' : undefined}
          className="min-w-36 !bg-foreground !text-background tabular-nums hover:!bg-foreground/90">
          {saving ? t('common:saving') : t('settings:bulk_model_edit.apply', { count })}
        </DsButton>
      </DsDialogFooter>
    </DsDialog>
  );
}
