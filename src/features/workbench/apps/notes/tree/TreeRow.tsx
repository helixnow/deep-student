import React, { useEffect, useId, useRef, useState } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  CaretDown,
  FileText,
  FolderSimple,
  DotsThree,
  Star,
  TreeStructure,
} from '@phosphor-icons/react';
import { useLongPressMenu } from '@/hooks/mobile/useLongPressMenu';
import { NoteGlyph } from '@/features/notes/components/NoteGlyph';
import { useTranslation } from 'react-i18next';
import {
  BASE_INDENT_PX,
  LEVEL_INDENT_PX,
  type NotesWorkspaceDropPosition,
  type NotesWorkspaceTreeContextMenuEvent,
  type NotesWorkspaceTreeItem,
} from './types';
import { isFolderItem } from './flatten';
import { displayQuickLearningLabel } from '@/quick-assistant/displayName';
import {
  NOTE_TITLE_MAX_CHARS,
  NOTE_TITLE_COUNT_WARN_THRESHOLD,
  countNoteInputChars,
  sanitizeNoteTitleInput,
  validateNoteTitle,
} from '@/features/notes/noteInputLimits';

export function ResourceGlyph({ type, id, size = 15 }: {
  type: NotesWorkspaceTreeItem['kind'];
  id: string;
  size?: number;
}) {
  if (type === 'folder') return <FolderSimple size={size} weight="fill" aria-hidden />;
  if (type === 'mindmap') return <TreeStructure size={size} aria-hidden />;
  return <NoteGlyph noteId={id} size={size} fallback={<FileText size={size} aria-hidden />} />;
}

/** Folder creation and rename share code-point limits, including pasted text. */
export function treeNameField(value: string, onValueChange: (next: string) => void) {
  const count = countNoteInputChars(value);
  return {
    input: {
      value,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onValueChange(sanitizeNoteTitleInput(event.target.value)),
    },
    counter: count > NOTE_TITLE_COUNT_WARN_THRESHOLD
      ? { defaultValue: '{{count}} / {{max}}', count, max: NOTE_TITLE_MAX_CHARS }
      : null,
  };
}

export interface TreeRowProps {
  item: NotesWorkspaceTreeItem;
  depth: number;
  expanded: boolean;
  selected: boolean;
  active: boolean;
  renaming: boolean;
  dropInside: boolean;
  dropPosition: NotesWorkspaceDropPosition | null;
  /** Row hovered as an invalid drop target (self / descendant of drag). */
  dropInvalid?: boolean;
  disableDrag?: boolean;
  touchPrimary?: boolean;
  /** Row belongs to the current multi-drag payload (dimmed like the active row). */
  dragMember?: boolean;
  /** Roving-tabindex owner; defaults to `selected` when omitted. */
  focusable?: boolean;
  siblingCount: number;
  indexAmongSiblings: number;
  onSelect: (id: string) => void;
  /**
   * When provided, replaces the default click behavior (select + toggle/open)
   * so the host component can implement modifier-aware multi-selection.
   */
  onRowClick?: (item: NotesWorkspaceTreeItem, event: React.MouseEvent) => void;
  onOpen: (id: string) => void;
  onToggleExpand: (id: string) => void;
  onRenameCommit: (id: string, name: string) => void;
  onRenameCancel: () => void;
  onRenameStart: (id: string) => void;
  onContextMenu: (item: NotesWorkspaceTreeItem, event: NotesWorkspaceTreeContextMenuEvent) => void;
}

