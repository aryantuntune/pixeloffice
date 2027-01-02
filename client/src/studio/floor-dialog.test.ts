// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StudioDocument, withCollision } from "./document";
import { openFloors } from "./floor-dialog";
import * as desks from "./desks";
import { addFloor, blankOffice } from "./floor-edits";
import { LAYOUT_LIMITS } from "@pixeloffice/shared";

beforeEach(() => {
  // Native dialog methods and scrollIntoView aren't implemented in JSDOM.
  // The form, accessible live status, input validity and event paths are real.
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true, value() { this.setAttribute("open", ""); },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true, value() { this.removeAttribute("open"); },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});
afterEach(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function editor(overBudget = false, landing?: [number, number]) {
  let plan = blankOffice("hq", "HQ", { name: "Ground", width: 7, height: 5 }), f = plan.floors[0];
  f.spawn = { x: 1, y: 1 };
  f.walls = Array.from({ length: 4 }, (_, y) => ({ x: 3, y }));
  f.areas = [{ x: 5, y: 1, w: 1, h: 1, name: "Design", type: "DEPARTMENT" }];
  if (landing) {
    plan = addFloor(plan, "annex", { name: "Annex", width: 7, height: 5 });
    f.portals = [{ x: 0, y: 2, kind: "stairs", toFloorId: "annex", toX: 1, toY: 1 }];
    plan.floors[1].portals = [{ x: 2, y: 1, kind: "stairs", toFloorId: f.id, toX: landing[0], toY: landing[1] }];
  }
  plan.floors[0] = withCollision(f);
  if (overBudget) {
    const max = { name: "Large floor", width: LAYOUT_LIMITS.side, height: LAYOUT_LIMITS.side };
    for (let i = 0; i < Math.floor(LAYOUT_LIMITS.tiles / (max.width * max.height)); i++) {
      plan = addFloor(plan, "large-" + i, max);
    }
  }
  const doc = new StudioDocument(plan);
  const parent = document.createElement("dialog");
  document.body.append(parent);
  parent.showModal();
  const apply = vi.fn((next: typeof plan) => doc.apply(next));
  const dialog = openFloors(parent, doc.plan, doc.plan.floors[0], {
    apply, replace: vi.fn(), connect: vi.fn(), inspect: vi.fn(),
  });
  const status = dialog.querySelector('[role="status"]')!;
  const alert = dialog.querySelector('[role="alert"]')!;
  const form = dialog.querySelector("form")!;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const dimension = (label: string) => Array.from(form.querySelectorAll("input")).find(
    input => input.parentElement?.textContent === label + " in tiles",
  )!;
  const width = dimension("Width"), height = dimension("Height");
  function change(value: string, notify = true) {
    height.value = value;
    if (notify) height.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function directSubmit() {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  }
  return { doc, dialog, apply, status, alert, submit, width, height, change, directSubmit };
}

it("counts only on expansion of the working layout and leaves unapplied Office fields alone", () => {
  const scan = vi.spyOn(desks, "deskPlan");
  try {
    const { dialog, doc, apply } = editor();
    const before = doc.export();
    const tab = (name: string) => Array.from(dialog.querySelectorAll(".ms-floor-nav button"))
      .find(b => b.textContent === name) as HTMLButtonElement;
    expect(dialog.querySelector("details")).toBeNull();
    tab("Office").click();
    const summary = dialog.querySelector("summary")!;
    expect(summary.textContent).toContain("Planned usable desk seats");
    const details = summary.parentElement as HTMLDetailsElement;
    expect(details.closest("form")).toBeNull();
    expect(details.open).toBe(false);
    const form = dialog.querySelector("form")!;
    const name = form.querySelector("input")!;
    name.value = "Still editing";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    expect(scan).not.toHaveBeenCalled();
    const submit = vi.fn();
    form.addEventListener("submit", submit);
    const toggle = (open: boolean) => {
      details.open = open;
      details.dispatchEvent(new Event("toggle"));
    };
    summary.focus();
    toggle(true);
    expect(document.activeElement).toBe(summary);
    expect(details.textContent).toContain("Working layout");
    expect(details.textContent).toContain("0 seats");
    expect(details.textContent).toContain("0 · Ground");
    expect(details.querySelector("button, input, select, form")).toBeNull();
    toggle(false);
    toggle(true);
    expect(scan).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(name.value).toBe("Still editing");
    expect(doc.export()).toEqual(before);
    expect(doc.canUndo).toBe(false);
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    tab("Floors").click();
    expect(confirm).toHaveBeenCalledOnce();
    expect(name.isConnected).toBe(true);
  } finally {
    scan.mockRestore();
  }
});

it("ignores a queued disclosure event from a retired Office page", () => {
  const { dialog } = editor();
  const scan = vi.spyOn(desks, "deskPlan");
  try {
    const tab = (name: string) => (Array.from(dialog.querySelectorAll("button"))
      .find(b => b.textContent === name) as HTMLButtonElement).click();
    tab("Office");
    const old = dialog.querySelector("details")!;
    tab("Floors");
    tab("Office");
    old.open = true;
    old.dispatchEvent(new Event("toggle"));
    const current = dialog.querySelector("details")!;
    dialog.close();
    current.open = true;
    current.dispatchEvent(new Event("toggle"));
    expect(scan).not.toHaveBeenCalled();
  } finally {
    scan.mockRestore();
  }
});

it("explains the inaccessible department before Apply and rejects direct submission without changing the draft", () => {
  const { doc, dialog, apply, status, alert, submit, width, height, change, directSubmit } = editor();
  const before = doc.plan;
  expect(doc.validate()).toEqual([]);
  expect(submit.disabled).toBe(false);
  expect(width.getAttribute("aria-describedby")).toBe(status.id);
  expect(height.getAttribute("aria-describedby")).toBe(status.id);
  change("4");
  expect(status.textContent).toMatch(/cut off Design/);
  expect(status.classList.contains("ms-alert")).toBe(true);
  expect(submit.disabled).toBe(true);
  directSubmit(); // Even a synthetic submit which bypasses the disabled button.
  expect(alert.textContent).toBe(status.textContent);
  expect(apply).not.toHaveBeenCalled();
  expect(dialog.open).toBe(true);
  expect(doc.plan).toBe(before);
  expect(doc.dirty || doc.canUndo).toBe(false);

  change("6");
  expect(status.textContent).not.toMatch(/cut off/);
  expect(submit.disabled).toBe(false);
  directSubmit();
  expect(apply).toHaveBeenCalledOnce();
  expect(dialog.open).toBe(false);
  expect(doc.plan.floors[0].height).toBe(6);
  expect(doc.validate()).toEqual([]);
});

it("distinguishes an existing landing warning from an edit that removes a column", () => {
  const { doc, apply, status, alert, submit, width, change, directSubmit } = editor(false, [6, 6]);
  const before = doc.plan, problems = doc.validate();
  expect(status.textContent).toContain("Landing from Annex at 6, 6 is already outside this floor");
  expect(status.textContent).not.toContain("This change");
  expect(submit.disabled).toBe(false);
  change("7");
  expect(status.textContent).not.toContain("outside");
  change("6");
  expect(status.textContent).toContain("This change leaves it outside");
  width.value = "6";
  directSubmit();
  expect(submit.disabled).toBe(true);
  expect(status.textContent).toContain("would lose column 6");
  expect(alert.textContent).toBe(status.textContent);
  expect(apply).not.toHaveBeenCalled();
  expect(doc.plan).toBe(before);
  expect(doc.canUndo).toBe(false);

  width.value = "7";
  width.dispatchEvent(new Event("input", { bubbles: true }));
  expect(alert.textContent).toBe("");
  expect(submit.disabled).toBe(false);
  expect(status.textContent).toContain("Fix the link before publishing");
  expect(status.textContent).toContain("1 incoming link");
  directSubmit();
  expect(apply).toHaveBeenCalledOnce();
  expect(doc.plan.floors[0].height).toBe(6);
  expect(doc.validate()).toEqual(problems);
});

it("recomputes the proposal on submit when the field changed without an input event", () => {
  const { doc, dialog, apply, status, alert, submit, change, directSubmit } = editor();
  const before = doc.plan;
  change("6");
  expect(submit.disabled).toBe(false);
  change("4", false); // The DOM still displays a stale allowed preview.
  expect(submit.disabled).toBe(false);
  directSubmit();
  expect(alert.textContent).toMatch(/cut off Design/);
  expect(status.textContent).toBe(alert.textContent);
  expect(submit.disabled).toBe(true);
  expect(dialog.open).toBe(true);
  expect(apply).not.toHaveBeenCalled();
  expect(doc.plan).toBe(before);
  expect(doc.canUndo).toBe(false);
});

it("previews an aggregate tile budget conflict before Apply rather than allocating the expanded floor", () => {
  const { doc, dialog, apply, status, alert, submit, width, height, directSubmit } = editor(true);
  const before = doc.plan;
  width.value = height.value = String(LAYOUT_LIMITS.side);
  height.dispatchEvent(new Event("input", { bubbles: true }));
  expect(status.textContent).toMatch(/tiles across all floors/);
  expect(submit.disabled).toBe(true);
  directSubmit();
  expect(alert.textContent).toBe(status.textContent);
  expect(dialog.open).toBe(true);
  expect(apply).not.toHaveBeenCalled();
  expect(doc.plan).toBe(before);
  expect(doc.canUndo).toBe(false);
});

function enter(target: HTMLElement, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    key: "Enter", repeat: true, bubbles: true, cancelable: true, ...options,
  });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

function action(dialog: HTMLDialogElement, name: string) {
  return Array.from(dialog.querySelectorAll("button")).find(node => node.textContent === name)!;
}

it.each(["Add floor", "Duplicate floor", "New office"])("requires a fresh Enter for %s", label => {
  const { doc, dialog, apply } = editor();
  if (label === "New office") action(dialog, "Office").click();
  const trigger = action(dialog, label);
  trigger.focus();
  expect(enter(trigger)).toBe(true);
  expect(enter(trigger, { repeat: false })).toBe(false);
  trigger.click();
  const form = dialog.querySelector("form")!;
  const name = form.querySelector("input")!;
  expect(document.activeElement).toBe(name);
  for (const control of Array.from(form.querySelectorAll<HTMLElement>("input, button[type=submit]"))) {
    expect(enter(control)).toBe(true);
    expect(enter(control, { repeat: false })).toBe(false);
    expect(enter(control, { isComposing: true })).toBe(false);
    expect(enter(control, { key: " " })).toBe(false);
    expect(enter(control, { key: "ArrowUp" })).toBe(false);
  }
  expect(enter(trigger)).toBe(false); // Previous page has gone.
  expect(dialog.open).toBe(true);
  expect(apply).not.toHaveBeenCalled();
  expect(doc.dirty || doc.canUndo).toBe(false);
});

it("does not reopen a declined settings prompt while Enter stays down", () => {
  const { dialog, change } = editor();
  const ask = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  vi.stubGlobal("confirm", ask);
  change("6");
  const add = action(dialog, "Add floor");
  const activate = (repeat: boolean) => { if (!enter(add, { repeat })) add.click(); };
  activate(false);
  activate(true);
  expect(ask).toHaveBeenCalledOnce();
  expect(dialog.querySelector("h2")!.textContent).toBe("Office layout");
  activate(false);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(dialog.querySelector("h2")!.textContent).toBe("Add floor");
});

it("leaves unrelated controls, nested modals and retired floor dialogs alone", () => {
  const { dialog } = editor();
  expect(enter(dialog.querySelector("select")!)).toBe(false);
  expect(enter(action(dialog, "Cancel"))).toBe(false);
  expect(enter(action(dialog, "Office"))).toBe(true);
  action(dialog, "Office").click();
  expect(enter(dialog.querySelector("input")!)).toBe(true);
  expect(enter(action(dialog, "Make a copy"))).toBe(false);

  const inner = document.createElement("dialog");
  const nested = document.createElement("input");
  inner.append(nested);
  dialog.querySelector("form")!.append(inner);
  inner.showModal();
  expect(enter(nested)).toBe(false);
  inner.remove();
  const old = action(dialog, "New office");
  dialog.close();
  const next = editor();
  expect(enter(old)).toBe(false);
  expect(enter(action(next.dialog, "Add floor"))).toBe(true);
  next.dialog.parentElement!.remove();
  expect(enter(action(next.dialog, "Add floor"))).toBe(false);
});

function visibility() {
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++next, cb);
    return next;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect = disconnect;
  });
  const flush = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach(cb => cb(0));
  };
  const resize = () => window.dispatchEvent(new Event("resize"));
  return { frames, disconnect, flush, resize };
}

