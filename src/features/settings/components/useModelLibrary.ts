import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { dispatchTypedEvent } from '@/events';
import type { ModelAssignments, ModelProfile, VendorConfig } from '@/types';
import { ConfigEditConflict, getModelProfiles, getVendorConfigs } from '@/utils/configApi';
import { getErrorMessage } from '@/utils/errorUtils';
import { allowedBulkProtocols, applyModelBatchPatch, conflictsWithImageModel } from './bulkModelEdit';
import type { UseSettingsVendorStateDeps } from './hookDepsTypes';
import { importedModelProfile } from './importedModelProfile';
import { isModelProfileEnabled } from './modelConverters';
import { planModelFavorites } from './modelFavorites';
import { readAssignments, runAssignmentWrite } from './settingsModelAssignments';
import type { ModelBatchPatch, ModelLibraryActions, ModelRemoval } from './VendorSettingsContext';
import type { VendorModelAddPayload } from './vendorModelService';

type Change = {
  additions?: VendorModelAddPayload[];
  removal?: ModelRemoval;
  edit?: { ids: string[]; patch: ModelBatchPatch };
};

function backupCount(vendor: VendorConfig | null) {
  return vendor?.apiKeys?.filter(key => key.trim()).length ?? 0;
}

function referencedSlots(assignments: ModelAssignments, ids: Set<string>) {
  return (Object.keys(assignments) as (keyof ModelAssignments)[]).filter(
    (key): key is Exclude<keyof ModelAssignments, 'translation_display_mode'> =>
      key !== 'translation_display_mode' && ids.has(assignments[key] ?? ''),
  );
}

function updateProfile(vendor: VendorConfig, original: ModelProfile, profile: ModelProfile, patch: ModelBatchPatch) {
  if (original.model !== profile.model || original.vendorId !== profile.vendorId) throw new ConfigEditConflict();
  const { enabled, isFavorite, ...attributes } = patch;
  if (conflictsWithImageModel(profile, attributes)) throw new ConfigEditConflict();
  let next = applyModelBatchPatch(profile, attributes);
  if (isFavorite !== undefined && isFavorite !== Boolean(profile.isFavorite)) next = { ...next, isFavorite };
  if (enabled !== undefined && (enabled !== isModelProfileEnabled(profile) || (!enabled && profile.status !== 'disabled'))) {
    next = { ...next, enabled, status: enabled ? 'enabled' : 'disabled' };
  }
  if (next === profile) return profile;
  if ((patch.modelAdapter || patch.apiProtocol) && next.apiProtocol &&
      !allowedBulkProtocols(vendor, [profile], next.modelAdapter).includes(next.apiProtocol)) {
    throw new ConfigEditConflict();
  }
  // Keep concurrent changes outside the patch, including provider-specific
  // fields. A conflicting edit to a field we will replace needs a fresh choice.
  for (const key of Object.keys(next) as (keyof ModelProfile)[]) {
    if (next[key] !== profile[key] && original[key] !== profile[key]) throw new ConfigEditConflict();
  }
  return next;
}

