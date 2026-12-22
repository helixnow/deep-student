import type { OfficeClient, OfficeInfo, OfficePresentationControl } from './officeClient';

type Action = Extract<OfficePresentationControl, { action: 'pause' | 'goto' | 'next' | 'previous' | 'stop' }>;

// Size for the available stage, not the entire screen. PNGs cross IPC for every
// frame, so cap the longest edge at Full HD even on a high-density monitor.
function frameSize(stage: HTMLElement, info: OfficeInfo) {
  const scale = Math.min(
    Math.min((stage.clientWidth || window.innerWidth) / info.width,
      (stage.clientHeight || window.innerHeight) / info.height) * (window.devicePixelRatio || 1),
    1920 / Math.max(info.width, info.height),
  );
  return {
    pixelWidth: Math.max(1, Math.round(info.width * scale)),
    pixelHeight: Math.max(1, Math.round(info.height * scale)),
  };
}

interface Playback {
  client: OfficeClient;
  info: OfficeInfo;
  current: number;
  image: HTMLImageElement;
  stage: HTMLElement;
  onFrame: (part: number) => void;
  onFailure: () => void;
  onExit: (part: number) => void;
}

/** The native player advances animation steps; only returned frames tell us which slide is visible. */
export function runSlideshow({ client, info, current, stage, image, onFrame, onFailure, onExit }: Playback) {
  let part = current;
  let size = frameSize(stage, info);
  let paused = false;
  let hidden = false;
  let shownPart: number | undefined;
  let lastDraw = -Infinity;
  let failed = false;
  let closed = false;
  let detached = false;
  let started = false;
  let ready = false;
  let pending = false;
  let refresh = false;
  let scheduled = 0;
  let lastImage = '';

  const fail = () => {
    if (closed || failed) return;
    failed = true;
    onFailure();
  };

  async function close() {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(scheduled);
    if (started) {
      // While presenting, the native process rejects normal paint and setPart.
      // Always finish stopping before the surrounding viewer remounts.
      await client.presentation({ action: 'stop' }).catch(() => {});
    }
    if (!detached) onExit(part);
  }

  function schedule() {
    if (closed || failed || !started || hidden) return;
    if (pending) {
      refresh = true;
    } else if (!scheduled) {
      scheduled = requestAnimationFrame(draw);
    }
  }

  async function draw(now: number) {
    scheduled = 0;
    if (closed || failed || hidden) return;
    // The process returns a complete PNG even for static slides. Do not request
    // 120–240 PNGs/s on high-refresh displays. A navigation bypasses this cap.
    if (!refresh && !paused && now - lastDraw < 1000 / 30 - 1) {
      schedule();
      return;
    }
    lastDraw = now;
    pending = true;
    refresh = false;
    try {
      const nextSize = frameSize(stage, info);
      if (nextSize.pixelWidth !== size.pixelWidth || nextSize.pixelHeight !== size.pixelHeight) {
        size = nextSize;
        await client.presentation({ action: 'resize', ...size });
        if (closed || hidden) return;
      }
      const frame = await client.frame();
      if (closed || failed || hidden) return;
      if (frame.part !== undefined && frame.part >= 0 && frame.part < info.parts.length) part = frame.part;
      if (frame.ended) {
        await close();
        return;
      }
      if (lastImage !== frame.png) {
        lastImage = frame.png;
        image.src = 'data:image/png;base64,' + frame.png;
        await image.decode?.();
      }
      if (!closed && !hidden && shownPart !== part) {
        shownPart = part;
        onFrame(part);
      }
    } catch {
      fail();
    } finally {
      pending = false;
      if (!paused || refresh) schedule();
    }
  }

  function repaint() {
    refresh = true;
    schedule();
  }

  function send(control: Action) {
    if (control.action === 'stop') {
      void close();
      return;
    }
    if (!started || closed || failed) return;
    if (control.action === 'pause') paused = control.paused;
    if (hidden) return;
    void client.presentation(control).then(repaint, fail);
  }

  // A replayed StrictMode mount is disposed before a native session is needed.
  void Promise.resolve().then(async () => {
    if (closed) return;
    started = true;
    pending = true;
    await client.presentation({ action: 'start', ...size, part });
    if (closed) return;
    ready = true;
    pending = false;
    if (hidden) await client.presentation({ action: 'pause', paused: true });
    repaint();
  }).catch(fail);
  const resize = new ResizeObserver(repaint);
  resize.observe(stage);

  return {
    send,
    setHidden(value: boolean) {
      if (closed || failed || hidden === value) return;
      hidden = value;
      if (hidden) {
        cancelAnimationFrame(scheduled);
        scheduled = 0;
      }
      // Preserve an explicit pause when switching apps. Only suspend/resume a
      // running player, and fetch the current screen once when returning.
      if (!ready) return;
      if (paused) repaint();
      else void client.presentation({ action: 'pause', paused: hidden }).then(repaint, fail);
    },
    dispose() {
      detached = true;
      resize.disconnect();
      void close();
    },
  };
}
