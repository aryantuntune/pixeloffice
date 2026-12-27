import { expect, it } from "vitest";
import { attendanceTimes } from "./attendance-times";

const hour = 3_600_000;
const now = Date.UTC(2026, 0, 2, 12);
const start = now - 8 * hour;
const end = now - hour;
const out = { status: "CHECKED_OUT", lastCheckInMs: start, lastCheckOutMs: end } as const;

it("uses only a confirmed view's present pair, without carrying values from an earlier read", () => {
  expect(attendanceTimes(out, now)).toEqual({ checkIn: start, checkOut: end, ticking: false, spanMs: 7 * hour });
  expect(attendanceTimes({ status: "CHECKED_OUT", lastCheckOutMs: end }, now))
    .toEqual({ checkIn: undefined, checkOut: end, ticking: false, spanMs: undefined });
  expect(attendanceTimes({ status: "CHECKED_OUT", lastCheckInMs: start }, now))
    .toEqual({ checkIn: start, checkOut: undefined, ticking: false, spanMs: undefined });
  expect(attendanceTimes(undefined, now))
    .toEqual({ checkIn: undefined, checkOut: undefined, ticking: false, spanMs: undefined });
  expect(attendanceTimes({ ...out, status: "NOT_CHECKED_IN" }, now).spanMs).toBeUndefined();
});

it.each([undefined, NaN, Infinity, -Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER])(
  "independently omits an invalid or missing clock (%s)", bad => {
    expect(attendanceTimes({ ...out, lastCheckInMs: bad }, now))
      .toEqual({ checkIn: undefined, checkOut: end, ticking: false, spanMs: undefined });
    expect(attendanceTimes({ ...out, lastCheckOutMs: bad }, now))
      .toEqual({ checkIn: start, checkOut: undefined, ticking: false, spanMs: undefined });
    expect(attendanceTimes({ status: "CHECKED_IN", lastCheckInMs: bad }, now).ticking).toBe(false);
  },
);

it("keeps valid clocks but omits reversed and future intervals instead of clamping to zero", () => {
  expect(attendanceTimes({ ...out, lastCheckInMs: end, lastCheckOutMs: start }, now))
    .toEqual({ checkIn: end, checkOut: start, ticking: false, spanMs: undefined });
  expect(attendanceTimes({ ...out, lastCheckOutMs: now + 1 }, now).spanMs).toBeUndefined();
  expect(attendanceTimes(out, NaN).spanMs).toBeUndefined();
  const active = { status: "CHECKED_IN", lastCheckInMs: now } as const;
  expect(attendanceTimes(active, now - 1).spanMs).toBeUndefined();
  expect(attendanceTimes(active, now).spanMs).toBe(0);
  expect(attendanceTimes(active, now + 1).spanMs).toBe(1);
});

it.each([
  [0, 0, 0],
  [start, start, 0],
  [start, start + 30_000, 30_000],
  [Date.UTC(2025, 11, 31, 22), Date.UTC(2026, 0, 1, 6), 8 * hour],
  // Clocks can repeat or skip an hour. Only instants enter the subtraction.
  [Date.parse("2025-11-02T01:30:00-04:00"), Date.parse("2025-11-02T01:30:00-05:00"), hour],
  [Date.parse("2025-03-09T01:30:00-05:00"), Date.parse("2025-03-09T03:30:00-04:00"), hour],
])("measures instants %s to %s", (lastCheckInMs, lastCheckOutMs, spanMs) => {
  expect(attendanceTimes({ status: "CHECKED_OUT", lastCheckInMs, lastCheckOutMs }, now))
    .toEqual({ checkIn: lastCheckInMs, checkOut: lastCheckOutMs, ticking: false, spanMs });
});
