// Compatibility for existing Pomodoro consumers. Calendar math is independent of React.
export {
  formatLocalDateKey,
  msUntilNextLocalMidnight,
  normalizeLocalDateKey,
  parseLocalDateNoon,
  shiftLocalDateKey,
} from '@/shared/utils/localDate';
export { useLocalDateKey } from '@/hooks/useLocalDateKey';
