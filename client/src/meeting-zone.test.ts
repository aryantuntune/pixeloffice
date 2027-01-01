import { afterEach, describe, expect, it, vi } from "vitest";
import { compareMeetingStart, supportedZones, zoneMatches } from "./meeting-zone";

afterEach(() => vi.restoreAllMocks());

describe("comparison zones", () => {
  it("starts with UTC, bounds broad matches and accepts readable city names", () => {
    const zones = supportedZones();
    expect(zoneMatches("", zones).choices).toEqual(["UTC"]);
    const many = zoneMatches("America", zones);
    expect(many.total).toBeGreaterThan(many.choices.length);
    expect(many.choices).toHaveLength(8);
    expect(zoneMatches("  NEW York ", zones).choices).toContain("America/New_York");
    expect(zoneMatches("asia/tokyo", zones).choices[0]).toBe("Asia/Tokyo");
    expect(zoneMatches("UTC", ["UTC"]).choices).toEqual(["UTC"]);
    expect(zoneMatches("no-such-place", zones)).toEqual({ choices: [], total: 0 });
    expect(zoneMatches("+05:30", zones).choices).toEqual([]);
  });

  it("accepts an explicit alias and an exact ID when enumeration is unavailable", () => {
    const names = ["Asia/Kolkata", "America/Toronto"];
    expect(zoneMatches("Asia/Calcutta", names)).toEqual({ choices: ["Asia/Calcutta"], total: 1 });
    vi.spyOn(Intl, "supportedValuesOf").mockImplementation(() => { throw new RangeError("Unavailable"); });
    expect(supportedZones()).toEqual([]);
    expect(zoneMatches("America/Toronto", supportedZones())).toEqual({ choices: ["America/Toronto"], total: 1 });
    expect(zoneMatches("Asia/Kolkata", []).choices).toEqual(["Asia/Kolkata"]);
    expect(zoneMatches("Toronto", []).choices).toEqual([]);
    expect(zoneMatches("", []).choices).toEqual(["UTC"]);
  });
});

describe("one proposed instant", () => {
  it.each([
    ["2027-12-31T20:15Z", "Asia/Kolkata", "Saturday, 1 January 2028", "01:45", "UTC+05:30"],
    ["2028-01-01T01:15Z", "America/Toronto", "Friday, 31 December 2027", "20:15", "UTC-05:00"],
    ["2027-07-01T01:15Z", "America/Toronto", "Wednesday, 30 June 2027", "21:15", "UTC-04:00"],
    ["2027-11-07T05:05Z", "America/New_York", "Sunday, 7 November 2027", "01:05", "UTC-04:00"],
    ["2027-11-07T06:05Z", "America/New_York", "Sunday, 7 November 2027", "01:05", "UTC-05:00"],
    ["2027-03-01T18:15Z", "Asia/Kathmandu", "Tuesday, 2 March 2027", "00:00", "UTC+05:45"],
    ["2027-03-01T18:15Z", "UTC", "Monday, 1 March 2027", "18:15", "UTC+00:00"],
  ])("displays the local day and offset of %s in %s", (iso, id, day, time, offset) => {
    const text = compareMeetingStart(Date.parse(iso), id);
    expect(text?.replace(",", "")).toContain(day.replace(",", ""));
    expect(text).toContain(time);
    expect(text).toContain(id);
    expect(text).toContain(offset);
  });

  it("disambiguates the instant in UTC when a numeric offset is unavailable", () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts").mockReturnValue([]);
    const text = compareMeetingStart(Date.parse("2027-11-07T06:05Z"), "America/New_York");
    expect(text).toContain("01:05");
    expect(text).toContain("2027-11-07 06:05 UTC");
  });

  it("does not silently substitute the device zone for an unsupported ID", () => {
    expect(compareMeetingStart(0, "Invalid/Example")).toBeUndefined();
    expect(compareMeetingStart(NaN, "UTC")).toBeUndefined();
  });
});
