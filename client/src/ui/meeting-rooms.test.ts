// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createAdmin } from "./admin";
import { Store } from "./state";

const room = { roomName: "Nook", floorName: "Ground", roomFloorId: "ground", floorIndex: 0, seats: 3 };

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function setup(manage = false) {
  const pending: Array<(response: Response) => void> = [];
  const send = vi.fn<typeof fetch>((url, options) => {
    if (String(url).endsWith("/api/users")) {
      return Promise.resolve(Response.json({ users: [{ name: "Ada", userId: "ada" }] }));
    }
    if (!String(url).endsWith("/api/meetings/rooms") || options?.method !== "GET") throw Error("Unexpected request");
    return new Promise(resolve => pending.push(resolve));
  });
  vi.stubGlobal("fetch", send);
  const parent = document.createElement("div");
  document.body.append(parent);
  const admin = createAdmin(parent, {
    manage, store: new Store("me"), base: "https://office.example.invalid", token: null,
    isCurrent: () => true, onOpenChange() {}, onInterrupted() {},
  });
  const dialog = parent.querySelector("dialog")!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const button = (label: string) => Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === label)!;
  const open = () => {
    parent.querySelector<HTMLButtonElement>(".admin-trigger")!.click();
    if (manage) button("Meetings").click();
    const form = dialog.querySelector("form")!;
    return {
      form, title: form.querySelector<HTMLInputElement>('[placeholder="Meeting title"]')!,
      rooms: form.querySelector("select")!, submit: button("Schedule meeting"),
    };
  };
  async function respond(body: object, status = 200, outstanding = 1) {
    expect(pending).toHaveLength(outstanding);
    pending.shift()!(Response.json(body, { status }));
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  const failure = () => respond({}, 503);
  return { admin, dialog, button, send, pending, open, failure, respond };
}

function expandComparison(form: HTMLFormElement) {
  const disclosure = form.querySelector<HTMLDetailsElement>(".admin-zone-comparison")!;
  expect(disclosure.open).toBe(false);
  disclosure.open = true;
  disclosure.dispatchEvent(new Event("toggle"));
  const search = disclosure.querySelector<HTMLInputElement>('input[type="search"]')!;
  const zones = disclosure.querySelector("select")!;
  const result = disclosure.querySelector<HTMLElement>(".admin-zone-value")!;
  const filter = (value: string) => {
    search.value = value;
    search.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const choose = (zone: string) => {
    zones.value = zone;
    zones.dispatchEvent(new Event("input", { bubbles: true }));
    zones.dispatchEvent(new Event("change", { bubbles: true }));
  };
  return { disclosure, search, zones, result, filter, choose };
}

it.each([false, true])("compares a local start without clearing errors or submitting (manager %s)", async manage => {
  vi.stubEnv("TZ", "UTC");
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-12-31T20:03Z"));
  const { open, admin, dialog, failure, send, button } = setup(manage);
  const { form, title, rooms, submit } = open();
  title.value = "Team planning";
  const duration = form.querySelector<HTMLInputElement>('[type="number"]')!;
  duration.value = "45";
  await failure();
  const retry = button("Retry rooms");
  const roomError = form.querySelector("#meeting-room-feedback")!;
  const original = roomError.textContent;
  const outcome = form.querySelector("#admin-outcome")!;
  outcome.textContent = "Check participants.";
  const requests = send.mock.calls.length;
  const { search, filter, zones, choose, result } = expandComparison(form);
  expect(zones.value).toBe("");
  expect(Array.from(zones.options, option => option.value)).toEqual(["", "UTC"]);
  filter("America");
  expect(zones.options).toHaveLength(9);
  expect(zones.value).toBe("");
  filter("Asia/Calcutta");
  expect(zones.value).toBe("");
  expect(zones.disabled).toBe(false);
  expect(search.nextElementSibling?.textContent).toBe("1 match");
  expect(result.textContent).toBe("");
  choose("Asia/Calcutta");
  expect(result.textContent).toMatch(/Saturday,? 1 January 2028/);
  expect(result.textContent).toContain("01:40");
  expect(result.textContent).toContain("UTC+05:30");
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  expect(search.dispatchEvent(enter)).toBe(false);
  expect(search.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", bubbles: true, cancelable: true, isComposing: true,
  }))).toBe(true);
  expect(title.value).toBe("Team planning");
  expect(duration.value).toBe("45");
  expect(rooms.disabled && submit.disabled).toBe(true);
  expect(roomError.textContent).toBe(original);
  expect(outcome.textContent).toBe("Check participants.");
  expect(retry.hidden).toBe(false);
  expect(send).toHaveBeenCalledTimes(requests);
  filter("unknown-place");
  expect(zones.disabled).toBe(true);
  expect(result.textContent).toBe("");
  dialog.querySelector<HTMLButtonElement>(".admin-close")!.click();
  expect(search.value).toBe("");
  expect(zones.options).toHaveLength(0);
  expect(open().form.querySelector("details")?.open).toBe(false);
  admin.destroy();
});

