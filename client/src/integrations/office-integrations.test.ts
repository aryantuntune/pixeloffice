import { describe, expect, it, vi } from "vitest";
import { absentLegacyRoute, integrationPolicy, linkedHrForOfficeLogout, OfficeIntegrationWidgets } from "./office-integrations";

describe("WELCOME optional integration policy", () => {
  it("interprets every boolean independently, unknown does not inherit another flag", () => {
    expect(integrationPolicy(undefined)).toEqual({});
    expect(integrationPolicy({ attendance: false, hrSignIn: true })).toEqual({ attendance: false, hrSignIn: true });
    expect(integrationPolicy({ attendance: "false", hrSignIn: null, googleCalendar: true })).toEqual({ googleCalendar: true });
    expect(integrationPolicy({ attendance: true, googleCalendar: false, hrSignIn: false }))
      .toEqual({ attendance: true, googleCalendar: false, hrSignIn: false });
  });
  it("only a definitive legacy absent-route error is absence", () => {
    expect(absentLegacyRoute(404, { error: "Not found" })).toBe(true);
    for (const status of [401, 403, 429, 500, 503, 0]) expect(absentLegacyRoute(status, { error: "Not found" })).toBe(false);
    expect(absentLegacyRoute(404, { error: "Unknown session" })).toBe(false);
    expect(absentLegacyRoute(404, { error: "Not found", code: "unknown_session" })).toBe(false);
    expect(absentLegacyRoute(404, null)).toBe(false);
  });
  it("only explicitly available/legacy HR-linked identities can request HR logout", () => {
    expect(linkedHrForOfficeLogout("greythr:employee", { hrSignIn: false })).toBe(false);
    expect(linkedHrForOfficeLogout("greythr:employee", {})).toBe(true);
    expect(linkedHrForOfficeLogout("greythr:employee", { hrSignIn: true })).toBe(true);
    expect(linkedHrForOfficeLogout("google:employee", { hrSignIn: true })).toBe(false);
    expect(linkedHrForOfficeLogout("greythr:", { hrSignIn: true })).toBe(false);
  });
  it("owns both widgets for exactly one welcome and retires before replacing", () => {
    const owner = new OfficeIntegrationWidgets(), calls: string[] = [];
    const factories = (id: string) => ({
      calendar: vi.fn(() => { calls.push("calendar:" + id); return { destroy: () => calls.push("destroy calendar:" + id) }; }),
      attendance: vi.fn(() => { calls.push("attendance:" + id); return { destroy: () => calls.push("destroy attendance:" + id) }; }),
    });
    const disabled = factories("disabled");
    owner.replace({ attendance: false, googleCalendar: false }, disabled);
    expect(disabled.calendar).not.toHaveBeenCalled();
    expect(disabled.attendance).not.toHaveBeenCalled();
    owner.replace({ attendance: true, googleCalendar: false }, factories("first"));
    owner.replace({ attendance: false, googleCalendar: true }, factories("second"));
    owner.replace({}, factories("legacy"));
    owner.dispose(); owner.dispose();
    expect(calls).toEqual([
      "attendance:first", "destroy attendance:first",
      "calendar:second", "destroy calendar:second",
      "calendar:legacy", "attendance:legacy", "destroy attendance:legacy", "destroy calendar:legacy",
    ]);
  });
  it("invalidates the exact attendance lock generation before disposal or disable", () => {
    const owner = new OfficeIntegrationWidgets();
    const sink = vi.fn();
    const notify: ((open: boolean) => void)[] = [];
    const destroy = vi.fn();
    const factories = {
      calendar: () => { throw Error("Disabled"); },
      attendance: (onOpenChange: (open: boolean) => void) => {
        notify.push(onOpenChange);
        return { destroy: () => { destroy(); onOpenChange(false); } };
      },
    };
    owner.replace({ attendance: true, googleCalendar: false }, factories, sink);
    notify[0](true); notify[0](true);
    owner.replace({ attendance: true, googleCalendar: false }, factories, sink);
    notify[1](true);
    notify[0](false); notify[0](true);
    expect(sink.mock.calls).toEqual([[true], [false], [true]]);
    owner.replace({ attendance: false, googleCalendar: false }, factories, sink);
    notify[1](true); owner.dispose();
    expect(sink.mock.calls).toEqual([[true], [false], [true], [false]]);
    expect(destroy).toHaveBeenCalledTimes(2);
  });

});
