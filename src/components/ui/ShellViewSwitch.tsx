import React from 'react';
import { AnimatePresence, motion, useIsPresent, type Variants } from 'framer-motion';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { cn } from '@/lib/utils';

type ShellViewSwitchProps = {
  viewKey: string;
  /**
   * 导航方向：1 = 前进（新页自右滑入、旧页向左滑出），-1 = 后退（镜像）。
   * 经 AnimatePresence 的 custom 传递，退出中的旧页会拿到「当前」方向而不是
   * 它挂载时的旧方向，因此前进/后退互为镜像。平级切换省略（默认 1）。
   */
  direction?: 1 | -1;
  /**
   * 默认 true（填满固定高度壳层）；置于滚动视口内时传 false，避免 motion.div 的
   * h-full 干扰滚动容器内容高度量测。
   */
  fullHeight?: boolean;
  className?: string;
  children: React.ReactNode;
};

const SLIDE_PX = 8;

// Duration/easing 与 `--page-slide-*` 对齐（200ms / 0.22,1,0.36,1）。
const slideVariants: Variants = {
  enter: (direction: number) => ({ opacity: 0, x: SLIDE_PX * direction }),
  center: { opacity: 1, x: 0 },
  exit: (direction: number) => ({ opacity: 0, x: -SLIDE_PX * direction }),
};

function SwitchPage({
  direction = 1,
  fullHeight = true,
  className,
  children,
}: Omit<ShellViewSwitchProps, 'viewKey'>) {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const present = useIsPresent();
  const page = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    // 退出动画仍保留整页 DOM，立即隔离点击、键盘和辅助技术，快速切回时恢复。
    page.current?.toggleAttribute('inert', !present);
  }, [present]);

  return (
    <motion.div
      ref={page}
      className={cn(fullHeight && 'h-full', 'min-h-0', className)}
      custom={direction}
      variants={slideVariants}
      initial={reduced ? false : 'enter'}
      animate="center"
      exit={reduced ? { opacity: 1, x: 0 } : 'exit'}
      transition={reduced ? { duration: 0 } : { duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}

export function ShellViewSwitch({ viewKey, direction = 1, ...props }: ShellViewSwitchProps) {
  return (
    <AnimatePresence mode="wait" initial={false} custom={direction}>
      <SwitchPage key={viewKey} direction={direction} {...props} />
    </AnimatePresence>
  );
}