it.each(["title", "duration", "room", "audience"] as const)(
  "checks comparison freshness on %s edits without revalidating the proposed time", async field => {
    vi.stubEnv("TZ", "UTC");
    const now = Date.parse("2027-12-31T20:03Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { open, admin, respond, send } = setup(true);
    const { form, title, rooms } = open();
    await respond({ rooms: [room] });
    const controls = {
      title, room: rooms,
      duration: form.querySelector<HTMLInputElement>('[type="number"]')!,
      audience: form.querySelector<HTMLInputElement>('[type="checkbox"]')!,
    };
    const time = form.querySelector<HTMLInputElement>('[type="time"]')!;
    const local = form.querySelector("#meeting-start-feedback")!;
    const requests = send.mock.calls.length;
    const { choose, result } = expandComparison(form);
    choose("UTC");
    const edit = () => controls[field].dispatchEvent(new Event("input", { bubbles: true }));
    edit();
    expect(result.textContent).toContain("20:10");
    clock.mockReturnValue(Date.parse("2027-12-31T20:10Z"));
    edit();
    expect(result.textContent).toBe("Check local start again.");
    clock.mockReturnValue(now);
    choose("UTC");
    expect(result.textContent).toContain("20:10");
    vi.stubEnv("TZ", "Asia/Kolkata");
    edit();
    expect(result.textContent).toBe("Check local start again.");
    expect(time.value).toBe("20:10");
    expect(time.validationMessage).toBe("");
    expect(local.textContent).toBe("Local time (UTC+00:00)");
    expect(send).toHaveBeenCalledTimes(requests);
    admin.destroy();
  },
);

it("preserves the second repeated-hour suggestion and invalidates stale comparison reads only", async () => {
  vi.stubEnv("TZ", "America/New_York");
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-01T05:57:01Z"));
  const { open, admin, respond, send } = setup();
  const { form } = open();
  await respond({ rooms: [room] });
  const requests = send.mock.calls.length;
  const date = form.querySelector<HTMLInputElement>('[type="date"]')!;
  const time = form.querySelector<HTMLInputElement>('[type="time"]')!;
  const local = form.querySelector("#meeting-start-feedback")!;
  const { choose, result, filter, zones } = expandComparison(form);
  choose("UTC");
  expect(time.value).toBe("01:05");
  expect(local.textContent).toBe("Local time (UTC-05:00)");
  expect(result.textContent).toContain("06:05");
  clock.mockReturnValue(Date.parse("2026-11-01T06:05Z"));
  zones.dispatchEvent(new Event("change", { bubbles: true }));
  expect(result.textContent).toBe("Check local start again.");
  expect(time.validity.valid).toBe(true);
  expect(local.textContent).toBe("Local time (UTC-05:00)");
  clock.mockReturnValue(Date.parse("2026-11-01T05:57:01Z"));
  vi.stubEnv("TZ", "UTC");
  filter("Toronto");
  choose("America/Toronto");
  expect(result.textContent).toBe("Check local start again.");
  expect(date.value).toBe("2026-11-01");
  expect(time.value).toBe("01:05");
  expect(local.textContent).toBe("Local time (UTC-05:00)");
  expect(send).toHaveBeenCalledTimes(requests);
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(local.textContent).toContain("Your time zone changed");
  expect(time.value).toBe("06:05");
  expect(result.textContent).toBe("Check local start again.");
  expect(send).toHaveBeenCalledTimes(requests);
  admin.destroy();
});

// The first ResizeObserver delivery and a manual scroll are not resizes.
async function retainedRetry() {
  let resize = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect = disconnect;
  });
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set(++next, cb); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const fixture = setup(true);
  const { form, title, rooms } = fixture.open();
  await fixture.failure();
  const retry = fixture.button("Retry rooms");
  const panel = form.closest<HTMLElement>(".admin-panel")!;
  let height = 300;
  Object.defineProperties(panel, { clientHeight: { get: () => height }, clientWidth: { value: 288 } });
  panel.getBoundingClientRect = () => new DOMRect(0, 90, 288, height);
  retry.style.outlineWidth = "2px";
  retry.style.outlineOffset = "2px";
  retry.getBoundingClientRect = () => new DOMRect(90, 280 - panel.scrollTop, 100, 36);
  retry.focus();
  retry.click();
  expect(retry.getAttribute("aria-disabled")).toBe("true");
  const size = (h: number) => { height = h; resize(); };
  function paint() {
    const scheduled = [...frames.values()];
    frames.clear();
    for (const frame of scheduled) frame(0);
  }
  return { ...fixture, panel, retry, title, rooms, size, paint, frames, disconnect };
}

