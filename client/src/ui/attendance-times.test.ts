// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { mountAttendance, type AttendanceWidgetHandle } from "./attendance";

const now = Date.UTC(2026, 0, 2, 18);
const hour = 3_600_000;
const first = now - 9 * hour, last = now - hour;
const checkedOut = { status: "CHECKED_OUT", lastCheckInMs: first, lastCheckOutMs: last };
const clock = (ms: number) => new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(ms);
let widget: AttendanceWidgetHandle;

afterEach(() => {
  widget?.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
});

async function mount(data: object) {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const calls: string[] = [];
  const container = document.body.appendChild(document.createElement("div"));
  const get = <T extends HTMLElement>(selector: string) => container.querySelector<T>(selector)!;
  widget = mountAttendance(container, {
    fetchBase: "https://office.test", userId: "self", sessionId: "session", offered: true,
    review: { required: false }, isCurrent: () => true, pollMs: 0, onOpenChange() {},
    fetchFn: async (_url, init) => {
      calls.push(init?.method ?? "GET");
      if (init?.method !== "GET" || init.body !== undefined) throw new Error("Read-only display fixture");
      return Response.json({ userId: "self", statusConfirmed: true, lastActionAtMs: null, ...data });
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  const read = async (next: object) => {
    data = next;
    await widget.refresh();
  };
  const labels = () => Array.from(container.querySelectorAll(".attendance-times > div:not([hidden])"))
    .map(row => [row.querySelector("dt")!.textContent!.trim(), row.querySelector("dd")!.textContent]);
  return { calls, container, get, read, labels };
}

it("distinguishes either clock alone, retains both identical clocks and clears them together", async () => {
  const { calls, get, read, labels } = await mount({ status: "CHECKED_OUT", lastCheckInMs: first });
  const button = get<HTMLButtonElement>(".attendance-check-in");
  button.focus();
  expect(labels()).toEqual([["Recorded check-in", clock(first)]]);
  await read({ status: "CHECKED_OUT", lastCheckOutMs: first });
  expect(labels()).toEqual([["Recorded check-out", clock(first)]]);
  await read({ ...checkedOut, lastCheckOutMs: first });
  expect(labels()).toEqual([
    ["Recorded check-in", clock(first)], ["Recorded check-out", clock(first)], ["Recorded span", "0m"],
  ]);
  await read({ status: "CHECKED_OUT", lastActionAtMs: first });
  expect(get(".attendance-times").hidden).toBe(true);
  expect(get(".attendance-times").textContent).toBe("");
  expect(document.activeElement).toBe(button);
  expect(button.disabled).toBe(false);
  expect(calls).toEqual(["GET", "GET", "GET", "GET"]);
});

it("describes the span of each receipt or read without inferring worked time across breaks", async () => {
  // Use the shape of the existing post-checkout snapshot without dispatching a mark.
  const laterSwipe = now - 4 * hour;
  const { calls, get, read, labels } = await mount({ ...checkedOut, lastCheckInMs: laterSwipe, lastActionAtMs: last });
  expect(labels()).toEqual([
    ["Recorded check-in", clock(laterSwipe)], ["Recorded check-out", clock(last)], ["Recorded span", "3h 0m"],
  ]);
  await read(checkedOut);
  expect(labels()).toEqual([
    ["Recorded check-in", clock(first)], ["Recorded check-out", clock(last)], ["Recorded span", "8h 0m"],
  ]);
  expect(get(".attendance-widget").textContent).not.toMatch(/worked|first check|last check/i);
  await read({ ...checkedOut, lastCheckOutMs: first + 30_000 });
  expect(get(".attendance-elapsed").textContent).toBe("Recorded span <1m");
  await read({ ...checkedOut, lastCheckInMs: last, lastCheckOutMs: first });
  expect(get(".attendance-elapsed").hidden).toBe(true);
  expect(get(".attendance-elapsed").textContent).toBe("");
  expect(calls).toEqual(["GET", "GET", "GET", "GET"]);
});

it("ticks from the current recorded check-in and stops on a changed snapshot without extra reads", async () => {
  const { calls, get, read } = await mount({ status: "CHECKED_IN", lastCheckInMs: now + 1000 });
  const elapsed = get(".attendance-elapsed");
  const button = get<HTMLButtonElement>(".attendance-check-out");
  button.focus();
  expect(elapsed.hidden).toBe(true);
  expect(elapsed.getAttribute("aria-live")).toBe("off");
  await vi.advanceTimersByTimeAsync(1000);
  expect(elapsed.textContent).toBe("Since recorded check-in 0m 0s");
  await read({ status: "CHECKED_IN", lastCheckInMs: first });
  await vi.advanceTimersByTimeAsync(2000);
  expect(elapsed.textContent).toBe("Since recorded check-in 9h 0m 3s");
  expect(document.activeElement).toBe(button);
  expect(vi.getTimerCount()).toBe(1);
  await read(checkedOut);
  await vi.advanceTimersByTimeAsync(2000);
  expect(elapsed.textContent).toBe("Recorded span 8h 0m");
  expect(vi.getTimerCount()).toBe(0);
  expect(calls).toEqual(["GET", "GET", "GET"]);
});

it("keeps a visible focused Tools action in view only when the time rows grow", async () => {
  const empty = { status: "CHECKED_OUT" };
  const { calls, container, get, read, labels } = await mount(empty);
  const tools = document.body.appendChild(document.createElement("dialog"));
  tools.className = "office-tools";
  tools.open = true;
  const close = tools.appendChild(document.createElement("button"));
  container.className = "office-tools-body";
  tools.appendChild(container);
  const button = get<HTMLButtonElement>(".attendance-check-in");
  const times = get(".attendance-times");
  // Simulate a short scrollport with one line above the action per visible term.
  Object.defineProperties(container, { clientWidth: { value: 240 }, clientHeight: { value: 200 } });
  Object.defineProperty(times, "offsetHeight", { get: () => labels().length * 20 });
  container.getBoundingClientRect = () => new DOMRect(0, 0, 240, 200);
  button.getBoundingClientRect = () => new DOMRect(0, 120 + times.offsetHeight - container.scrollTop, 110, 44);
  button.focus();
  await read(checkedOut);
  expect(button.getBoundingClientRect().bottom).toBeLessThanOrEqual(200);
  expect(document.activeElement).toBe(button);
  const settled = container.scrollTop;
  await read(checkedOut);
  expect(container.scrollTop).toBe(settled);
  await read(empty);
  container.scrollTop = 200; // Deliberately scrolled past the focused action.
  await read(checkedOut);
  expect(container.scrollTop).toBe(200);
  close.focus();
  container.scrollTop = 0;
  await read(empty);
  await read(checkedOut);
  expect(document.activeElement).toBe(close);
  expect(container.scrollTop).toBe(0);
  expect(calls).toEqual(Array(7).fill("GET"));
});

it.each([{ statusConfirmed: false }, { lastCheckOutMs: "5 PM" }, { lastCheckInMs: -1 }])(
  "preserves the unavailable state for a rejected response (%j)", async invalid => {
    const { calls, get, read } = await mount({ status: "CHECKED_IN", lastCheckInMs: first });
    await read({ ...checkedOut, ...invalid });
    await vi.advanceTimersByTimeAsync(3000);
    expect(get(".attendance-status-text").textContent).toBe("Status unavailable");
    expect(get(".attendance-refresh").hidden).toBe(false);
    expect(get(".attendance-check-in").hidden).toBe(true);
    expect(get(".attendance-check-out").hidden).toBe(true);
    expect(get(".attendance-times").textContent).toBe("");
    expect(vi.getTimerCount()).toBe(0);
    expect(calls).toEqual(["GET", "GET"]);
  },
);