it("reveals keyboard focus and a changed dimension after native scrolling without applying the draft", () => {
  const { frames, flush } = visibility();
  const { dialog, width, height, change, status, apply, doc } = editor();
  Object.defineProperties(dialog, {
    clientTop: { value: 1 }, clientWidth: { value: 350 }, clientHeight: { value: 200 }, scrollHeight: { value: 520 },
  });
  dialog.getBoundingClientRect = () => new DOMRect(10, 10, 350, 202);
  let top = 190.5;
  height.getBoundingClientRect = () => new DOMRect(12, top - dialog.scrollTop, 120, 40);
  height.style.outlineStyle = "solid";
  height.style.outlineWidth = "2px";
  height.style.outlineOffset = "2px";
  height.focus();
  flush();
  expect(dialog.scrollTop).toBe(24);

  change("4");
  expect(status.textContent).toMatch(/cut off Design/);
  dialog.scrollTop = 0; // The native number input can scroll again after dispatching input.
  top = 250.5;
  flush();
  expect(dialog.scrollTop).toBe(84);
  expect(document.activeElement).toBe(height);
  expect(height.value).toBe("4");

  change("5");
  width.focus();
  expect(frames.size).toBe(1);
  flush();
  expect(dialog.scrollTop).toBe(84);
  expect(document.activeElement).toBe(width);
  expect(apply).not.toHaveBeenCalled();
  expect(doc.dirty || doc.canUndo).toBe(false);
});