it("reveals a busy Retry only for actual size changes and preserves a deliberate scroll", async () => {
  const { admin, panel, size, paint, frames, retry, pending } = await retainedRetry();
  size(300);
  expect(frames.size).toBe(0);
  size(120);
  size(100);
  expect(frames.size).toBe(1);
  paint();
  expect(panel.scrollTop).toBe(130);
  expect(document.activeElement).toBe(retry);
  expect(pending).toHaveLength(1);
  panel.scrollTop = 0;
  panel.dispatchEvent(new Event("scroll"));
  size(100);
  paint();
  expect(panel.scrollTop).toBe(0);
  size(25);
  paint();
  expect(panel.scrollTop).toBe(186);
  size(26);
  paint();
  expect(panel.scrollTop).toBe(186);
  admin.destroy();
});

it("drops queued Retry work on handoff, unrelated focus and form retirement", async () => {
  const { admin, size, panel, paint, frames, title, retry, rooms, respond, disconnect } = await retainedRetry();
  size(120);
  title.focus();
  paint();
  expect(panel.scrollTop).toBe(0);
  size(110);
  expect(frames.size).toBe(0);
  retry.focus();
  size(100);
  expect(frames.size).toBe(1);
  await respond({ rooms: [room] });
  paint();
  expect(document.activeElement).toBe(rooms);
  expect(panel.scrollTop).toBe(0);
  admin.destroy();
  expect(disconnect).toHaveBeenCalled();
  size(90);
  expect(frames.size).toBe(0);
});

it("retires a queued resize before replacing a pending form on the same panel", async () => {
  const { admin, size, frames, button, disconnect, dialog } = await retainedRetry();
  size(120);
  expect(frames.size).toBe(1);
  button("Events").click();
  expect(frames.size).toBe(0);
  expect(disconnect).toHaveBeenCalled();
  button("Meetings").click();
  dialog.dispatchEvent(new Event("close"));
  size(100);
  expect(frames.size).toBe(0);
  expect(dialog.open).toBe(true);
  admin.destroy();
});

it("keeps the room error and existing edits during a single explicit retry", async () => {
  const { admin, open, button, pending, send, failure, respond } = setup(true);
  const { form, title, rooms, submit } = open();
  expect(rooms.disabled && submit.disabled).toBe(true);
  button("Tomorrow").click();
  const date = form.querySelector<HTMLInputElement>('[type="date"]')!;
  const time = form.querySelector<HTMLInputElement>('[type="time"]')!;
  const duration = form.querySelector<HTMLInputElement>('[type="number"]')!;
  const tomorrow = date.value;
  time.value = "10:15";
  duration.value = "47";
  await failure();
  const chosen = form.querySelector<HTMLInputElement>('[type="checkbox"]')!;
  chosen.click();
  title.value = "  Review α  ";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  expect(form.textContent).toContain("Could not load this list");
  const retry = button("Retry rooms");
  expect(retry.type).toBe("button");
  expect(retry.hidden).toBe(false);
  retry.focus();
  retry.click();
  retry.click();
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(retry.getAttribute("aria-disabled")).toBe("true");
  expect(rooms.disabled && submit.disabled).toBe(true);
  expect(document.activeElement).toBe(retry);
  expect(pending).toHaveLength(1);
  await respond({ rooms: [room] });
  expect(rooms.options[1].text).toContain("Nook · Ground (0) · 3 seats");
  expect(rooms.disabled || submit.disabled).toBe(false);
  expect(retry.hidden).toBe(true);
  expect(document.activeElement).toBe(rooms);
  expect([title.value, date.value, time.value, duration.value]).toEqual(["  Review α  ", tomorrow, "10:15", "47"]);
  expect(chosen.isConnected && chosen.checked).toBe(true);
  retry.click();
  expect(send.mock.calls.map(([url, opts]) => [String(url).split("/").pop(), opts?.method]))
    .toEqual([["users", "GET"], ["rooms", "GET"], ["rooms", "GET"]]);
  admin.destroy();
});

