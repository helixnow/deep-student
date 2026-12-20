// The fixed storage warning includes the system bar inset. Its height changes
// on rotation and clears on dismissal, even before the main app shell mounts.
const topInset = 'max(var(--mobile-safe-area-top, 0px), var(--mobile-storage-warning-height, 0px))';

export const recoveryHeaderStyle = {
  paddingTop: topInset,
  height: `calc(3rem + ${topInset})`,
} as const;
