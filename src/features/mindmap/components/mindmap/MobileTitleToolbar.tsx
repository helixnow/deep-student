import React, { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowBendDownRight, ArrowDown, ArrowElbowDownLeft, Check } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { useMindMapTranslate } from '../../hooks/useMindMapTheme';
import './mobile-title-toolbar.css';

interface MobileTitleToolbarProps {
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  onSibling?: () => void;
  onChild?: () => void;
  onBreak: () => void;
  onDone: () => void;
}

/** 在画布上挂载，避开节点自己的缩放与平移；编辑器仍是草稿及光标的唯一持有者。 */
export function MobileTitleToolbar({
  inputRef, onSibling, onChild, onBreak, onDone,
}: MobileTitleToolbarProps) {
  const t = useMindMapTranslate();
  const [canvas, setCanvas] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setCanvas(inputRef.current?.closest<HTMLElement>('.mm-canvas-edit-host') ?? null);
  }, [inputRef]);

  if (!canvas) return null;
  return createPortal(
    <div
      className="mm-mobile-node-toolbar mm-title-toolbar nopan nodrag"
      role="group"
      aria-label={t('touchEdit.title', { defaultValue: '编辑节点' })}
      onPointerDown={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onMouseDown={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div className="mm-mobile-toolbar-row">
        <DsButton variant="ghost" className="mm-mobile-toolbar-btn" disabled={!onSibling} onClick={onSibling}>
          <ArrowDown size={18} />
          <span>{t('touchEdit.sibling', { defaultValue: '同级' })}</span>
        </DsButton>
        <DsButton variant="ghost" className="mm-mobile-toolbar-btn" disabled={!onChild} onClick={onChild}>
          <ArrowBendDownRight size={18} />
          <span>{t('touchEdit.child', { defaultValue: '子级' })}</span>
        </DsButton>
        <DsButton variant="ghost" className="mm-mobile-toolbar-btn" onClick={onBreak}>
          <ArrowElbowDownLeft size={18} />
          <span>{t('touchEdit.lineBreak', { defaultValue: '换行' })}</span>
        </DsButton>
        <DsButton variant="ghost" className="mm-mobile-toolbar-btn is-active" onClick={onDone}>
          <Check size={18} weight="bold" />
          <span>{t('touchEdit.done', { defaultValue: '完成' })}</span>
        </DsButton>
      </div>
    </div>,
    canvas,
  );
}