it.each([true, false])("confirms the full selected destination outside the live hint (manager %s)", async manage => {
  const { admin, open, dialog, button, respond, failure, send } = setup(manage);
  const { form, rooms, title } = open();
  const detail = form.querySelector<HTMLElement>(".admin-room-selection")!;
  const hint = form.querySelector<HTMLElement>("#meeting-room-feedback")!;
  const change = (value: string) => {
    rooms.value = value;
    rooms.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const expectNoChoice = () => {
    expect(detail.hidden).toBe(true);
    expect(detail.textContent).toBe("");
  };
  expectNoChoice();
  await failure();
  change("");
  expectNoChoice();
  expect(hint.classList.contains("error")).toBe(true);
  button("Retry rooms").click();
  expectNoChoice();
  const roomName = "Meeting <b>東京</b> " + "x".repeat(80);
  await respond({ rooms: [
    { ...room, roomName },
    { roomName, floorName: "North", roomFloorId: "north", floorIndex: 2, seats: 1 },
  ] });
  expectNoChoice();
  const automatic = hint.textContent;
  expect(automatic).toContain("Automatic selection");
  rooms.focus();
  title.value = "Review";
  for (const index of [0, 1, 0]) {
    change(String(index));
    expect(rooms.selectedIndex).toBe(index + 1);
    expect(rooms.labels?.[0].control).toBe(rooms);
    expect(rooms.getAttribute("aria-describedby")).toBe(hint.id);
    expect(hint.getAttribute("role")).toBe("status");
    expect(hint.textContent).toBe("Rooms are shared and may be in use.");
    expect(detail.hidden).toBe(false);
    expect(detail.getAttribute("aria-hidden")).toBe("true");
    expect(detail.textContent).toBe(rooms.options[index + 1].text);
    expect(detail.textContent).toContain(index ? "North (2) · 1 seat" : "Ground (0) · 3 seats");
    expect(detail.childElementCount).toBe(0);
    expect(detail.closest('[aria-live], [role="status"], label')).toBeNull();
    expect(detail.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(rooms);
  }
  change("");
  expectNoChoice();
  expect(hint.textContent).toBe(automatic);
  expect(title.value).toBe("Review");
  expect(send).toHaveBeenCalledTimes(manage ? 3 : 2);
  change("1");
  if (manage) button("Events").click();
  else dialog.querySelector<HTMLButtonElement>(".admin-close")!.click();
  change("0");
  expectNoChoice();
  const fresh = open();
  await respond({ rooms: [] });
  expect(fresh.form.querySelector<HTMLElement>(".admin-room-selection")!.hidden).toBe(true);
  expect(fresh.form.querySelector("#meeting-room-feedback")?.textContent).toContain("No room is needed");
  admin.destroy();
});

it("distinguishes repeated failure from a successful empty list and keeps retry focus safe", async () => {
  const { admin, open, button, failure, respond, send } = setup();
  const { form, rooms, submit } = open();
  await failure();
  const retry = button("Retry rooms");
  retry.focus();
  const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
  retry.dispatchEvent(held);
  expect(held.defaultPrevented).toBe(true);
  retry.click();
  await respond({ rooms: {} });
  expect(rooms.options[0].text).toBe("Rooms unavailable");
  expect(rooms.disabled && submit.disabled).toBe(true);
  expect(document.activeElement).toBe(retry);
  expect(retry.getAttribute("aria-disabled")).not.toBe("true");
  retry.click();
  await respond({ rooms: [] });
  expect(rooms.disabled).toBe(true);
  expect(rooms.options[0].text).toContain("Calendar only");
  expect(submit.disabled).toBe(false);
  const hint = form.querySelector("#" + rooms.getAttribute("aria-describedby"));
  expect(hint?.getAttribute("role")).toBe("status");
  expect(hint?.textContent).toContain("No room is needed");
  expect(document.activeElement).toBe(hint);
  expect(send).toHaveBeenCalledTimes(3);
  admin.destroy();
});

it("leaves focus with someone typing and ignores retired actions and late results", async () => {
  const { admin, open, dialog, button, failure, respond, send } = setup();
  open();
  await failure();
  const retired = button("Retry rooms");
  retired.click();
  dialog.querySelector<HTMLButtonElement>(".admin-close")!.click();
  const next = open();
  retired.click();
  await respond({ rooms: [room] }, 200, 2);
  expect(next.rooms.options[0].text).toBe("Loading rooms…");
  await failure();
  button("Retry rooms").click();
  next.title.focus();
  await respond({ rooms: [room] });
  expect(document.activeElement).toBe(next.title);
  expect(next.submit.disabled).toBe(false);
  expect(send).toHaveBeenCalledTimes(4);
  admin.destroy();
});

// Model only the scrollport and the browser's post-Tab geometry. Native
// segment ordering and painting are checked in real browsers.
function focusFixture() {
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set(++id, cb); return id; });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  const { admin, dialog, open, button } = setup(true);
  const { title, form } = open();
  const panel = form.closest<HTMLElement>(".admin-panel")!;
  const date = form.querySelector<HTMLInputElement>('[type="date"]')!;
  const time = form.querySelector<HTMLInputElement>('[type="time"]')!;
  Object.defineProperties(panel, { clientHeight: { value: 100 }, clientWidth: { value: 286 } });
  panel.getBoundingClientRect = () => new DOMRect(0, 80, 286, 100);
  for (const field of [date, time]) {
    field.style.outlineWidth = "2px";
    field.style.outlineOffset = "2px";
    field.getBoundingClientRect = () => new DOMRect(14, 130 - panel.scrollTop, 120, 40);
  }
  function paint() {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const cb of callbacks) cb(0);
  }
  const tab = () => time.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Tab", shiftKey: true, cancelable: true, bubbles: true,
  }));
  return { panel, dialog, admin, date, time, title, button, open, frames, paint, tab };
}

