import React, { useRef } from 'react';

const MIN_CHAT_WIDTH = 320;
const MIN_DOCUMENT_WIDTH = 440;
export const READING_DIVIDER_WIDTH = 8;
const MIN_SPLIT_WIDTH = 360;
export const MIN_CHAT_SPLIT_WIDTH = 2 * MIN_SPLIT_WIDTH;
const KEYBOARD_STEP = 24;
export const MIN_READING_LAYOUT_WIDTH = 800;

function maxChatWidth(totalWidth: number) {
  return Math.max(MIN_CHAT_WIDTH, Math.min(totalWidth * 0.48, totalWidth - MIN_DOCUMENT_WIDTH - READING_DIVIDER_WIDTH));
}

export function getChatReadingWidth(totalWidth: number, preferredWidth?: number) {
  const defaultWidth = Math.min(480, totalWidth * 0.32);
  return Math.round(Math.min(maxChatWidth(totalWidth), Math.max(MIN_CHAT_WIDTH, preferredWidth ?? defaultWidth)));
}

/** Standard chat split, measured inside the window after the navigation is laid out. */
export function getChatSecondaryWidth(contentWidth: number, preferredWidth?: number) {
  const width = preferredWidth ?? Math.min(720, Math.round(contentWidth * 0.52));
  return Math.max(0, Math.min(Math.max(width, MIN_SPLIT_WIDTH), contentWidth - MIN_SPLIT_WIDTH));
}

interface Props {
  label: string;
  totalWidth: number;
  rightWidth: number;
  layout: 'reading' | 'canvas';
  onResize: (width: number) => void;
}

export function ChatReadingResizeHandle({ label, totalWidth, rightWidth, layout, onResize }: Props) {
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const canvas = layout === 'canvas';
  const min = canvas ? MIN_SPLIT_WIDTH : MIN_CHAT_WIDTH;
  const max = canvas ? totalWidth - MIN_SPLIT_WIDTH : maxChatWidth(totalWidth);
  const resize = (width: number) => onResize(Math.round(Math.min(max, Math.max(min, width))));

  return (
    <div
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={Math.round(max)}
      aria-valuenow={rightWidth}
      tabIndex={0}
      className={`group relative z-10 w-2 shrink-0 touch-none cursor-col-resize outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
        canvas ? 'peer/divider -mx-1' : 'order-2 bg-background'
      }`}
      style={canvas ? undefined : { width: READING_DIVIDER_WIDTH }}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointerId: event.pointerId, x: event.clientX, width: rightWidth };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.pointerId === event.pointerId) resize(start.width + start.x - event.clientX);
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={(event) => {
        let next: number;
        if (event.key === 'ArrowLeft') next = rightWidth + KEYBOARD_STEP;
        else if (event.key === 'ArrowRight') next = rightWidth - KEYBOARD_STEP;
        else if (event.key === 'Home') next = max;
        else if (event.key === 'End') next = min;
        else return;
        event.preventDefault();
        resize(next);
      }}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute inset-y-0 left-1/2 w-px group-hover:bg-primary/50 group-focus-visible:bg-primary/50 ${
          canvas ? 'group-active:bg-primary/60' : 'bg-border'
        }`}
      />
    </div>
  );
}
