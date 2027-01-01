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

function deviceZone(): string | undefined {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    // A browser without a readable zone can still schedule from local fields.
    return undefined;
  }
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
  return fieldsFor(date);
}

function fieldsFor(date: Date): Suggestion {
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

/** One form, one last displayed choice. A change to the machine timezone
 * must not turn a click on one displayed time into a booking for another. */
export class MeetingStartField {
  readonly suggested: Suggestion;
  private automatic = true;
  private displayed: Suggestion & { offset: string };
  private checked?: Readonly<Suggestion & { offset: string; zone: string }>;

  constructor(now: number) {
    this.suggested = suggestMeetingStart(now);
    this.displayed = { ...this.suggested, offset: utcOffset(new Date(this.suggested.instant)) };
  }

  check(date: string, time: string, now: number, edited = false) {
    const previous = this.displayed;
    if (edited || previous.date !== date || previous.time !== time) this.automatic = false;
    // Keep the actual instant of an untouched suggestion. A manual entry
    // instead keeps its wall label and must be parsed in the current zone.
    const suggestion = this.automatic ? fieldsFor(new Date(this.suggested.instant)) : undefined;
    if (suggestion) ({ date, time } = suggestion);
    const result = readMeetingStart(date, time, now, suggestion);
    let changedZone = false;
    if (result.ok) {
      const instant = result.start.getTime();
      changedZone = !edited && (previous.instant !== instant || previous.offset !== result.offset);
      this.displayed = { date, time, instant, offset: result.offset };
    }
    const zone = result.ok && !changedZone ? deviceZone() : undefined;
    this.checked = zone ? Object.freeze({ ...this.displayed, zone }) : undefined;
    return { date, time, result, changedZone };
  }

  /** Reading a comparison must preserve the original suggestion and any
   * pending confirmation. Never parse the wall time a second time here. */
  checkedInstant(date: string, time: string, now: number): number | undefined {
    const checked = this.checked;
    if (!checked || checked.date !== date || checked.time !== time || checked.instant <= now ||
        checked.zone !== deviceZone() || checked.offset !== utcOffset(new Date(checked.instant))) return;
    return checked.instant;
  }
}
