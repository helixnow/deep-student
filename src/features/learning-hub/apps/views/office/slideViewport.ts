import type { openSlideArchive } from './slideArchive';

type SlideArchive = NonNullable<Awaited<ReturnType<typeof openSlideArchive>>>;

/** Stable page nodes preserve scroll geometry, selection offsets and page numbers. */
export function createSlideViewport(
  archive: SlideArchive,
  root: HTMLElement | null,
  width: number,
  render: (buffer: ArrayBuffer, current: () => boolean) => Promise<HTMLElement | undefined>,
  errorLabel: string,
) {
  const wrapper = document.createElement('div');
  wrapper.className = 'pptx-preview-wrapper';
  wrapper.style.width = width + 'px';
  const placeholder = {
    width: width + 'px', height: Math.round(width * archive.aspect) + 'px',
    position: 'relative', margin: '0 auto 10px', overflow: 'hidden',
  };
  const pages = Array.from({ length: archive.count }, (_, index) => {
    const page = document.createElement('div');
    page.className = 'pptx-preview-slide-wrapper pptx-preview-slide-wrapper-' + index;
    page.dataset.index = String(index);
    Object.assign(page.style, placeholder);
    wrapper.appendChild(page);
    return page;
  });
  const visible = new Set<number>([0]);
  const thumbnails = new Map<number, () => void>();
  const pending = new Set<number>();
  let disposed = false;
  let rendering = false;
  let active: { index: number; controller: AbortController } | undefined;
  const wanted = (index: number) => !disposed && (visible.has(index) || thumbnails.has(index));

  // Keep a single decoder active. A scroll can discard queued pages before they inflate.
  async function drain() {
    if (rendering) return;
    rendering = true;
    try {
      for (const index of pending) {
        pending.delete(index);
        const page = pages[index];
        if (!wanted(index) || page.firstChild) continue;
        const controller = new AbortController();
        active = { index, controller };
        const current = () => !controller.signal.aborted && wanted(index);
        page.setAttribute('aria-busy', 'true');
        try {
          const bytes = await archive.page(index, current, controller.signal);
          if (!bytes || !current()) continue;
          const content = await render(bytes, current);
          if (!current()) continue;
          const slide = content?.querySelector<HTMLElement>('.pptx-preview-slide-wrapper');
          if (!slide) throw new Error('Missing rendered slide');
          page.style.cssText = slide.style.cssText;
          page.classList.toggle('pptx-fallback-slide', slide.classList.contains('pptx-fallback-slide'));
          page.replaceChildren(...Array.from(slide.childNodes));
        } catch {
          if (current()) page.textContent = errorLabel;
        } finally {
          page.removeAttribute('aria-busy');
          active = undefined;
          controller.abort();
        }
        if (page.firstChild && wanted(index)) thumbnails.get(index)?.();
      }
    } finally {
      rendering = false;
    }
  }

  function update(index: number) {
    const page = pages[index];
    if (wanted(index)) {
      if (page.firstChild) thumbnails.get(index)?.();
      else pending.add(index);
    } else {
      pending.delete(index);
      if (active?.index === index) active.controller.abort();
      page.replaceChildren();
      page.classList.remove('pptx-fallback-slide');
      page.removeAttribute('style');
      Object.assign(page.style, placeholder);
    }
  }

  const observer = new IntersectionObserver(entries => {
    if (disposed) return;
    for (const entry of entries) {
      const index = Number((entry.target as HTMLElement).dataset.index);
      if (entry.isIntersecting) visible.add(index);
      else visible.delete(index);
      update(index);
    }
    void drain();
  }, { root, rootMargin: '75% 0px' });

  return {
    wrapper,
    start() {
      pages.forEach(page => observer.observe(page));
      update(0);
      void drain();
    },
    watch(index: number, ready: () => void) {
      thumbnails.set(index, ready);
      update(index);
      void drain();
      return () => {
        thumbnails.delete(index);
        update(index);
      };
    },
    dispose() {
      disposed = true;
      active?.controller.abort();
      observer.disconnect();
      pending.clear();
      thumbnails.clear();
    },
  };
}
