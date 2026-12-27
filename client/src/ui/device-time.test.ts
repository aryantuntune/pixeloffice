// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountAttendance } from "./attendance";
import { deviceTimeLabels } from "./device-time";
import { createHud } from "./hud";
import { Store } from "./state";

const NativeFormat = Intl.DateTimeFormat;

describe("device times in a mounted office", () => {
  const root = document.createElement("div");
  const callbacks = {
    onSetStatus: vi.fn(), onJoinEvent: vi.fn(), onLeaveEvent: vi.fn(),
    onJoinMeeting: vi.fn(), onLeaveMeeting: vi.fn(), onSendChat: vi.fn(),
    onLeaveGame: vi.fn(), onGameInput: vi.fn(),
  };
  let store: Store;
  let hud: ReturnType<typeof createHud>;
  let widget: ReturnType<typeof mountAttendance> | undefined;
  let zone: string, locale: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T15:00:00Z"));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    zone = "UTC";
    locale = "en-US";
    // Change only the device defaults. Native Intl still applies each zone's rules.
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
      return new NativeFormat(locales ?? locale, { timeZone: zone, ...options });
    });
    document.body.append(root);
    store = new Store("self");
    hud = createHud(root, store, callbacks);
  });

  afterEach(() => {
    widget?.destroy();
    widget = undefined;
    hud.destroy();
    root.replaceChildren();
    root.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const text = (selector: string) => root.querySelector(selector)!.textContent!.replace(/\s+/g, " ");
  const start = () => text(".meeting-detail strong");
  const duration = () => text(".meeting-detail:nth-child(2) strong");
  const invitation = () => root.querySelector<HTMLButtonElement>(".hud-meeting-btn")!;
  const offer = (startTime: number, endTime: number) => ({
    id: "fixture", title: "Planning", roomName: "Atlas", startTime, endTime, participantIds: ["self"],
  });

  it.each([
    ["2026-01-16", "5:30 AM", "10:30 PM", "6:30 AM"],
    ["2026-07-16", "6:30 AM", "11:30 PM", "7:30 AM"],
  ])("uses the offset at the instant on %s on redraw and poll", async (date, toronto, previous, end) => {
    const ms = (time: string) => Date.parse(date + "T" + time + ":00Z");
    const meeting = Object.freeze(offer(ms("10:30"), ms("11:30")));
    store.setMeeting(meeting);
    hud.render();
    const join = invitation();
    join.focus();
    const snapshot = {
      userId: "self", statusConfirmed: true, status: "CHECKED_OUT", lastActionAtMs: null,
      lastCheckInMs: ms("03:30"), lastCheckOutMs: ms("11:30"),
    };
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json(snapshot));
    widget = mountAttendance(root, {
      userId: "self", sessionId: "current", fetchBase: "https://office.test", fetchFn, pollMs: 1000,
      isCurrent: () => true, review: { required: false }, onOpenChange: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(0);
    const verify = (meetingStart: string, first: string, last: string) => {
      expect(start()).toBe(meetingStart);
      expect(duration()).toBe("1h");
      expect(text(".attendance-time-in")).toContain(first);
      expect(text(".attendance-time-out")).toContain(last);
      expect(text(".attendance-elapsed")).toContain("8h 0m");
      expect(store.get().myMeeting).toBe(meeting);
      expect(invitation()).toBe(join);
      expect(document.activeElement).toBe(join);
    };
    verify("10:30 AM", "3:30 AM", "11:30 AM");
    const card = root.querySelector(".meeting-card");
    hud.render();
    expect(root.querySelector(".meeting-card")).toBe(card);
    zone = "Asia/Kolkata";
    hud.render();
    await vi.advanceTimersByTimeAsync(1000);
    verify("4:00 PM", "9:00 AM", "5:00 PM");
    // Puerto Rico and Toronto agree in July (the device's current offset)
    // but differ for the winter meeting and attendance instants.
    zone = "America/Puerto_Rico";
    hud.render();
    await vi.advanceTimersByTimeAsync(1000);
    verify("6:30 AM", "11:30 PM", "7:30 AM");
    zone = "America/Toronto";
    hud.render();
    await vi.advanceTimersByTimeAsync(1000);
    verify(toronto, previous, end);
    locale = "en-GB";
    hud.render();
    await vi.advanceTimersByTimeAsync(1000);
    const clock24 = new NativeFormat(locale, { timeZone: zone, hour: "numeric", minute: "2-digit" });
    expect(start()).toBe(clock24.format(meeting.startTime));
    expect(text(".attendance-time-in")).toContain(clock24.format(snapshot.lastCheckInMs));
    expect(text(".attendance-time-in")).not.toMatch(/AM|PM/);
    fetchFn.mockResolvedValueOnce(Response.json({ ...snapshot, statusConfirmed: false }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(text(".attendance-time-in")).toBe("");
    expect(text(".attendance-time-out")).toBe("");
    expect(text(".attendance-elapsed")).toBe("");
    expect(fetchFn).toHaveBeenCalledTimes(6);
    for (const [, init] of fetchFn.mock.calls) expect(init?.method ?? "GET").toBe("GET");
    expect(callbacks.onJoinMeeting).not.toHaveBeenCalled();
    expect(callbacks.onLeaveMeeting).not.toHaveBeenCalled();
  });

  it("shares one formatter per batch and skips missing or unrepresentable instants", () => {
    vi.mocked(Intl.DateTimeFormat).mockClear();
    expect(deviceTimeLabels(undefined, NaN, 9e15)).toEqual([undefined, undefined, undefined]);
    expect(Intl.DateTimeFormat).not.toHaveBeenCalled();
    expect(deviceTimeLabels(0, 3_600_000).map(time => time?.replace(/\s+/g, " ")))
      .toEqual(["12:00 AM", "1:00 AM"]);
    expect(Intl.DateTimeFormat).toHaveBeenCalledTimes(1);
  });

  it("keeps a valid epoch zero and renders unavailable times safely", () => {
    store.setMeeting(offer(0, Number.NaN));
    hud.render();
    expect(start()).toBe("12:00 AM");
    expect(duration()).toBe("Unavailable");
    store.setMeeting(offer(9e15, Infinity));
    hud.render();
    expect(start()).toBe("Unavailable");
    expect(duration()).toBe("Unavailable");
    store.setMeeting(null);
    hud.render();
    expect(root.querySelector(".meeting-detail")).toBeNull();
  });
});
