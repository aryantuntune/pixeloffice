// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { stubDialogs } from "./dialog-fixture";
import { mountAttendance } from "./attendance";
import { mountOfficeTools } from "./compact-tools";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose();
  document.body.replaceChildren();
});

async function mount(kind: "picker" | "expired" | "checked-in", workLocationId?: number) {
  const root = document.createElement("div");
  root.innerHTML = '<div class="emote-bar"></div><div id="hud-bl-stack"></div>';
  document.body.append(root);
  const get = <T extends HTMLElement = HTMLButtonElement>(s: string) => root.querySelector<T>(s)!;
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    userId: "employee", greythrConnected: kind !== "expired", statusConfirmed: true,
    status: kind === "picker" ? "NOT_CHECKED_IN" : "CHECKED_IN",
    allowLocationSelection: true, workLocationId,
    locations: [{ id: 3, description: "Remote" }, { id: 7, description: "Office" }],
  }));
  const onOpenChange = vi.fn();
  const widget = mountAttendance(get("#hud-bl-stack"), {
    fetchFn, fetchBase: "https://office.test", userId: "employee", sessionId: "current", token: "test",
    review: { required: false }, isCurrent: () => true, onOpenChange, pollMs: 0,
  });
  const tools = mountOfficeTools(root, vi.fn())!;
  stubDialogs(root);
  cleanups.push(() => widget.destroy(), () => tools.destroy());
  tools.fitCards(true);
  const trigger = get(".office-tools-trigger");
  await vi.waitFor(() => expect(trigger.hidden).toBe(false));
  trigger.click();
  return { fetchFn, get, trigger, tools, onOpenChange };
}

describe("Attendance inside Office tools", () => {
  it("closing the sheet cancels an armed check-out, even if it immediately reopens", async () => {
    const { get, fetchFn, trigger } = await mount("checked-in");
    const button = get(".attendance-check-out");
    button.click();
    expect(button.textContent).toBe("Confirm check out");
    get(".office-tools-close").click();
    trigger.click();
    expect(button.textContent).toBe("Check out");
    button.click();
    expect(button.textContent).toBe("Confirm check out");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { workLocationId: undefined, initial: "Office", current: undefined },
    { workLocationId: 3, initial: "Remote", current: "Remote" },
    { workLocationId: 7, initial: "Office", current: "Office" },
    { workLocationId: 11, initial: "Remote", current: undefined },
  ])("distinguishes keyboard focus from HR location $workLocationId", async ({ workLocationId, initial, current }) => {
    const { get, fetchFn } = await mount("picker", workLocationId);
    get(".attendance-check-in").click();
    const options = get(".attendance-modal-list");
    expect(document.activeElement?.firstChild?.textContent).toBe(initial);
    const labels = Array.from(options.querySelectorAll(".attendance-loc-current"));
    expect(labels.map(label => label.textContent)).toEqual(current ? ["Current"] : []);
    expect(labels[0]?.parentElement?.firstChild?.textContent).toBe(current);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each(["picker", "expired"] as const)("cancels only the %s dialog and clears its contents", async kind => {
    const { get, tools, fetchFn, onOpenChange } = await mount(kind);
    get(kind === "picker" ? ".attendance-check-in" : ".attendance-reconnect-banner-btn").click();
    const inner = get<HTMLDialogElement>("dialog.attendance-modal-overlay[open]");
    expect(inner).toBeTruthy();
    expect(inner.contains(document.activeElement)).toBe(true);
    const field = get<HTMLInputElement>(".attendance-reconnect-input");
    if (kind === "expired") field.value = "synthetic";
    expect(inner.dispatchEvent(new Event("cancel", { cancelable: true }))).toBe(false);
    expect(inner.open).toBe(false);
    expect(tools.open).toBe(true);
    expect(field.value).toBe("");
    expect(get(".attendance-modal-list").childElementCount).toBe(0);
    expect(onOpenChange.mock.calls).toEqual([[true], [false]]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
