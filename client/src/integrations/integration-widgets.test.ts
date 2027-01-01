// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubDialogs } from "../ui/dialog-fixture";
import { mountAttendance } from "../ui/attendance";
import { mountCalendarConnect } from "../ui/calendar-connect";
import { Toasts } from "../ui/toasts";
import { OfficeIntegrationWidgets } from "./office-integrations";
import { OfficeInputLocks } from "../input-locks";

const base = "https://office.example.invalid";
const status = (connected = false) => Response.json({ connected });
const attendanceStatus = (userId = "employee", extra: object = {}) => Response.json({
  userId, status: "NOT_CHECKED_IN", lastActionAtMs: null, greythrConnected: true, statusConfirmed: true, ...extra,
});
const missing = () => Response.json({ error: "Not found" }, { status: 404 });
const unknownSession = () => Response.json({ error: "Unknown session" }, { status: 404 });
const delay = () => {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(r => { resolve = r; });
  return { promise, resolve };
};
let parent: HTMLElement;
const widgets: { destroy(): void }[] = [];
const keep = <T extends { destroy(): void }>(value: T): T => { widgets.push(value); return value; };
const settle = async () => { await vi.advanceTimersByTimeAsync(0); };
const attendance = (fetchFn: typeof fetch, overrides: Partial<Parameters<typeof mountAttendance>[1]> = {}) =>
  keep(mountAttendance(parent, {
    fetchBase: base, sessionId: "session/one", token: "first", userId: "employee",
    isCurrent: () => true, review: { required: false }, onOpenChange: () => {},
    fetchFn, ...overrides,
  }));
const calendar = (fetchFn: typeof fetch, overrides: Partial<Parameters<typeof mountCalendarConnect>[1]> = {}) =>
  keep(mountCalendarConnect(parent, {
    fetchBase: base, sessionId: "session/one", token: "first", isCurrent: () => true, fetchFn, ...overrides,
  }));
beforeEach(() => {
  vi.useFakeTimers();
  parent = document.createElement("div"); document.body.appendChild(parent);
});
afterEach(() => {
  for (const widget of widgets.splice(0)) widget.destroy();
  parent.remove();
  vi.useRealTimers();
});

