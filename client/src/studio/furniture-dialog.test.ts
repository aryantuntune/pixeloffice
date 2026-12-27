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

it("tracks the reached pane without changing the selection, field values or focus", () => {
  const { dialog, search, item, actions } = open();
  const quantity = dialog.querySelector<HTMLInputElement>("form input:enabled")!;
  const cancel = dialog.querySelector<HTMLButtonElement>(".ms-floor-row > button")!;
  quantity.focus();
  expect(dialog.dataset.step).toBe("options");
  quantity.value = "2";
  quantity.dispatchEvent(new Event("input", { bubbles: true }));
  cancel.focus();
  expect(dialog.dataset.step).toBe("options");
  search.focus();
  expect(dialog.dataset.step).toBe("browse");
  search.value = "chair";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(document.activeElement).toBe(search);
  const card = dialog.querySelector<HTMLButtonElement>(".ms-shelf button[tabindex='0']")!;
  expect(card.textContent).toBe(item.textContent);
  const submit = dialog.querySelector<HTMLButtonElement>("form .ms-primary")!;
  submit.focus();
  expect(dialog.dataset.step).toBe("options");
  expect(document.activeElement).toBe(submit);
  card.focus();
  expect(dialog.dataset.step).toBe("browse");
  expect(document.activeElement).toBe(card);
  expect(search.value).toBe("chair");
  expect(quantity.value).toBe("2");
  expect(actions.aim).not.toHaveBeenCalled();
  expect(actions.accept).not.toHaveBeenCalled();
});

it("keeps the chosen stage through header, nested, retired and unrelated focus", () => {
  const { parent, dialog, search, item, actions } = open();
  item.click();
  expect(dialog.dataset.step).toBe("options");
  const nested = document.createElement("dialog");
  const other = document.createElement("input");
  nested.append(other);
  dialog.querySelector(".ms-library")!.append(nested);
  nested.showModal();
  other.focus();
  search.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(dialog.dataset.step).toBe("options");
  nested.remove();
  const sibling = document.createElement("button");
  parent.append(sibling);
  sibling.focus();
  expect(dialog.dataset.step).toBe("options");
  search.focus();
  expect(dialog.dataset.step).toBe("browse");
  item.click();
  parent.open = false;
  search.focus();
  expect(dialog.dataset.step).toBe("options");
  parent.open = true;
  sibling.focus();
  dialog.open = false;
  search.focus();
  expect(dialog.dataset.step).toBe("options");
  expect(actions.aim).not.toHaveBeenCalled();
  expect(actions.accept).not.toHaveBeenCalled();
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
