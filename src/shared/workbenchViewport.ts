/** Web 页宽度由浏览器提供。原生端和小屏 Web 冷启动不走桌面续写。 */
export const WEBUI_MOBILE_BREAKPOINT_PX = 768;

/** A mounted, *focused* note editor owns the live selection and undo history.
 * A background tab, a search field or an open notes workspace is not sufficient. */
export function isEditingWorkbenchNote(): boolean {
  const field = typeof document !== 'undefined' ? document.activeElement : null;
  if (!field?.matches('.ProseMirror[contenteditable="true"], .cm-content[contenteditable="true"], .notes-document-title')) return false;
  if (field.closest('[inert], [aria-hidden="true"], [role="search"], [aria-modal="true"]')) return false;
  return !!field.closest('[data-wb-window][data-focused="true"] [data-wb-notes-workspace] .notes-crepe-shell[data-note-id]');
}