it.each(["wheel", "touchmove"])("respects a deliberate %s before the pending keyboard reveal", type => {
  const { frames, flush } = visibility();
  const { dialog, height } = editor();
  Object.defineProperties(dialog, {
    clientWidth: { value: 350 }, clientHeight: { value: 200 }, scrollHeight: { value: 520 },
  });
  height.getBoundingClientRect = () => new DOMRect(12, 280, 120, 40);
  height.focus();
  expect(frames.size).toBe(1);
  dialog.dispatchEvent(new Event(type));
  dialog.scrollTop = 17;
  flush();
  expect(dialog.scrollTop).toBe(17);
  expect(document.activeElement).toBe(height);
});

it("ignores a nested target and retires an old field's pending reveal before reopening", async () => {
  const { frames, flush } = visibility();
  const { dialog, height } = editor();
  Object.defineProperties(dialog, {
    clientWidth: { value: 350 }, clientHeight: { value: 200 }, scrollHeight: { value: 520 },
  });
  const nested = document.createElement("dialog");
  const input = document.createElement("input");
  input.getBoundingClientRect = () => new DOMRect(12, 280, 120, 40);
  dialog.append(nested);
  nested.append(input);
  nested.showModal();
  input.focus();
  flush();
  expect(dialog.scrollTop).toBe(0);
  nested.remove();
  height.getBoundingClientRect = input.getBoundingClientRect;
  height.focus();
  expect(frames.size).toBe(1);
  const pending = [...frames.values()][0];
  dialog.close();
  await Promise.resolve();
  expect(frames.size).toBe(0);
  const next = editor();
  next.width.focus();
  pending(0);
  expect(dialog.scrollTop).toBe(0);
  expect(next.dialog.scrollTop).toBe(0);
  expect(document.activeElement).toBe(next.width);
});

