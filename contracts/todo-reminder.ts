/** Local todo deadlines have no time zone. A numeric offset is elapsed time
 * before the deadline, null is a fixed clock time, and absence is a legacy row. */
interface ReminderFields {
  dueDate?: string | null;
  dueTime?: string | null;
  reminder?: string | null;
  reminderOffsetMinutes?: number | null;
}

const DEFAULT_TIME = '09:00';
const MINUTE = 60_000;
const LEGACY_PRESETS = [0, 15, 60];
const pad = (n: number) => String(n).padStart(2, '0');

/** Validate calendar fields before the local Date constructor normalizes a skipped hour. */
function parseLocal(value: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return NaN;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const hour = Number(m[4]), minute = Number(m[5]), second = Number(m[6] ?? 0);
  if (month < 1 || month > 12 || day < 1 || day > new Date(year, month, 0).getDate() ||
      hour > 23 || minute > 59 || second > 59) return NaN;
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

function relativeAt(date: string, time: string | null | undefined, minutes: number): number {
  if (!Number.isInteger(minutes) || minutes < 0) return NaN;
  return parseLocal(date + 'T' + (time || DEFAULT_TIME)) - minutes * MINUTE;
}

export function reminderFromDue(date: string, time: string | null | undefined, minutes: number): string {
  const at = relativeAt(date, time, minutes);
  if (!Number.isFinite(at)) return '';
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The old clock column is a compatibility projection. Keep intent in one
 * sync register, including the chosen clock for a fixed reminder. */
export function reminderIntent(reminder: string | null, offset?: number | null): string | null {
  if (!reminder) return 'off';
  if (offset === undefined) return null;
  return offset === null ? 'fixed:' + reminder : 'relative:' + offset;
}

export function readReminder(
  intent: unknown, reminder: string | null, dueDate?: string | null, dueTime?: string | null,
): { reminder?: string; reminderOffsetMinutes?: number | null } {
  if (intent == null) return { reminder: reminderValue({ reminder, dueDate, dueTime }) };
  if (typeof intent !== 'string' || intent === 'off') return {};
  if (intent.startsWith('fixed:')) {
    const clock = intent.slice(6);
    return Number.isFinite(parseLocal(clock)) ? { reminder: clock, reminderOffsetMinutes: null } : {};
  }
  if (!dueDate || !/^relative:(0|[1-9]\d{0,9})$/.test(intent)) return {};
  const minutes = Number(intent.slice(9));
  if (minutes > 2147483647) return {};
  const clock = reminderFromDue(dueDate, dueTime, minutes);
  return clock ? { reminder: clock, reminderOffsetMinutes: minutes } : {};
}

export function reminderValue(item: ReminderFields): string | undefined {
  const offset = item.reminderOffsetMinutes === undefined ? wallClockReminderOffset(item) : item.reminderOffsetMinutes;
  if (offset == null) return item.reminder || undefined;
  if (!item.dueDate) return undefined;
  return reminderFromDue(item.dueDate, item.dueTime, offset) || undefined;
}

/** Only old shortcuts lack an explicit offset. Compare calendar fields first
 * to recognize the second 01:55 before a 02:10 deadline on a fall-back day. */
export function wallClockReminderOffset(item: ReminderFields): number | undefined {
  if (!item.dueDate || !item.reminder) return undefined;
  const due = Date.parse(item.dueDate + 'T' + (item.dueTime || DEFAULT_TIME) + 'Z');
  if (!Number.isFinite(due)) return undefined;
  return LEGACY_PRESETS.find(minutes => {
    const expected = new Date(due - minutes * MINUTE).toISOString().slice(0, 16);
    return item.reminder === expected || item.reminder === expected + ':00';
  });
}

/** Keep the instant for scheduling. Parsing a formatted wall time again
 * would lose which occurrence of a repeated hour the user requested. */
export function reminderAt(item: ReminderFields): number {
  const offset = item.reminderOffsetMinutes === undefined ? wallClockReminderOffset(item) : item.reminderOffsetMinutes;
  if (offset == null) return parseLocal(item.reminder ?? '');
  return item.dueDate ? relativeAt(item.dueDate, item.dueTime, offset) : NaN;
}

/** Fixed reminders only shift for a new recurrence, whose caller supplies the shifted time. */
export function rescheduledReminder(
  current: ReminderFields, dueDate?: string | null, dueTime?: string | null,
  fixed: string | null = current.reminder ?? null,
): string | null {
  if (!current.reminder || !current.dueDate || current.reminderOffsetMinutes === null) return fixed;
  let offset = current.reminderOffsetMinutes;
  if (offset === undefined) {
    if (current.dueDate === dueDate && (current.dueTime ?? null) === (dueTime ?? null)) return current.reminder;
    // After a spring gap the elapsed difference can still identify a legacy preset.
    offset = wallClockReminderOffset(current) ??
      (relativeAt(current.dueDate, current.dueTime, 0) - parseLocal(current.reminder)) / MINUTE;
    if (!LEGACY_PRESETS.includes(offset)) return fixed;
  }
  return dueDate ? reminderFromDue(dueDate, dueTime, offset) || fixed : null;
}

export function reminderClockMatches(clock: string | null, expected: string | undefined): boolean {
  if (clock === null) return expected === undefined;
  return expected !== undefined && (clock === expected || clock === `${expected}:00`);
}

const DST_SAMPLE_ZONES = [
  'America/New_York', 'America/Havana', 'America/Santiago', 'America/Asuncion',
  'America/Nuuk', 'Europe/London', 'Asia/Jerusalem', 'Asia/Beirut',
  'Africa/Cairo', 'Africa/Casablanca', 'Australia/Sydney', 'Australia/Lord_Howe',
  'Pacific/Auckland', 'Pacific/Chatham', 'Pacific/Norfolk', 'Pacific/Easter',
] as const;

const tzFormatters = new Map<string, Intl.DateTimeFormat | null>();

function formatClockInTz(ms: number, tz: string): string | null {
  let formatter = tzFormatters.get(tz);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      });
    } catch {
      formatter = null;
    }
    tzFormatters.set(tz, formatter);
  }
  if (!formatter) return null;
  let year = '', month = '', day = '', hour = '', minute = '';
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'hour') hour = part.value;
    else if (part.type === 'minute') minute = part.value;
  }
  return year ? `${year}-${month}-${day}T${hour}:${minute}` : null;
}