export const TreeRow = React.memo(function TreeRow({
  item,
  depth,
  expanded,
  selected,
  active,
  renaming,
  dropInside,
  dropPosition,
  dropInvalid,
  disableDrag,
  touchPrimary,
  dragMember,
  focusable,
  siblingCount,
  indexAmongSiblings,
  onSelect,
  onRowClick,
  onOpen,
  onToggleExpand,
  onRenameCommit,
  onRenameCancel,
  onRenameStart,
  onContextMenu,
}: TreeRowProps) {
  const { t } = useTranslation('workbench');
  const folder = isFolderItem(item);
  const inputRef = useRef<HTMLInputElement>(null);
  const [editValue, setEditValue] = useState(item.name);
  const cancelRenameOnBlur = useRef(false);

  const canMove = item.canMove !== false && !disableDrag;
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: item.id,
    disabled: !canMove || renaming,
    data: { item },
  });
  const { 'aria-disabled': _sortableAriaDisabled, ...sortableAttributes } = attributes;
  void _sortableAriaDisabled;

  useEffect(() => {
    if (renaming) {
      setEditValue(item.name);
      cancelRenameOnBlur.current = false;
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [renaming, item.name]);

  const paddingLeft = BASE_INDENT_PX + depth * LEVEL_INDENT_PX;

  const renameHintId = useId();
  const trimmedEditValue = editValue.trim();
  const renameViolation = renaming && trimmedEditValue
    ? validateNoteTitle(trimmedEditValue)
    : null;
  const renameInvalid = renameViolation !== null;
  const rename = renaming ? treeNameField(editValue, setEditValue) : null;

  const commitRename = (options?: { cancelOnInvalid?: boolean }) => {
    if (!trimmedEditValue || trimmedEditValue === item.name) {
      onRenameCancel();
      return;
    }
    if (renameViolation) {
      if (options?.cancelOnInvalid) onRenameCancel();
      return;
    }
    onRenameCommit(item.id, trimmedEditValue);
  };

  // The touch drag sensor starts before the menu delay. Only the file icon
  // starts touch drags, leaving the title and row padding for the item menu.
  const { onTouchStart: startTouchDrag, ...rowListeners } = listeners ?? {};
  const openMenu = (clientX: number, clientY: number) => {
    if (!selected) onSelect(item.id);
    onContextMenu(item, { clientX, clientY });
  };
  const menuGesture = useLongPressMenu(undefined, renaming);

  const displayName = item.displayNameKey
    ? String(t(item.displayNameKey, { defaultValue: item.name }))
    : displayQuickLearningLabel(item.name);
  const ariaLabel = folder
    ? t('workbench:notesWorkspace.tree.folder', { name: displayName })
    : item.kind === 'mindmap'
      ? t('workbench:notesWorkspace.tree.mindmap', { name: item.name })
      : t('workbench:notesWorkspace.tree.note', { name: item.name });

  return (
    <div
      ref={setNodeRef}
      className={folder ? 'nwt-row nwt-row--folder' : 'nwt-row'}
      data-nwt-item
      data-nwt-id={item.id}
      data-nwt-folder={folder ? 'true' : undefined}
      data-depth={depth + 1}
      data-expanded={folder ? (expanded ? 'true' : 'false') : undefined}
      data-selected={selected ? 'true' : 'false'}
      data-active={active ? 'true' : 'false'}
      data-drop-inside={dropInside ? 'true' : 'false'}
      data-drop-position={dropPosition ?? undefined}
      data-drop-invalid={dropInvalid ? 'true' : undefined}
      data-dragging={isDragging || dragMember ? 'true' : undefined}
      data-kind={item.kind}
      style={{
        paddingLeft,
        transform: isDragging ? CSS.Transform.toString(transform) : undefined,
        transition: isDragging ? transition : undefined,
      }}
      onClick={(event) => {
        if (onRowClick) {
          onRowClick(item, event);
          return;
        }
        onSelect(item.id);
        if (folder) onToggleExpand(item.id);
        else onOpen(item.id);
      }}
      onDoubleClick={(event) => {
        event.stopPropagation();
        if (item.canRename === false) return;
        onRenameStart(item.id);
      }}
      {...sortableAttributes}
      {...(renaming ? {} : rowListeners)}
      {...menuGesture}
      onContextMenu={(event) => {
        menuGesture.onContextMenu(event);
        if (renaming || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        if (!isDragging) openMenu(event.clientX, event.clientY);
      }}
      aria-haspopup={renaming ? undefined : 'menu'}
      role="treeitem"
      tabIndex={(focusable ?? selected) ? 0 : -1}
      aria-level={depth + 1}
      aria-setsize={siblingCount}
      aria-posinset={indexAmongSiblings + 1}
      aria-selected={selected}
      aria-expanded={folder ? expanded : undefined}
      aria-label={ariaLabel}
    >
      {folder ? (
        <span
          className={expanded ? 'nwt-caret' : 'nwt-caret is-collapsed'}
          data-no-long-press
          aria-hidden
          onClick={(event) => {
            event.stopPropagation();
            onToggleExpand(item.id);
          }}
        >
          <CaretDown size={12} />
        </span>
      ) : (
        <span className="nwt-caret-spacer" aria-hidden />
      )}
      <span
        className="nwt-icon"
        data-no-long-press={startTouchDrag ? true : undefined}
        onTouchStart={startTouchDrag ? (event) => startTouchDrag(event) : undefined}
        aria-hidden
      >
        <ResourceGlyph type={item.kind} id={item.id} />
      </span>
      {rename ? (
        <span className="nwt-rename-wrap">
          <input
            ref={inputRef}
            className="nwt-rename-input"
            {...rename.input}
            aria-label={t('workbench:notesWorkspace.tree.renameInput')}
            aria-invalid={renameInvalid || undefined}
            aria-describedby={renameInvalid || rename.counter ? renameHintId : undefined}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                commitRename();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                cancelRenameOnBlur.current = true;
                onRenameCancel();
              }
            }}
            onBlur={() => {
              if (cancelRenameOnBlur.current) {
                cancelRenameOnBlur.current = false;
                return;
              }
              commitRename({ cancelOnInvalid: true });
            }}
          />
          {(renameInvalid || rename.counter) && (
            <span
              id={renameHintId}
              className="nwt-rename-hint"
              data-tone={renameInvalid ? 'error' : undefined}
              role={renameInvalid ? 'alert' : undefined}
              aria-live="polite"
            >
              {renameInvalid
                ? (renameViolation === 'too_long'
                  ? t('workbench:notesWorkspace.validation.nameTooLong', {
                    defaultValue: 'Names can be at most {{max}} characters',
                    max: NOTE_TITLE_MAX_CHARS,
                  })
                  : t('workbench:notesWorkspace.validation.nameInvalidChars', 'Names can\'t contain line breaks or control characters'))
                : t('workbench:notesWorkspace.validation.charCount', rename.counter)}
            </span>
          )}
        </span>
      ) : (
        <span className="nwt-row-label" title={displayName}>{displayName}</span>
      )}
      {item.favorite ? <Star className="nwt-favorite" size={12} weight="fill" aria-hidden /> : null}
      {!renaming && !touchPrimary ? (
        <button
          type="button"
          className="nwt-row-more"
          tabIndex={-1}
          title={t('workbench:notesWorkspace.tree.moreActions', 'More actions')}
          aria-label={t('workbench:notesWorkspace.tree.moreActions', 'More actions')}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            openMenu(rect.right, rect.bottom);
          }}
        >
          <DotsThree size={15} weight="bold" aria-hidden />
        </button>
      ) : null}
    </div>
  );
});
