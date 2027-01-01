import { afterEach, describe, expect, it, vi } from "vitest";
import { MeetingStartField, readMeetingStart, suggestMeetingStart } from "./meeting-time";

afterEach(() => vi.unstubAllEnvs());

describe("suggested meeting start", () => {
  it("uses the first five-minute boundary at least five real minutes ahead for every opening minute", () => {
    vi.stubEnv("TZ", "Asia/Kathmandu");
    for (let minute = 0; minute < 60; minute++) {
      for (const extra of [0, 1, 59_999]) {
        const now = new Date(2026, 0, 13, 9, minute).getTime() + extra;
        const suggestion = suggestMeetingStart(now);
        const { date, time, instant } = suggestion;
        expect(instant - now).toBeGreaterThanOrEqual(300_000);
        expect(instant - now).toBeLessThan(600_000);
        expect(instant % 60_000).toBe(0);
        expect(new Date(instant).getMinutes() % 5).toBe(0);
        expect(readMeetingStart(date, time, now, suggestion)).toEqual({
          ok: true, start: new Date(instant), offset: "UTC+05:45",
        });
      }
    }
  });

  it.each([
    ["2026-03-11T09:12:40.000Z", "2026-03-11", "09:20"],
    ["2026-03-11T09:15:00.000Z", "2026-03-11", "09:20"],
    ["2026-03-11T09:15:00.001Z", "2026-03-11", "09:25"],
    ["2028-02-28T23:55:00.000Z", "2028-02-29", "00:00"],
    ["2026-04-30T23:57:01.000Z", "2026-05-01", "00:05"],
    ["2026-12-31T23:57:01.000Z", "2027-01-01", "00:05"],
  ])("carries the date and time from %s", (iso, date, time) => {
    vi.stubEnv("TZ", "UTC");
    expect(suggestMeetingStart(Date.parse(iso))).toEqual({ date, time, instant: Date.parse(date + "T" + time + "Z") });
  });

  it("keeps the second 01:05 on a fall-back morning until a real edit", () => {
    vi.stubEnv("TZ", "America/New_York");
    const now = Date.parse("2026-11-01T05:57:01Z");
    const suggestion = suggestMeetingStart(now);
    const { date, time } = suggestion;
    expect(suggestion).toEqual({ date: "2026-11-01", time: "01:05", instant: Date.parse("2026-11-01T06:05:00Z") });
    expect(readMeetingStart(date, time, now, suggestion)).toEqual({
      ok: true, start: new Date("2026-11-01T06:05:00Z"), offset: "UTC-05:00",
    });
    // Manually entering the same label selects the earlier 01:05 EDT.
    expect(readMeetingStart(date, time, now)).toMatchObject({ ok: false, error: expect.stringContaining("UTC-04:00") });
    expect(readMeetingStart(date, time, Date.parse("2026-11-01T04:00Z"))).toEqual({
      ok: true, start: new Date("2026-11-01T05:05:00Z"), offset: "UTC-04:00",
    });
    expect(readMeetingStart(date, "02:00", now, suggestion)).toEqual({
      ok: true, start: new Date("2026-11-01T07:00:00Z"), offset: "UTC-05:00",
    });
  });

  it("advances through the spring gap and rejects a manually skipped time", () => {
    vi.stubEnv("TZ", "America/New_York");
    const now = Date.parse("2026-03-08T06:57:59Z");
    expect(suggestMeetingStart(now)).toEqual({
      date: "2026-03-08", time: "03:05", instant: Date.parse("2026-03-08T07:05:00Z"),
    });
    expect(readMeetingStart("2026-03-08", "02:30", now)).toMatchObject({
      ok: false, field: "time", error: expect.stringContaining("does not exist"),
    });
  });
});

describe("meeting form validation", () => {
  it("rejects an expired form and accepts an on-grid manual choice less than five minutes away", () => {
    vi.stubEnv("TZ", "UTC");
    const suggestion = suggestMeetingStart(Date.parse("2026-12-09T08:12:05Z"));
    const { date, time, instant } = suggestion;
    expect(readMeetingStart(date, time, instant, suggestion)).toMatchObject({ ok: false, field: "time" });
    expect(readMeetingStart(date, time, instant + 86_400_000, suggestion)).toMatchObject({ ok: false, field: "date" });
    expect(readMeetingStart(date, time, instant - 1)).toEqual({ ok: true, start: new Date(instant), offset: "UTC+00:00" });
  });

  it.each([
    ["", "09:05"], ["2026-2-01", "09:05"], ["2026-02-29", "09:05"], ["2026-04-31", "09:05"],
    ["2026-03-10", ""], ["2026-03-10", "24:00"], ["2026-03-10", "09:60"], ["2026-03-10", "09:05:34"],
    ["2026-03-10", "9:05"], ["2026-03-10", "09:04"], ["2026-03-10", "09:06"],
  ])("does not normalize or round %s %s", (date, time) => {
    expect(readMeetingStart(date, time, 0).ok).toBe(false);
  });
});

