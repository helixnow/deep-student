import type { EditorView } from '@milkdown/prose/view';
import i18next from 'i18next';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '../UnifiedNotification';

async function openFile(id: string, view: EditorView) {
  try {
    const { dstu } = await import('@/dstu/api');
    const result = await dstu.get('/' + id);
    if (view.isDestroyed) return;
    if (!result.ok) throw new Error(result.error.toUserMessage());
    if (result.value?.id !== id || !['file', 'image', 'textbook'].includes(result.value.type)) {
      throw new Error(i18next.t('learningHub:error.resourceNotFound'));
    }
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'learning-hub', openResource: '/' + id });
  } catch (error) {
    showGlobalNotification('error', i18next.t('learningHub:error.openResourceFailed'), getErrorMessage(error));
  }
}

// Milkdown intentionally sanitizes custom protocols to href="". Keep that
// behavior. The preview shows the original destination, never the link label.
export function bindInternalFileLinks(container: HTMLElement, view: EditorView): () => void {
  const onClick = (event: MouseEvent) => {
    const link = event.target instanceof Element ? event.target.closest('a[href=""]') : null;
    if (!link || !container.contains(link)) return;
    let destination: unknown;
    if (link.matches('.milkdown-link-preview .link-display')) {
      destination = link.textContent;
    } else if (view.dom.contains(link)) {
      // Ordinary editor clicks still move the caret and open the link preview.
      if (view.editable && !event.ctrlKey && !event.metaKey && event.detail !== 0) return;
      const pos = view.posAtDOM(link, 0);
      if (pos < 0) return;
      destination = view.state.doc.nodeAt(pos)?.marks.find(mark => mark.type.name === 'link')?.attrs.href;
    }
    if (typeof destination !== 'string' || !destination.startsWith('vfs://')) return;
    event.preventDefault();
    event.stopPropagation();
    const id = /^vfs:\/\/((?:file|att)_[a-zA-Z0-9_-]+)$/u.exec(destination)?.[1];
    if (!id) {
      showGlobalNotification('error', i18next.t('learningHub:error.resourceNotFound'));
      return;
    }
    void openFile(id, view);
  };
  container.addEventListener('click', onClick, true);
  return () => container.removeEventListener('click', onClick, true);
}
