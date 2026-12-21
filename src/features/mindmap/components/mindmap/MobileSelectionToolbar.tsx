import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowBendDownRight, BracketsCurly, Check, X } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { useMindMapStore } from '../../store';
import { resolveSiblingRangeForSummary } from '../../utils/summaryBraces';
import './MobileSelectionToolbar.css';

/** 触屏多选时由画布挂载。选目标时保留原选区，目标命中和移动由画布处理。 */
export const MobileSelectionToolbar = memo(function MobileSelectionToolbar() {
  const { t } = useTranslation('mindmap');
  const selection = useMindMapStore(s => s.selection);
  const root = useMindMapStore(s => s.document.root);
  const viewRootId = useMindMapStore(s => s.viewRootId);
  const summaries = useMindMapStore(s => s.document.summaries);
  const addSummaryBrace = useMindMapStore(s => s.addSummaryBrace);
  const choosingTarget = useMindMapStore(s => s.touchMoveTargetPending);
  const invalidTarget = useMindMapStore(s => s.touchMoveTargetInvalid);
  const setChoosingTarget = useMindMapStore(s => s.setTouchMoveTargetPending);
  const setMultiSelect = useMindMapStore(s => s.setTouchMultiSelectMode);

  const canMove = selection.length > 0 && !selection.includes(root.id)
    && !(viewRootId && selection.includes(viewRootId));
  const range = useMemo(() => {
    if (choosingTarget || selection.length < 2) return null;
    const result = resolveSiblingRangeForSummary(root, selection);
    // 归纳 API 允许跨度区间，点选时不能把中间未选中的节点一并纳入。
    return result?.coveredChildIds.length === selection.length ? result : null;
  }, [choosingTarget, root, selection]);
  const summarized = !!range && summaries?.some(item =>
    item.parentId === range.parentId && item.startChildId === range.startChildId
    && item.endChildId === range.endChildId,
  );

  return (
    <div
      className="mm-mobile-node-toolbar mm-mobile-selection-toolbar"
      data-testid="mm-mobile-selection-toolbar"
      role="toolbar"
      aria-label={t('canvas.touchActions')}
    >
      <div className="mm-mobile-toolbar-row">
        <div className="mm-selection-status" role="status" aria-atomic="true">
          <strong>{t('style.selectedCount', { count: selection.length })}</strong>
          {choosingTarget ? (
            <span className={invalidTarget ? 'mm-selection-error' : 'mm-selection-target'}>
              {invalidTarget ? t('touchEdit.invalidTarget') : t('touchEdit.moveHint')}
            </span>
          ) : selection.length < 2 && (
            <span>{t('touchEdit.selectHint')}</span>
          )}
        </div>
        {choosingTarget ? (
          <DsButton
            variant="ghost"
            className="mm-mobile-toolbar-btn"
            data-testid="mm-mobile-selection-cancel-move"
            onClick={() => setChoosingTarget(false)}
          >
            <X size={18} aria-hidden="true" />
            <span>{t('touchEdit.cancelMove')}</span>
          </DsButton>
        ) : (
          <>
            {range && (
              <DsButton
                variant="ghost"
                className="mm-mobile-toolbar-btn"
                data-testid="mm-mobile-selection-summary"
                disabled={summarized}
                onClick={() => addSummaryBrace(selection)}
              >
                {summarized ? <Check size={18} aria-hidden="true" /> : <BracketsCurly size={18} aria-hidden="true" />}
                <span>{summarized ? t('touchEdit.summarized') : t('touchEdit.summarize')}</span>
              </DsButton>
            )}
            <DsButton
              variant="ghost"
              className="mm-mobile-toolbar-btn"
              data-testid="mm-mobile-selection-move"
              disabled={!canMove}
              onClick={() => setChoosingTarget(true)}
            >
              <ArrowBendDownRight size={18} aria-hidden="true" />
              <span>{t('touchEdit.moveTo')}</span>
            </DsButton>
            <DsButton
              variant="ghost"
              className="mm-mobile-toolbar-btn"
              data-testid="mm-mobile-selection-exit"
              onClick={() => setMultiSelect(false)}
            >
              <X size={18} aria-hidden="true" />
              <span>{t('touchEdit.exitMultiSelect')}</span>
            </DsButton>
          </>
        )}
      </div>
    </div>
  );
});