function localWallToUtcInTz(date: string, time: string, tz: string): number {
  const target = Date.parse(`${date}T${time}:00Z`);
  if (!Number.isFinite(target)) return NaN;
  let utc = target;
  for (let i = 0; i < 3; i++) {
    const shown = formatClockInTz(utc, tz);
    if (!shown) return NaN;
    const shownMs = Date.parse(`${shown}:00Z`);
    const diff = shownMs - target;
    if (diff === 0) return utc;
    utc -= diff;
  }
  return formatClockInTz(utc, tz) === `${date}T${time}` ? utc : NaN;
}

/** Recognize a relative reminder projected in another timezone across a DST transition
 * (+/-30 or +/-60 min wall-clock delta vs the current timezone). */
export function matchesRelativeInAnyDstZone(
  dueDate: string | undefined,
  dueTime: string | undefined,
  minutes: number,
  clock: string | null,
): boolean {
  if (!dueDate || !clock) return false;
  const time = dueTime || DEFAULT_TIME;
  const normClock = clock.replace(/(T\d\d:\d\d):00$/, '$1');
  const dueWall = Date.parse(`${dueDate}T${time}:00Z`);
  const clockWall = Date.parse(`${normClock}:00Z`);
  if (!Number.isFinite(dueWall) || !Number.isFinite(clockWall)) return false;
  const delta = (dueWall - clockWall) / MINUTE - minutes;
  if (delta !== 60 && delta !== -60 && delta !== 30 && delta !== -30) return false;
  for (const tz of DST_SAMPLE_ZONES) {
    const dueUtc = localWallToUtcInTz(dueDate, time, tz);
    if (!Number.isFinite(dueUtc)) continue;
    if (formatClockInTz(dueUtc - minutes * MINUTE, tz) === normClock) return true;
  }
  return false;
}