export function useModelLibrary(
  deps: UseSettingsVendorStateDeps,
  vendor: VendorConfig | null,
  profiles: ModelProfile[],
  importRequest: number,
  autoAssign: () => Promise<void>,
) {
  const { persistModelProfiles, persistAssignments, modelAssignments, t } = deps;
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  // Two different credentials may have identical masked readbacks.
  const primary = Boolean(vendor?.apiKey?.trim());
  const backups = backupCount(vendor);
  const connection = useMemo(() => ({ id: vendor?.id, baseUrl: vendor?.baseUrl, importRequest, primary, backups }),
    [vendor?.id, vendor?.baseUrl, importRequest, primary, backups]);
  const current = useRef<{ connection: typeof connection; deps: UseSettingsVendorStateDeps } | null>(null);
  useLayoutEffect(() => {
    current.current = { connection, deps };
    return () => { current.current = null; };
  });

  const prepareRemoval = (profileIds: string[]): ModelRemoval => {
    const selected = new Set(profileIds);
    const ids = profiles.filter(row => selected.has(row.id) && !row.isBuiltin && !row.isReadOnly).map(row => row.id);
    return { originals: profiles, profileIds: ids, skipped: selected.size - ids.length, slots: referencedSlots(modelAssignments, new Set(ids)) };
  };

  const commit = async ({ additions = [], removal, edit }: Change) => {
    if (writing.current || !vendor) throw new ConfigEditConflict();
    writing.current = true;
    setBusy(true);
    try {
      return await runAssignmentWrite(async () => {
        const active = current.current;
        if (active?.connection !== connection) throw new ConfigEditConflict();
        const host = typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
        const [accounts, base] = host
          ? await Promise.all([getVendorConfigs(), getModelProfiles()])
          : [active.deps.vendors, active.deps.modelProfiles];
        const account = accounts.find(row => row.id === vendor.id);
        if (!account || account.baseUrl !== vendor.baseUrl || account.providerType !== vendor.providerType ||
            account.authMode !== vendor.authMode || Boolean(account.noApiKey) !== Boolean(vendor.noApiKey) ||
            Boolean(account.apiKey?.trim()) !== primary || backupCount(account) !== backups) {
          throw new ConfigEditConflict();
        }
        const deleting = new Set(removal?.profileIds);
        const affected = new Set(deleting);
        const expected = new Map((removal?.originals ?? profiles).map(row => [row.id, row]));
        const editing = new Set(edit?.ids.filter(id => expected.has(id)));
        const favorites = edit?.patch.isFavorite ? planModelFavorites(base, editing, vendor.id) : null;
        const skipped = favorites?.skipped ?? 0;
        const requested = new Set(additions.map(entry => entry.modelId.trim().toLowerCase()));
        const models = new Set<string>();
        const next: ModelProfile[] = [];
        let count = 0;
        for (const row of base) {
          if (row.vendorId !== vendor.id) {
            next.push(row);
            continue;
          }
          if (deleting.has(row.id)) {
            if (row.isBuiltin || row.isReadOnly || JSON.stringify(expected.get(row.id)) !== JSON.stringify(row)) {
              throw new ConfigEditConflict();
            }
            count++;
            continue;
          }
          const model = row.model.trim().toLowerCase();
          // If another window just added this model, skipping it would commit
          // only the deletion half of a confirmed import.
          if (requested.has(model) && expected.get(row.id)?.model.trim().toLowerCase() !== model) {
            throw new ConfigEditConflict();
          }
          models.add(model);
          let updated = row;
          if (edit && editing.delete(row.id)) {
            const patch = favorites && !favorites.add.has(row.id) ? { ...edit.patch, isFavorite: undefined } : edit.patch;
            updated = updateProfile(account, expected.get(row.id)!, row, patch);
            if (updated !== row) count++;
            if (isModelProfileEnabled(row) && !isModelProfileEnabled(updated)) affected.add(row.id);
          }
          next.push(updated);
        }
        if (editing.size || (removal && count !== deleting.size)) throw new ConfigEditConflict();
        for (const entry of additions) {
          const modelId = entry.modelId.trim();
          const key = modelId.toLowerCase();
          if (!key || models.has(key)) continue;
          models.add(key);
          next.push(importedModelProfile(account, { ...entry, modelId }));
          count++;
        }
        if (!count) return { count, skipped };

        const assignments = affected.size ? await readAssignments(active.deps.modelAssignments) : active.deps.modelAssignments;
        const slots = referencedSlots(assignments, affected);
        if (removal && (slots.length !== removal.slots.length || slots.some(slot => !removal.slots.includes(slot)))) {
          throw new ConfigEditConflict();
        }
        if (current.current?.connection !== connection) throw new ConfigEditConflict();

        if (host) {
          // Passing the read base lets the host merge concurrent edits and clear
          // deleted/disabled profile references in the same database transaction.
          await persistModelProfiles(next, base);
          if (affected.size) dispatchTypedEvent('model_assignments_changed');
        } else {
          const cleared = { ...assignments };
          for (const slot of slots) cleared[slot] = null;
          if (slots.length) await persistAssignments(cleared);
          try {
            await persistModelProfiles(next);
          } catch (error) {
            if (slots.length) {
              const restored = { ...(current.current?.deps.modelAssignments ?? assignments) };
              for (const slot of slots) restored[slot] ??= assignments[slot];
              await persistAssignments(restored);
            }
            throw error;
          }
        }
        if (!deleting.size && (additions.length || edit?.patch.enabled)) void autoAssign();
        return { count, skipped };
      });
    } catch (error) {
      if (error instanceof ConfigEditConflict) {
        void deps.refreshProfiles?.();
        throw new Error(t('settings:api.config_conflict'));
      }
      throw error;
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };

  const submit = async (change: Change) => {
    if (writing.current) return false;
    try {
      const { count, skipped } = await commit(change);
      if (skipped) {
        showGlobalNotification('warning', count
          ? t('settings:model_library.favorite_partial', { count, skipped })
          : t('settings:model_library.favorite_conflict'));
      } else if (count) {
        showGlobalNotification('success', t(change.removal
          ? 'settings:model_library.deleted' : 'settings:model_library.updated', { count }));
      }
      return count > 0;
    } catch (error) {
      showGlobalNotification('error', t('settings:notifications.model_save_failed', { error: getErrorMessage(error) }));
      return false;
    }
  };

  const modelLibrary: ModelLibraryActions = {
    profiles, importRequest, prepareRemoval,
    update: (ids, patch) => submit({ edit: { ids, patch } }),
    remove: removal => submit({ removal }),
    sync: async (additions, removal) => { await commit({ additions, removal }); },
  };
  return { modelLibrary, busy };
}
