// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { blankOffice } from "./floor-edits";
import { openFurniture } from "./furniture-dialog";
import { openPlacementDialog } from "./placement-dialog";

const plan = blankOffice("shared", "Office", { name: "Library", width: 26, height: 14 });
const floor = plan.floors[0], origin = { x: 1, y: 1 };

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true, value() { this.open = true; },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

function open() {
  const parent = document.createElement("dialog");
  document.body.append(parent);
  parent.showModal();
  const actions = { aim: vi.fn(), accept: vi.fn() };
  const dialog = openFurniture(parent, plan, floor, origin, actions);
  const search = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
  const item = dialog.querySelector<HTMLButtonElement>('.ms-shelf button[tabindex="0"]')!;
  const change = dialog.querySelector<HTMLButtonElement>(".ms-browse")!;
  return { dialog, parent, search, item, change, actions };
}

it("shows one neutrally named card and explains where Tic-Tac-Toe is available without placing it", () => {
  const { search, dialog, actions } = open();
  search.value = "noughts and crosses";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  const choices = dialog.querySelectorAll<HTMLButtonElement>(".ms-shelf button");
  expect(choices).toHaveLength(1);
  expect(choices[0].getAttribute("aria-label")).toBe("Board-game table");
  expect(choices[0].querySelector("strong")?.textContent).toBe("Board-game table");
  choices[0].click();
  expect(dialog.querySelector(".ms-sample strong")?.textContent).toBe("Board-game table");
  expect(dialog.querySelector(".ms-placement-fields")?.textContent)
    .toContain("Tic-Tac-Toe at supported stations; furniture elsewhere.");
  expect(actions.aim).not.toHaveBeenCalled();
  expect(actions.accept).not.toHaveBeenCalled();
});

function key(target: Element, init: KeyboardEventInit, prevented = false) {
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
  if (prevented) event.preventDefault();
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

it("blocks the held Enter default at both catalog handoffs and accepts a fresh press without waiting", () => {
  const { item, change, dialog, actions } = open();
  expect(key(item, {})).toBe(false);
  item.click(); // jsdom does not synthesize native button activation or implicit submission.
  const first = dialog.querySelector<HTMLInputElement>("form input:enabled")!;
  expect(document.activeElement).toBe(first);
  for (const target of [first, change, dialog.querySelector(".ms-primary")!]) {
    expect(key(target, { repeat: true })).toBe(true);
    expect(key(target, {})).toBe(false);
  }
  change.click();
  expect(document.activeElement).toBe(item);
  expect(key(item, { repeat: true })).toBe(true);
  expect(key(item, {})).toBe(false);
  expect(actions.aim).not.toHaveBeenCalled();
  expect(actions.accept).not.toHaveBeenCalled();
});

it("does not manually pick a result on repeated, composing or already consumed Enter", () => {
  const { search, dialog } = open();
  search.focus();
  expect(key(search, { repeat: true })).toBe(true);
  expect(key(search, { isComposing: true, repeat: true })).toBe(false);
  key(search, {}, true);
  expect(document.activeElement).toBe(search);
  expect(dialog.dataset.step).toBe("browse");
  expect(key(search, {})).toBe(true);
  expect(dialog.dataset.step).toBe("options");
});

it("leaves native Space, selection, editing and other placement forms alone", () => {
  const { parent, item, dialog, actions } = open();
  expect(key(item, { key: " ", repeat: true })).toBe(false);
  expect(key(item, { repeat: true, isComposing: true })).toBe(false);
  expect(key(dialog.querySelector("select")!, { repeat: true })).toBe(false);
  expect(key(dialog.querySelector(".ms-floor-row > button")!, { repeat: true })).toBe(false);
  expect(key(dialog.querySelector("form input:enabled")!, { key: "ArrowUp", repeat: true })).toBe(false);
  dialog.remove();
  const input = document.createElement("input");
  openPlacementDialog(parent, { title: "Other", floor, origin, fields: [input], update() {} }, actions);
  expect(key(input, { repeat: true })).toBe(false);
  expect(key(open().item, {})).toBe(false);
});