it("scrolls only enough to reveal the same Floor control and leaves manual reading alone", () => {
  const { resize, flush } = visibility();
  const { dialog, submit, apply, doc } = editor();
  let height = 480;
  Object.defineProperties(dialog, {
    clientWidth: { value: 350 }, clientHeight: { get: () => height },
  });
  dialog.getBoundingClientRect = () => new DOMRect(10, 10, 350, height);
  submit.getBoundingClientRect = () => new DOMRect(12, 296 - dialog.scrollTop, 160, 40);
  submit.style.outlineWidth = "2px";
  submit.style.outlineOffset = "2px";
  submit.focus();
  resize();
  flush();
  expect(dialog.scrollTop).toBe(0);
  height = 200;
  resize();
  flush();
  expect(dialog.scrollTop).toBe(130);
  expect(document.activeElement).toBe(submit);
  dialog.scrollTop = 17;
  resize();
  flush();
  expect(dialog.scrollTop).toBe(17);
  expect(apply).not.toHaveBeenCalled();
  expect(doc.dirty || doc.canUndo).toBe(false);
});

it.each(["close", "remove", "owner", "owner close"] as const)("retires only the old floor watcher on %s", async path => {
  const { resize, frames, disconnect, flush } = visibility();
  const { dialog, submit } = editor();
  submit.focus();
  resize();
  expect(frames.size).toBe(1);
  const pending = [...frames.values()][0];
  if (path === "owner") dialog.parentElement!.remove();
  else if (path === "owner close") (dialog.parentElement as HTMLDialogElement).close();
  else if (path === "remove") dialog.remove();
  else dialog.close(); // The test double changes open without dispatching close.
  await Promise.resolve();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(frames.size).toBe(0);
  const next = editor();
  next.submit.focus();
  pending(0);
  expect(document.activeElement).toBe(next.submit);
  expect(next.dialog.scrollTop).toBe(0);
  resize();
  expect(frames.size).toBe(1);
  flush();
  next.dialog.dispatchEvent(new Event("close"));
  expect(disconnect).toHaveBeenCalledTimes(2);
  resize();
  expect(frames.size).toBe(0);
});
