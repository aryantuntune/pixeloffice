/** Local date/time controls use wall time. Calendar requests use instants. */
export const MEETING_STEP_MINUTES = 5;
const MINUTE_MS = 60_000;

interface Suggestion {
  date: string;
  time: string;
  instant: number;
}

type Selection =
  | { ok: true; start: Date; offset: string }
  | { ok: false; field: "date" | "time"; error: string };

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function localDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localTime(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function utcOffset(date: Date): string {
  const minutes = -date.getTimezoneOffset();
  const n = Math.abs(minutes);
  return `UTC${minutes < 0 ? "-" : "+"}${pad(Math.floor(n / 60))}:${pad(n % 60)}`;
}

export function suggestMeetingStart(now: number): Suggestion {
  // Advance actual minutes so a clock change cannot shorten the lead time
  // or select the first occurrence of an already repeated wall time.
  const earliest = (Math.ceil(now / MINUTE_MS) + MEETING_STEP_MINUTES) * MINUTE_MS;
  const date = new Date(earliest);
  while (date.getMinutes() % MEETING_STEP_MINUTES > 0) {
    date.setTime(date.getTime() + MINUTE_MS);
  }
  if (!Number.isFinite(date.getTime())) throw new RangeError("Invalid clock for meeting start");
  return { date: localDate(date), time: localTime(date), instant: date.getTime() };
}

/** Only pass the original suggestion while the controls remain untouched.
 * A manual entry in a repeated hour uses the browser's earlier occurrence. */
export function readMeetingStart(
  date: string, time: string, now: number, suggestion?: Suggestion,
): Selection {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { ok: false, field: "date", error: "Choose a valid meeting date." };
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    return { ok: false, field: "time", error: "Choose a valid meeting time." };
  }
  if (Number(time.slice(3)) % MEETING_STEP_MINUTES !== 0) {
    return { ok: false, field: "time", error: `Choose a time in ${MEETING_STEP_MINUTES}-minute steps.` };
  }
  const start = suggestion?.date === date && suggestion.time === time
    ? new Date(suggestion.instant)
    : new Date(`${date}T${time}:00`);
  if (!Number.isFinite(start.getTime()) || localDate(start) !== date) {
    return { ok: false, field: "date", error: "Choose a valid local date." };
  }
  if (localTime(start) !== time) {
    return { ok: false, field: "time", error: "This local time does not exist on that date. Choose another time." };
  }
  const offset = utcOffset(start);
  if (start.getTime() <= now) {
    const field = date < localDate(new Date(now)) ? "date" : "time";
    return { ok: false, field, error: `That start is no longer in the future (${offset}). Choose a later date or time.` };
  }
  return { ok: true, start, offset };
}