it("reveals only the missing meeting field edge after native focus and same-field Tab", () => {
  const { panel, admin, time, tab, paint, frames } = focusFixture();
  const value = time.value;
  time.focus();
  panel.scrollTop = 55;
  paint();
  expect(panel.scrollTop).toBe(46);
  panel.scrollTop = 60;
  time.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  time.dispatchEvent(new Event("input", { bubbles: true }));
  panel.dispatchEvent(new Event("scroll"));
  paint();
  expect(panel.scrollTop).toBe(60);
  expect(tab()).toBe(true);
  expect(tab()).toBe(true);
  expect(frames.size).toBe(1);
  expect(panel.scrollTop).toBe(60);
  paint();
  expect(panel.scrollTop).toBe(46);
  expect(document.activeElement).toBe(time);
  expect(time.value).toBe(value);
  admin.destroy();
});

it("drops a pending reveal when focus leaves and cancels it on tab change, close and teardown", () => {
  const { panel, dialog, date, title, button, admin, frames, paint, open } = focusFixture();
  panel.scrollTop = 60;
  date.focus();
  expect(frames.size).toBe(1);
  title.focus();
  paint();
  expect(panel.scrollTop).toBe(60);
  date.focus();
  button("Events").click();
  expect(frames.size).toBe(0);
  button("Meetings").click();
  dialog.querySelector<HTMLInputElement>('[type="time"]')!.focus();
  expect(frames.size).toBe(1);
  dialog.querySelector<HTMLButtonElement>(".admin-close")!.click();
  expect(frames.size).toBe(0);
  open().form.querySelector<HTMLInputElement>('[type="date"]')!.focus();
  expect(frames.size).toBe(1);
  admin.destroy();
  expect(frames.size).toBe(0);
});
