import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type ExcelJS from 'exceljs';
import { Calculator, Check, CircleNotch, X } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { editWorkbook, workbookCellInput, WorkbookEditError, type WorkbookEdit } from './workbookEdit';
import { point } from './workbookEditXml';
import type { OfficePackageEdit } from './officePackageEdit';

type Result = Awaited<ReturnType<typeof editWorkbook>>;
interface Props {
  session: OfficePackageEdit;
  source: string;
  workbook: ExcelJS.Workbook;
  sheet: ExcelJS.Worksheet;
  address?: string;
  onPreview: (next: string) => Promise<void>;
}

export function WorkbookFormulaBar({ session, source, workbook, sheet, address, onPreview }: Props) {
  const { t } = useTranslation('learningHub');
  const [draft, setDraft] = useState<WorkbookEdit>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [result, setResult] = useState<Result>();
  const pending = useRef<Promise<string>>();
  const controller = useRef<AbortController>();
  const { onChange } = session;
  useEffect(() => () => controller.current?.abort(), []);
  const target = draft?.address ?? address;
  const pos = target && point(target);
  const original = pos ? workbookCellInput((draft ? workbook.getWorksheet(draft.sheet) : sheet)?.findCell(pos.row, pos.col)) : '';
  const field = draft?.input ?? original;

  // Enter, Save and a tab-close request can all refer to the same input.
  const prepare = (edit?: WorkbookEdit, savingImmediately = false) => {
    if (pending.current) return pending.current;
    const abort = new AbortController();
    controller.current = abort;
    setFailure('');
    setBusy(true);
    pending.current = editWorkbook(result?.base64Content ?? source, edit ? [edit] : [], workbook, abort.signal)
      .then(async next => {
        abort.signal.throwIfAborted();
        await onPreview(next.base64Content);
        abort.signal.throwIfAborted();
        setResult(next);
        setDraft(undefined);
        if (savingImmediately && next.unresolved) {
          showGlobalNotification('warning', t('officeEditor.partialCalc',
            { count: next.calculated, remaining: next.unresolved }));
        }
        return next.base64Content;
      })
      .catch(reason => {
        if (abort.signal.aborted) throw reason;
        const message = reason instanceof WorkbookEditError ? t('officeEditor.cellError.' + reason.code) : t('officeEditor.calcFailed');
        setFailure(message);
        throw new Error(message);
      }).finally(() => {
        pending.current = undefined;
        setBusy(false);
      });
    return pending.current;
  };

  const update = (edit?: WorkbookEdit) => {
    setFailure('');
    setDraft(edit);
    onChange(edit ? () => prepare(edit, true) : result ? async () => result.base64Content : undefined);
  };
  const calculate = () => {
    if (busy || session.saving) return;
    const task = prepare(draft);
    const last = draft;
    onChange(() => task);
    void task.catch(() => {
      if (!controller.current?.signal.aborted) {
        onChange(last ? () => prepare(last, true) : result ? async () => result.base64Content : undefined);
      }
    });
  };
  const apply = draft ? t('officeEditor.applyCell') : t('officeEditor.recalculate');
  const status = result && !draft && !failure && !busy ? t(result.unresolved ? 'officeEditor.partialCalc' : 'officeEditor.calculated',
    { count: result.calculated, remaining: result.unresolved }) : '';
  return (
    <div className="shrink-0 border-b border-border/50 bg-background px-2 py-1">
      <div className="flex min-w-0 items-center gap-1">
        <span className="min-w-9 max-w-[28%] truncate text-center text-xs tabular-nums text-muted-foreground">
          {draft && draft.sheet !== sheet.name ? draft.sheet + '!' : ''}{target ?? 'fx'}
        </span>
        <input className="min-w-0 flex-1 rounded border border-border/60 bg-transparent px-2 py-1 text-sm outline-none focus:border-primary max-md:min-h-10 max-md:text-base"
          aria-label={t('officeEditor.cellInput')} placeholder={target ? t('officeEditor.cellHint') : t('officeEditor.chooseCell')}
          disabled={!target || busy || session.saving} value={field}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter') { event.preventDefault(); calculate(); }
            if (event.key === 'Escape') { event.preventDefault(); update(); }
          }}
          onChange={e => {
            if (!target) return;
            const input = e.currentTarget.value;
            update(input === original ? undefined : { sheet: draft?.sheet ?? sheet.name, address: target, input });
          }} />
        {draft && <DsButton variant="ghost" size="icon" iconOnly className="shrink-0 max-md:min-h-11 max-md:min-w-11"
          title={t('officeEditor.revertCell')} aria-label={t('officeEditor.revertCell')}
          disabled={busy || session.saving} onClick={() => update()}><X size={17} /></DsButton>}
        <DsButton variant="ghost" size="icon" iconOnly className="shrink-0 max-md:min-h-11 max-md:min-w-11"
          title={apply} aria-label={apply} disabled={busy || session.saving} onClick={calculate}>
          {busy ? <CircleNotch className="animate-spin" size={18} /> : draft ? <Check size={18} /> : <Calculator size={18} />}
        </DsButton>
      </div>
      {failure ? <p role="alert" className="text-xs text-destructive">{failure}</p> :
        <p role="status" className={result?.unresolved && !busy ? 'text-xs text-muted-foreground' : 'sr-only'}>
          {busy ? t('officeEditor.calculating') : status}
        </p>}
    </div>
  );
}