describe("meeting form across machine timezone changes", () => {
  it("reads only the accepted instant and leaves a repeated-hour suggestion intact", () => {
    vi.stubEnv("TZ", "America/New_York");
    const now = Date.parse("2026-11-01T05:57:01Z");
    const field = new MeetingStartField(now);
    const { date, time, instant } = field.suggested;
    expect(field.checkedInstant(date, time, now)).toBeUndefined();
    field.check(date, time, now);
    expect(field.checkedInstant(date, time, now)).toBe(instant);
    expect(field.checkedInstant(date, "01:10", now)).toBeUndefined();
    expect(field.checkedInstant("2026-11-02", time, now)).toBeUndefined();
    expect(field.checkedInstant(date, time, instant)).toBeUndefined();
    expect(field.check(date, time, now).result).toMatchObject({ ok: true, start: new Date(instant) });
    field.check(date, time, now, true);
    expect(field.checkedInstant(date, time, now)).toBeUndefined();
  });

  it("invalidates comparison across a same-offset device zone change and an unconfirmed start", () => {
    vi.stubEnv("TZ", "Europe/Paris");
    const now = Date.parse("2027-01-01T03:00Z");
    const field = new MeetingStartField(now);
    const date = "2027-01-02", time = "09:30";
    field.check(date, time, now, true);
    expect(field.checkedInstant(date, time, now)).toBe(Date.parse("2027-01-02T08:30Z"));
    vi.stubEnv("TZ", "Europe/Berlin");
    expect(field.checkedInstant(date, time, now)).toBeUndefined();
    vi.stubEnv("TZ", "UTC");
    expect(field.checkedInstant(date, time, now)).toBeUndefined();
    expect(field.check(date, time, now).changedZone).toBe(true);
    expect(field.checkedInstant(date, time, now)).toBeUndefined();
    expect(field.check(date, time, now).changedZone).toBe(false);
    expect(field.checkedInstant(date, time, now)).toBe(Date.parse("2027-01-02T09:30Z"));
  });

  it("discards the last valid comparison on a spring gap", () => {
    vi.stubEnv("TZ", "America/New_York");
    const now = Date.parse("2026-03-08T05:00Z");
    const field = new MeetingStartField(now);
    const date = "2026-03-08";
    field.check(date, "01:30", now, true);
    expect(field.checkedInstant(date, "01:30", now)).toBeDefined();
    field.check(date, "02:30", now, true);
    expect(field.checkedInstant(date, "01:30", now)).toBeUndefined();
    expect(field.checkedInstant(date, "02:30", now)).toBeUndefined();
  });

  it("requires a second confirmation before sending a different instant for the same manual choice", () => {
    vi.stubEnv("TZ", "Asia/Kolkata");
    const now = Date.parse("2026-12-25T02:00:00Z");
    const form = new MeetingStartField(now);
    const first = form.check("2026-12-26", "09:20", now, true);
    expect(first.changedZone).toBe(false);
    expect(first.result).toEqual({ ok: true, start: new Date("2026-12-26T03:50Z"), offset: "UTC+05:30" });
    vi.stubEnv("TZ", "UTC");
    const changed = form.check(first.date, first.time, now);
    expect(changed).toMatchObject({ date: first.date, time: first.time, changedZone: true });
    expect(changed.result).toEqual({ ok: true, start: new Date("2026-12-26T09:20Z"), offset: "UTC+00:00" });
    expect(form.check(first.date, first.time, now)).toEqual({ ...changed, changedZone: false });
    vi.stubEnv("TZ", "Asia/Kathmandu");
    expect(form.check(first.date, first.time, now).changedZone).toBe(true);
    expect(form.check(first.date, "09:25", now, true).changedZone).toBe(false);
  });

  it("updates the displayed date and offset for an untouched suggestion without changing its instant", () => {
    vi.stubEnv("TZ", "Asia/Kolkata");
    const now = Date.parse("2026-12-25T20:03:00Z");
    const form = new MeetingStartField(now);
    expect(form.suggested).toMatchObject({ date: "2026-12-26", time: "01:40" });
    vi.stubEnv("TZ", "UTC");
    const revised = form.check(form.suggested.date, form.suggested.time, now);
    expect(revised).toEqual({
      date: "2026-12-25", time: "20:10", changedZone: true,
      result: { ok: true, start: new Date(form.suggested.instant), offset: "UTC+00:00" },
    });
    expect(form.check(revised.date, revised.time, now)).toEqual({ ...revised, changedZone: false });
    expect(form.check(revised.date, revised.time, form.suggested.instant).result.ok).toBe(false);
  });

  it("retains manual provenance even if a repeated label matches the original suggestion", () => {
    vi.stubEnv("TZ", "America/New_York");
    const now = Date.parse("2026-11-01T05:57:01Z");
    const form = new MeetingStartField(now);
    const { date, time } = form.suggested;
    expect(form.check(date, time, now).result).toMatchObject({ ok: true, offset: "UTC-05:00" });
    expect(form.check(date, time, now, true).result).toMatchObject({ ok: false });
    expect(form.check(date, time, now).result).toMatchObject({ ok: false });
  });
});
