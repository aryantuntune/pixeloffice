export function isClockTime(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(new Date(value).getTime());
}

/** Intl captures the default zone and locale at construction. Share a
 * formatter across the clocks in this render only, even on a long-lived tab. */
export function deviceTimeLabels(...instants: (number | undefined)[]): (string | undefined)[] {
  let clock: Intl.DateTimeFormat | undefined;
  return instants.map(ms => {
    if (!isClockTime(ms)) return undefined;
    clock ??= new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    return clock.format(ms);
  });
}
