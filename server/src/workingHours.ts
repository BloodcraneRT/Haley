import { WEEKDAYS, type AfterHoursPlan, type Weekday, type WorkingHours } from "./types.js";

const DAY = 86_400_000;
const LABEL: Record<Weekday, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Whether a string is an IANA time zone this runtime knows. */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const isTime = (s: string) => TIME.test(s);

/** The local weekday, date (YYYY-MM-DD) and time (HH:MM) at an instant in a time zone. */
function local(nowMs: number, tz: string): { day: Weekday; date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(nowMs))
      .map((p) => [p.type, p.value]),
  );
  return { day: parts.weekday.slice(0, 3).toLowerCase() as Weekday, date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

export const localDate = (nowMs: number, tz: string): string => local(nowMs, tz).date;

const previous = (day: Weekday): Weekday => WEEKDAYS[(WEEKDAYS.indexOf(day) + 6) % 7];

/**
 * Whether a technician is working at an instant. No hours set means always available. A range that ends before it
 * starts (22:00–06:00) runs past midnight, so its early hours count on the next day.
 */
export function isWorking(hours: WorkingHours | null, nowMs = Date.now()): boolean {
  if (!hours) return true;
  const now = local(nowMs, hours.tz);
  return !(hours.awayUntil && now.date <= hours.awayUntil) && inHours(hours, now);
}

function inHours(hours: WorkingHours, now: { day: Weekday; time: string }): boolean {
  const today = hours.days[now.day] ?? [];
  if (today.some(([start, end]) => (start < end ? now.time >= start && now.time < end : now.time >= start))) return true;
  // The tail of yesterday's overnight range.
  return (hours.days[previous(now.day)] ?? []).some(([start, end]) => end <= start && now.time < end);
}

/** When a technician is next on, in their own time ("Mon 08:00"), within two weeks; null when never. */
export function nextOn(hours: WorkingHours | null, nowMs = Date.now()): string | null {
  if (!hours) return null;
  for (let d = 0; d < 14 + (hours.awayUntil ? 60 : 0); d++) {
    const at = local(nowMs + d * DAY, hours.tz);
    if (hours.awayUntil && at.date <= hours.awayUntil) continue;
    const starts = (hours.days[at.day] ?? [])
      .map(([start]) => start)
      .filter((start) => d > 0 || start > local(nowMs, hours.tz).time)
      .sort();
    if (starts.length) return `${d === 0 ? "today" : d === 1 ? "tomorrow" : LABEL[at.day]} ${starts[0]}`;
  }
  return null;
}

/** Whether they're marked as away today, in their own time zone. */
export const isAway = (hours: WorkingHours | null, nowMs = Date.now()): boolean => Boolean(hours?.awayUntil && local(nowMs, hours.tz).date <= hours.awayUntil);

/**
 * Whether support is open. When it isn't, `night` names the closed stretch by when it ends, in local time, so a
 * weekend is one night and a clock change makes no difference. Holidays are closed all day. `day` is the day the
 * stretch counts for, all of it: its last evening, or the day itself for a gap within one day.
 */
export function supportState(plan: Pick<AfterHoursPlan, "hours" | "holidays">, nowMs = Date.now()): { open: true } | { open: false; night: string; opens: string; day: string } {
  const hours = { ...plan.hours, awayUntil: null };
  const now = local(nowMs, hours.tz);
  if (!plan.holidays.includes(now.date) && isWorking(hours, nowMs)) return { open: true };
  /** Whether support was open at any time from the last minute of yesterday until now. */
  const openToday = () => {
    const yesterday = new Date(today - DAY).toISOString().slice(0, 10);
    if (!plan.holidays.includes(yesterday) && inHours(hours, { day: previous(now.day), time: "23:59" })) return true;
    return ["00:00", ...(hours.days[now.day] ?? []).map(([s]) => s)].some((time) => time <= now.time && inHours(hours, { day: now.day, time }));
  };
  const today = Date.parse(`${now.date}T00:00:00Z`);
  for (let d = 0; d < 60; d++) {
    // Calendar days, not 24 hours on from now, which a clock change could make skip a day.
    const date = new Date(today + d * DAY);
    const iso = date.toISOString().slice(0, 10);
    if (plan.holidays.includes(iso)) continue;
    const day = WEEKDAYS[(date.getUTCDay() + 6) % 7];
    const [start] = (hours.days[day] ?? []).map(([s]) => s).filter((s) => d > 0 || s > now.time).sort();
    if (start) return { open: false, night: `${iso} ${start}`, day: d === 0 && openToday() ? iso : new Date(date.getTime() - DAY).toISOString().slice(0, 10), opens: `${date.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" })} at ${start} (${hours.tz})` };
  }
  return { open: false, night: "none", opens: "later", day: now.date };
}
