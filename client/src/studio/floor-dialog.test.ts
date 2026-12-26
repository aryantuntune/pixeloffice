// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StudioDocument, withCollision } from "./document";
import { openFloors } from "./floor-dialog";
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
});

function editor(overBudget = false) {
  let plan = blankOffice("hq", "HQ", { name: "Ground", width: 7, height: 5 }), f = plan.floors[0];
  f.spawn = { x: 1, y: 1 };
  f.walls = Array.from({ length: 4 }, (_, y) => ({ x: 3, y }));
  f.areas = [{ x: 5, y: 1, w: 1, h: 1, name: "Design", type: "DEPARTMENT" }];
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