describe("real DOM optional integration widget lifecycle", () => {
  it("explicit false creates no widget/control, timer, key listener or fetch over two idle intervals", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const events = vi.spyOn(window, "addEventListener");
    try {
      attendance(fetchFn, { offered: false });
      calendar(fetchFn, { offered: false });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(parent.childElementCount).toBe(0);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(events).not.toHaveBeenCalled();
    } finally { events.mockRestore(); }
  });

  it("legacy exact not-found discovers once, removes absent widgets and all poll timers", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => missing());
    const a = attendance(fetchFn); const c = calendar(fetchFn);
    await settle();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(parent.childElementCount).toBe(0);
    await vi.advanceTimersByTimeAsync(45_000);
    await a.refresh(); await c.refresh();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, undefined])("mounts attendance with retryable session error and preserves its one poll, offered=%s", async offered => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(unknownSession())
      .mockResolvedValueOnce(attendanceStatus()).mockResolvedValueOnce(attendanceStatus());
    attendance(fetchFn, { offered });
    await settle();
    expect(parent.querySelector<HTMLElement>(".attendance-widget")?.hidden).toBe(false);
    expect(parent.querySelector<HTMLElement>(".attendance-refresh")?.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(parent.querySelector<HTMLButtonElement>(".attendance-check-in")?.disabled).toBe(false);
    for (const [path, init] of fetchFn.mock.calls) {
      expect(new URL(String(path)).pathname).toBe("/api/hr/status");
      expect(init?.method).toBe("GET");
    }
    expect(vi.getTimerCount()).toBe(1);
  });

  it("explicit true remains offered even after the server replies not-found", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(missing()).mockResolvedValueOnce(attendanceStatus());
    attendance(fetchFn, { offered: true });
    await settle();
    expect(parent.querySelector<HTMLElement>(".attendance-widget")?.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(parent.querySelector<HTMLButtonElement>(".attendance-check-in")?.disabled).toBe(false);
  });

  it("keeps legacy controls retryable when a mounted service adds detail to a 404", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ error: "Not found", code: "unknown_session" }, { status: 404 }));
    attendance(fetchFn);
    const widget = calendar(fetchFn);
    await settle();
    expect(parent.querySelector<HTMLElement>(".attendance-refresh")?.hidden).toBe(false);
    expect(parent.querySelector(".calendar-connect-label")?.textContent).toBe("Calendar status unavailable");
    await widget.refresh();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(fetchFn.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
  });

  // jsdom does not synthesize the native button click. Apply that default only
  // when the cancelable activation event reaches the browser uncanceled.
  function activate(button: HTMLButtonElement, key: string, repeat = false, type = "keydown") {
    const allowed = button.dispatchEvent(new KeyboardEvent(type, { key, repeat, bubbles: true, cancelable: true }));
    if (allowed && ((key === "Enter" && type === "keydown") || (key === " " && type === "keyup"))) button.click();
    return allowed;
  }

  it("requires a new press on the chosen location, including after canceling and reopening", async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(attendanceStatus("employee", {
        allowLocationSelection: true, locations: [{ id: 3, description: "Remote" }, { id: 7, description: "Office" }],
      })).mockResolvedValueOnce(missing());
    attendance(fetchFn);
    await settle();
    const get = (s: string) => parent.querySelector<HTMLButtonElement>(s)!;
    stubDialogs(parent);
    const start = get(".attendance-check-in");
    activate(start, "Enter");
    const first = get(".is-preferred");
    expect(document.activeElement).toBe(first);
    expect(activate(first, "Enter", true)).toBe(false);
    expect(activate(first, " ", true)).toBe(false);
    expect(activate(first, " ", false, "keyup")).toBe(false);
    get(".attendance-modal-cancel:not(.attendance-reconnect-cancel)").click();
    expect(activate(start, "Enter", true)).toBe(false);
    expect(get(".is-preferred")).toBeNull();
    start.click();
    first.click();
    const remote = get(".attendance-loc-option");
    expect(fetchFn).toHaveBeenCalledOnce();
    activate(remote, "Enter");
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[1]![0]).toBe(base + "/api/hr/check-in");
    expect(JSON.parse(fetchFn.mock.calls[1]![1]!.body as string).attLocation).toBe(3);
  });

  it("keeps a held Enter from confirming or rearming checkout after Escape or expiry", async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(attendanceStatus("employee", { status: "CHECKED_IN" }))
      .mockResolvedValueOnce(missing());
    attendance(fetchFn);
    await settle();
    const button = parent.querySelector<HTMLButtonElement>(".attendance-check-out")!;
    activate(button, "Enter");
    await vi.advanceTimersByTimeAsync(3900);
    expect(activate(button, "Enter", true)).toBe(false);
    expect(button.textContent).toBe("Confirm check out");
    await vi.advanceTimersByTimeAsync(100);
    expect(activate(button, "Enter", true)).toBe(false);
    expect(button.textContent).toBe("Check out");
    activate(button, "Enter");
    activate(button, "Escape");
    expect(activate(button, "Enter", true)).toBe(false);
    expect(button.textContent).toBe("Check out");
    activate(button, "Enter");
    expect(fetchFn).toHaveBeenCalledOnce();
    activate(button, "Enter");
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[1]![0]).toBe(base + "/api/hr/check-out");
  });

  it("expires the checkout decision even if the timer callback has not run yet", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(attendanceStatus("employee", { status: "CHECKED_IN" }));
    attendance(fetchFn);
    await settle();
    const button = parent.querySelector<HTMLButtonElement>(".attendance-check-out")!;
    button.click();
    activate(button, " ");
    const late = performance.now() + 4000;
    const clock = vi.spyOn(performance, "now").mockReturnValue(late);
    try {
      expect(activate(button, " ", false, "keyup")).toBe(false);
      button.click();
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(button.textContent).toBe("Confirm check out");
    } finally {
      clock.mockRestore();
    }
  });

  it("requires Space to start on the same button in the same confirmation window", async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(attendanceStatus("employee", { status: "CHECKED_IN" }))
      .mockResolvedValueOnce(missing());
    attendance(fetchFn);
    await settle();
    const button = parent.querySelector<HTMLButtonElement>(".attendance-check-out")!;
    button.focus();
    activate(button, " ");
    activate(button, "Escape");
    expect(activate(button, " ", false, "keyup")).toBe(false);
    activate(button, " ");
    button.blur();
    button.focus();
    expect(activate(button, " ", false, "keyup")).toBe(false);
    button.click();
    activate(button, " ");
    await vi.advanceTimersByTimeAsync(4000);
    expect(activate(button, " ", false, "keyup")).toBe(false);
    expect(button.textContent).toBe("Check out");
    activate(button, " ");
    expect(activate(button, " ", true)).toBe(false);
    expect(activate(button, " ", false, "keyup")).toBe(true);
    expect(button.textContent).toBe("Confirm check out");
    expect(fetchFn).toHaveBeenCalledOnce();
    activate(button, " ");
    activate(button, " ", false, "keyup");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("does not carry a held activation into a replacement account or a direct check-in", async () => {
    const oldFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(attendanceStatus());
    const old = attendance(oldFetch);
    await settle();
    const button = () => parent.querySelector<HTMLButtonElement>(".attendance-check-in")!;
    const previous = button();
    activate(previous, " ");
    old.destroy();
    const nextFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(attendanceStatus("other")).mockResolvedValueOnce(missing());
    attendance(nextFetch, { sessionId: "next", userId: "other" });
    await settle();
    previous.click();
    expect(activate(button(), "Enter", true)).toBe(false);
    expect(activate(button(), " ", false, "keyup")).toBe(false);
    expect(oldFetch).toHaveBeenCalledOnce();
    expect(nextFetch).toHaveBeenCalledOnce();
    button().click();
    expect(nextFetch).toHaveBeenCalledTimes(2);
  });

  it("clears only the local checkout confirmation without a POST or a new status read", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(attendanceStatus("employee", { status: "CHECKED_IN" }));
    const owner = new OfficeIntegrationWidgets(); keep({ destroy: () => owner.dispose() });
    owner.replace({ attendance: true, googleCalendar: false }, {
      calendar: () => { throw Error("Calendar disabled"); },
      attendance: () => mountAttendance(parent, {
        fetchBase: base, sessionId: "fixture", userId: "employee", token: "fixture",
        offered: true, isCurrent: () => true, review: { required: false }, onOpenChange: () => {}, fetchFn,
      }),
    });
    await settle();
    const checkout = parent.querySelector<HTMLButtonElement>(".attendance-check-out")!;
    checkout.click();
    expect(checkout.textContent).toBe("Confirm check out");
    owner.clearAttendanceConfirmation();
    expect(checkout.textContent).toBe("Check out");
    expect(fetchFn).toHaveBeenCalledOnce();
    owner.dispose();
    owner.clearAttendanceConfirmation();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["location", "reconnect"] as const)("retiring a %s overlay releases its exact lock and detached handlers cannot unlock the next owner", async retiredKind => {
    const owner = new OfficeIntegrationWidgets();
    keep({ destroy: () => owner.dispose() });
    const locks = new OfficeInputLocks();
    const observe = vi.fn();
    locks.attach({ setInputLocked: observe });
    const lockSink = (open: boolean) => locks.set("attendance", open);
    const disabledCalendar = () => { throw Error("Calendar disabled"); };
    const policy = { attendance: true, googleCalendar: false };
    const workLocations = { allowLocationSelection: true, locations: [{ id: 7, description: "Fixture office" }] };
    let oldCurrent = true;
    const oldFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(attendanceStatus("employee", retiredKind === "location"
      ? workLocations : { greythrConnected: false }));
    let retired!: ReturnType<typeof mountAttendance>;
    owner.replace(policy, {
      calendar: disabledCalendar,
      attendance: onOpenChange => retired = mountAttendance(parent, {
        fetchBase: base, sessionId: "old", token: "old", userId: "employee",
        offered: true, isCurrent: () => oldCurrent, review: { required: false },
        onOpenChange, fetchFn: oldFetch,
      }),
    }, lockSink);
    stubDialogs(parent);
    await settle();
    parent.querySelector<HTMLButtonElement>(retiredKind === "location"
      ? ".attendance-check-in" : ".attendance-reconnect-banner-btn")!.click();
    expect(locks.locked).toBe(true);
    const retiredLocation = parent.querySelector<HTMLElement>(".attendance-modal-overlay:not(.attendance-reconnect-overlay)")!;
    const retiredReconnect = parent.querySelector<HTMLElement>(".attendance-reconnect-overlay")!;
    const cancel = retiredLocation.querySelector<HTMLButtonElement>(".attendance-modal-cancel")!;
    const reconnectCancel = retiredReconnect.querySelector<HTMLButtonElement>(".attendance-reconnect-cancel")!;
    const staleOption = retiredLocation.querySelector<HTMLButtonElement>(".attendance-loc-option");
    const staleForm = retiredReconnect.querySelector<HTMLFormElement>("form")!;
    const staleInput = staleForm.querySelector<HTMLInputElement>("input")!;

    // A room may retire before the old widget is destroyed. Its handlers must
    // already be inert, and the controller must release only its registration.
    oldCurrent = false;
    cancel.click(); reconnectCancel.click();
    expect(locks.locked).toBe(true);
    const nextFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(attendanceStatus("next", workLocations));
    owner.replace(policy, {
      calendar: disabledCalendar,
      attendance: onOpenChange => mountAttendance(parent, {
        fetchBase: base, sessionId: "new", token: "new", userId: "next",
        offered: true, isCurrent: () => true, review: { required: false },
        onOpenChange, fetchFn: nextFetch,
      }),
    }, lockSink);
    expect(locks.locked).toBe(false);
    expect(retiredLocation.isConnected).toBe(false);
    stubDialogs(parent);
    await settle();
    parent.querySelector<HTMLButtonElement>(".attendance-check-in")!.click();
    expect(locks.locked).toBe(true);
    const nextOverlay = parent.querySelector<HTMLDialogElement>(".attendance-modal-overlay:not(.attendance-reconnect-overlay)")!;
    expect(nextOverlay.open).toBe(true);

    cancel.click(); reconnectCancel.click(); retiredLocation.click(); retiredReconnect.click();
    staleOption?.click();
    // A retained form must not send or display an error in the new session.
    staleInput.value = "synthetic";
    staleForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    retired.destroy(); retired.clearConfirmation(); await retired.refresh();
    await settle();
    expect(locks.locked).toBe(true);
    expect(nextOverlay.open).toBe(true);
    expect(oldFetch).toHaveBeenCalledOnce();
    expect(nextFetch).toHaveBeenCalledOnce();
    expect(observe.mock.calls.map(([locked]) => locked)).toEqual([false, true, false, true]);

    nextOverlay.querySelector<HTMLButtonElement>(".attendance-modal-cancel")!.click();
    expect(nextOverlay.open).toBe(false);
    expect(locks.locked).toBe(false);
    expect(observe.mock.calls.map(([locked]) => locked)).toEqual([false, true, false, true, false]);
    owner.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not offer reconnect against an explicitly absent HR login endpoint", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(attendanceStatus("employee", { greythrConnected: false }));
    attendance(fetchFn, { offered: true, hrSignInOffered: false });
    await settle();
    expect(parent.querySelector<HTMLElement>(".attendance-reconnect-banner")?.hidden).toBe(true);
    expect(parent.querySelector<HTMLElement>(".attendance-refresh")?.hidden).toBe(false);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it.each([401, 403, 429, 503, 404])("Calendar does not infer a disconnected grant from HTTP %s", async code => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: "Not found" }, { status: code }))
      .mockResolvedValueOnce(status(false));
    const navigate = vi.fn();
    calendar(fetchFn, { offered: true, navigate });
    await settle();
    expect(parent.querySelector(".calendar-connect-label")?.textContent).toBe("Calendar status unavailable");
    const actions = Array.from(parent.querySelectorAll<HTMLButtonElement>("button:not([hidden])"));
    expect(actions.map(btn => btn.textContent)).toEqual(["Check status"]);
    actions[0].click();
    await settle();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(parent.querySelector(".calendar-connect-label")?.textContent).toContain("Sign in with Google");
    expect(navigate).not.toHaveBeenCalled();
    parent.querySelector<HTMLButtonElement>(".calendar-connect-btn:not([hidden])")!.click();
    expect(navigate).toHaveBeenCalledWith(base + "/api/auth/google/calendar/connect?sessionId=session%2Fone");
  });

  it("a reconnect/account replacement aborts both old reads; even late answers never touch new widgets", async () => {
    const owner = new OfficeIntegrationWidgets(); keep({ destroy: () => owner.dispose() });
    const oldA = delay(), oldC = delay();
    const priorFetch = vi.fn<typeof fetch>().mockReturnValueOnce(oldC.promise).mockReturnValueOnce(oldA.promise);
    let active = true;
    const prior = {
      calendar: () => mountCalendarConnect(parent, { fetchBase: base, sessionId: "old", token: "old", isCurrent: () => active, fetchFn: priorFetch }),
      attendance: () => mountAttendance(parent, { fetchBase: base, sessionId: "old", userId: "employee", token: "old", review: { required: false }, isCurrent: () => active, onOpenChange: () => {}, fetchFn: priorFetch }),
    };
    owner.replace({ attendance: true, googleCalendar: true }, prior);
    expect(priorFetch).toHaveBeenCalledTimes(2);
    active = false;
    const nextFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(status(false)).mockResolvedValueOnce(attendanceStatus("next"));
    owner.replace({ attendance: true, googleCalendar: true }, {
      calendar: () => mountCalendarConnect(parent, { fetchBase: base, sessionId: "new", token: "new", isCurrent: () => true, fetchFn: nextFetch }),
      attendance: () => mountAttendance(parent, { fetchBase: base, sessionId: "new", userId: "next", token: "new", review: { required: false }, isCurrent: () => true, onOpenChange: () => {}, fetchFn: nextFetch }),
    });
    expect(priorFetch.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
    oldA.resolve(attendanceStatus("employee", { status: "CHECKED_IN" }));
    oldC.resolve(status(true));
    await settle();
    expect(parent.querySelectorAll(".attendance-widget")).toHaveLength(1);
    expect(parent.querySelectorAll(".calendar-connect")).toHaveLength(1);
    expect(parent.querySelector(".calendar-connect-label")?.textContent).toContain("Sign in with Google");
    expect(parent.querySelector(".attendance-status-text")?.textContent).toBe("Not checked in");
    expect(nextFetch.mock.calls.every(([, init]) => (init?.headers as Record<string,string>)?.Authorization === "Bearer new")).toBe(true);
    owner.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(parent.childElementCount).toBe(0);
  });

  it("labels a connected grant without claiming calendar data is fresh", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(status(true));
    calendar(fetchFn, { offered: true });
    await settle();
    expect(parent.querySelector(".calendar-connect-label")?.textContent).toBe("Google Workspace connected");
    expect(parent.querySelector(".calendar-connect-label")?.textContent).not.toContain("synced");
  });

  it("keeps Check status focused through a pending read, a changed grant, an error and recovery", async () => {
    const pending = delay();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(status(true))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(status(true));
    const navigate = vi.fn();
    calendar(fetchFn, { offered: true, navigate });
    await settle();
    const check = parent.querySelector<HTMLButtonElement>(".calendar-check-btn")!;
    const label = parent.querySelector<HTMLElement>(".calendar-connect-label")!;
    expect(label.getAttribute("aria-live")).toBe("off");
    check.focus();
    check.click();
    check.click();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(check.disabled).toBe(false);
    expect(check.getAttribute("aria-disabled")).toBe("true");
    expect(check.getAttribute("aria-busy")).toBe("true");
    expect(label.textContent).toBe("Checking Google Calendar… Last checked as connected.");
    expect(label.getAttribute("aria-live")).toBe("polite");
    expect(label.getAttribute("role")).toBe("status");
    expect(document.activeElement).toBe(check);
    pending.resolve(status(false));
    await settle();
    expect(label.textContent).toContain("Sign in with Google");
    expect(check.getAttribute("aria-disabled")).toBe("false");
    expect(check.getAttribute("aria-busy")).toBe("false");
    expect(document.activeElement).toBe(check);
    check.click();
    await settle();
    expect(label.textContent).toBe("Calendar status unavailable. Last checked as disconnected.");
    expect(parent.querySelectorAll("button:not([hidden])")).toHaveLength(1);
    expect(document.activeElement).toBe(check);
    check.click();
    await settle();
    expect(label.textContent).toBe("Google Workspace connected");
    expect(document.activeElement).toBe(check);
    expect(parent.querySelector(".calendar-check-btn")).toBe(check);
    expect(navigate).not.toHaveBeenCalled();
    expect(fetchFn.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET", "GET", "GET"]);
    expect(parent.querySelectorAll('[role="status"]')).toHaveLength(1);
  });

  it("never reclaims focus on timeout, late reply or replacement", async () => {
    const pending = delay();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(status(false)).mockReturnValueOnce(pending.promise);
    const navigate = vi.fn();
    const handle = calendar(fetchFn, { offered: true, navigate });
    await settle();
    const check = parent.querySelector<HTMLButtonElement>(".calendar-check-btn")!;
    const other = parent.appendChild(document.createElement("button"));
    check.focus();
    check.click();
    parent.querySelector<HTMLButtonElement>(".calendar-connect-btn:not(.calendar-check-btn)")!.click();
    other.focus();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(parent.querySelector(".calendar-connect-label")?.textContent).toContain("unavailable");
    expect(check.getAttribute("aria-disabled")).toBe("false");
    expect(document.activeElement).toBe(other);
    pending.resolve(status(true));
    await settle();
    expect(parent.querySelector(".calendar-connect-label")?.textContent).toContain("unavailable");
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(navigate).not.toHaveBeenCalled();
    handle.destroy();
    expect(document.activeElement).toBe(other);
  });

  it.each(["office", "tools"])("returns a retired Calendar control to its visible %s owner", async location => {
    parent.id = "hud-root";
    const eye = parent.appendChild(document.createElement("button"));
    eye.className = "hud-toggle-btn";
    const tools = parent.appendChild(document.createElement("dialog"));
    tools.className = "office-tools";
    tools.open = true;
    const close = tools.appendChild(document.createElement("button"));
    close.className = "office-tools-close";
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(status(true)).mockResolvedValueOnce(missing());
    calendar(fetchFn);
    await settle();
    const check = parent.querySelector<HTMLButtonElement>(".calendar-check-btn")!;
    if (location === "tools") tools.append(parent.querySelector(".calendar-connect")!);
    check.focus();
    check.click();
    await settle();
    expect(parent.querySelector(".calendar-connect")).toBeNull();
    expect(document.activeElement).toBe(location === "tools" ? close : eye);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("reports confirmed connection only and withdraws the exact result on disconnect or disposal", async () => {
    const notices = new Toasts(parent);
    const live = parent.querySelector<HTMLElement>(".toast-status")!;
    const result = vi.fn(() => notices.showCalendarConnected());
    const pending = delay();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(status(false))
      .mockResolvedValueOnce(Response.json({ connected: true }, { status: 503 }))
      .mockResolvedValueOnce(status(true)).mockReturnValueOnce(pending.promise);
    const widget = calendar(fetchFn, { offered: true, onConnected: result });
    await settle();
    await widget.refresh();
    expect(result).not.toHaveBeenCalled();
    expect(live.textContent).toBe("");
    await widget.refresh();
    await vi.advanceTimersByTimeAsync(100);
    expect(result).toHaveBeenCalledOnce();
    expect(live.textContent).toBe("Google Calendar connected");
    parent.querySelector<HTMLButtonElement>(".calendar-disconnect-btn")!.click();
    expect(live.textContent).toBe("");
    expect(parent.querySelector(".toast")).toBeNull();
    pending.resolve(status(false));
    await settle();
    const next = calendar(vi.fn<typeof fetch>().mockResolvedValueOnce(status(true)), { offered: true, onConnected: result });
    await settle();
    expect(result).toHaveBeenCalledTimes(2);
    next.destroy();
    await vi.advanceTimersByTimeAsync(100);
    expect(live.textContent).toBe("");
    expect(parent.querySelector(".toast")).toBeNull();
  });

  it("uses a single announcement when a manual check confirms a pending Calendar return", async () => {
    const notices = new Toasts(parent);
    const returned = vi.fn(() => notices.showCalendarConnected());
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(status(false)).mockImplementation(async () => status(true));
    calendar(fetchFn, { offered: true, onConnected: returned });
    await settle();
    const check = parent.querySelector<HTMLButtonElement>(".calendar-check-btn")!;
    check.focus();
    check.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(parent.querySelector(".toast-status")?.textContent).toBe("Google Calendar connected");
    const label = parent.querySelector(".calendar-connect-label")!;
    expect(label.getAttribute("aria-live")).toBe("off");
    expect(label.textContent).toBe("Google Workspace connected");
    expect(document.activeElement).toBe(check);
    check.click();
    await settle();
    expect(label.getAttribute("aria-live")).toBe("polite");
    expect(returned).toHaveBeenCalledOnce();
    expect(parent.querySelectorAll(".toast")).toHaveLength(1);
    expect(document.activeElement).toBe(check);
  });

  it("coalesces reads, requires explicit disconnect, and never retries an uncertain write", async () => {
    const first = delay(), write = delay();
    const fetchFn = vi.fn<typeof fetch>().mockReturnValueOnce(first.promise).mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce(status(true));
    const handle = calendar(fetchFn, { offered: true });
    await handle.refresh();
    expect(fetchFn).toHaveBeenCalledOnce();
    first.resolve(status(true)); await settle();
    const btn = parent.querySelector<HTMLButtonElement>(".calendar-disconnect-btn")!;
    btn.click(); btn.click();
    await handle.refresh();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[1][1]?.method).toBe("POST");
    expect(JSON.parse(String(fetchFn.mock.calls[1][1]?.body))).toEqual({ sessionId: "session/one" });
    write.resolve(Response.json({ error: "unavailable" }, { status: 503 })); await settle();
    expect(parent.querySelector(".calendar-connect-label")?.textContent).toBe("Calendar status unavailable");
    await vi.advanceTimersByTimeAsync(45_000);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    parent.querySelector<HTMLButtonElement>(".calendar-connect-btn:not([hidden])")!.click();
    await settle();
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(fetchFn.mock.calls[2][1]?.method).toBe("GET");
  });
});
