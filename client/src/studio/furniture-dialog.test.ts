// @vitest-environment jsdom
import { computeAccessibleDescription } from "dom-accessibility-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { blankOffice } from "./floor-edits";
import { openFurniture } from "./furniture-dialog";
import { openPlacementDialog } from "./placement-dialog";
import { closePanel } from "./panel-lifetime";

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
  document.querySelectorAll<HTMLDialogElement>(".ms-placement").forEach(closePanel);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

function open() {
  const parent = document.createElement("dialog");
  document.body.append(parent);
  parent.showModal();
  const actions = { checkEdit: vi.fn(), aim: vi.fn(), accept: vi.fn() };
  const dialog = openFurniture(parent, plan, floor, origin, actions);
  const search = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
  const item = dialog.querySelector<HTMLButtonElement>('.ms-shelf button[tabindex="0"]')!;
  const change = dialog.querySelector<HTMLButtonElement>(".ms-browse")!;
  return { dialog, parent, search, item, change, actions };
}

it("describes each catalog's own retained choice when two catalogs share a document", () => {
  const first = open();
  first.search.value = "lamp";
  first.search.dispatchEvent(new Event("input", { bubbles: true }));
  const second = open();
  second.dialog.querySelector<HTMLButtonElement>('.ms-shelf button[aria-label="Pool table"]')!.click();
  second.search.focus();
  second.search.value = "ping";
  second.search.dispatchEvent(new Event("input", { bubbles: true }));
  const notes = Array.from(document.querySelectorAll<HTMLElement>(".ms-retained-choice"));
  expect(new Set(notes.map(note => note.id)).size).toBe(4);
  for (const [catalog, name] of [[first, "Chair"], [second, "Pool table"]] as const) {
    const text = name + " is still selected. Choose a result to change it.";
    expect(computeAccessibleDescription(catalog.search)).toBe(text);
    expect(computeAccessibleDescription(catalog.dialog.querySelector(".ms-primary")!)).toBe(text);
  }
});

it("explains the retained choice on both steps without choosing a filtered result", () => {
  const { dialog, search, actions } = open();
  const category = dialog.querySelector<HTMLSelectElement>(".ms-library select")!;
  const submit = dialog.querySelector<HTMLButtonElement>(".ms-primary")!;
  const notes = Array.from(dialog.querySelectorAll<HTMLElement>(".ms-retained-choice"));
  const count = dialog.querySelector<HTMLElement>(".ms-library [role=status]")!;
  const sample = dialog.querySelector(".ms-sample strong")!;
  const filter = (value: string) => {
    search.value = value;
    search.dispatchEvent(new Event("input", { bubbles: true }));
  };
  function expectMessage(text: string) {
    expect(notes).toHaveLength(2);
    for (const note of notes) {
      expect(note.textContent).toBe(text);
      expect(note.hidden).toBe(!text);
    }
    for (const target of [category, search, submit]) expect(computeAccessibleDescription(target)).toBe(text);
  }

  expectMessage("");
  category.value = "games";
  category.dispatchEvent(new Event("change", { bubbles: true }));
  expectMessage("Chair is still selected. Choose a result to change it.");
  expect(dialog.querySelector('.ms-shelf button[aria-pressed="true"]')).toBeNull();
  expect(sample.textContent).toBe("Chair");
  dialog.querySelector<HTMLButtonElement>('.ms-shelf button[aria-label="Pool table"]')!.click();
  expectMessage("");
  search.focus();
  filter("ping");
  expectMessage("Pool table is still selected. Choose a result to change it.");
  const originalCount = count.firstChild;
  const originalNote = notes[0].firstChild;
  filter("ping-pong");
  expect(count.firstChild).toBe(originalCount);
  expect(notes[0].firstChild).toBe(originalNote);
  filter("unknown");
  expectMessage("Pool table is still selected. Change your search or category to choose another item.");
  expect(count.textContent).toBe("0 items");
  expect(dialog.querySelector(".ms-shelf")?.textContent).toBe("No matches.");
  expect(key(search, {})).toBe(true);
  expect(dialog.dataset.step).toBe("browse");
  expect(document.activeElement).toBe(search);
  expect(sample.textContent).toBe("Pool table");
  expect(submit.disabled).toBe(false);
  filter("billiards");
  expectMessage("");
  expect(dialog.querySelector('.ms-shelf button[aria-pressed="true"]')?.getAttribute("aria-label")).toBe("Pool table");
  expect(actions.aim).not.toHaveBeenCalled();
  expect(actions.accept).not.toHaveBeenCalled();
});

it("preserves edited dimensions, quantity and gap while a filter hides the choice", () => {
  const { dialog, search, actions } = open();
  const field = (name: string) => Array.from(dialog.querySelectorAll("label"))
    .find(label => label.textContent?.startsWith(name))!.querySelector<HTMLInputElement>("input")!;
  const [items, decor] = Array.from(dialog.querySelectorAll<HTMLButtonElement>(".ms-collections button"));
  const filtered = () => dialog.querySelector<HTMLElement>(".ms-retained-choice")!;
  dialog.querySelector<HTMLButtonElement>('.ms-shelf button[aria-label="Rug"]')!.click();
  for (const [name, value] of [["Width", "3"], ["Height", "2"], ["Quantity", "2"], ["Gap in tiles", "1"]]) {
    const input = field(name);
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  search.value = "table";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  expect(filtered().textContent).toContain("Rug is still selected.");
  expect(dialog.querySelector(".ms-sample")?.textContent).toContain("7 × 2");
  decor.click();
  expect(filtered().hidden).toBe(true);
  items.click();
  expect(filtered().hidden).toBe(false);
  expect(field("Quantity").value).toBe("2");
  expect(field("Gap in tiles").value).toBe("1");
  expect(dialog.querySelector(".ms-sample")?.textContent).toContain("7 × 2");
  expect(key(search, { repeat: true })).toBe(true);
  expect(filtered().hidden).toBe(false);
  expect(key(search, {})).toBe(true);
  expect(filtered().hidden).toBe(true);
  expect(dialog.querySelector(".ms-sample strong")?.textContent).toBe("Table");
  expect(actions.aim).not.toHaveBeenCalled();
  expect(actions.accept).not.toHaveBeenCalled();
});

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
    .toContain("Tic-Tac-Toe uses 1 × 1 tiles. Leave a clear approach. Other sizes are decorative.");
  expect(actions.aim).not.toHaveBeenCalled();
  expect(actions.accept).not.toHaveBeenCalled();
});

function key(target: Element, init: KeyboardEventInit, prevented = false) {
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
  if (prevented) event.preventDefault();
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

it("switches between an arrangement and single pieces without leaking a quantity or size", () => {
  const { dialog, actions } = open();
  const quantity = dialog.querySelector<HTMLInputElement>("form input:enabled")!;
  quantity.value = "3";
  const [items, decor] = Array.from(dialog.querySelectorAll<HTMLButtonElement>(".ms-collections button"));
  decor.click();
  expect(dialog.querySelector(".ms-sample strong")?.textContent).toBe("Bookend display");
  expect(dialog.dataset.step).toBe("browse");
  const choices = dialog.querySelectorAll<HTMLButtonElement>(".ms-shelf button");
  expect(choices).toHaveLength(2);
  expect(choices[0].textContent).toContain("two bookshelves");
  expect(choices[1].textContent).toContain("5 × 2");
  choices[1].click();
  expect(quantity.disabled).toBe(true);
  expect(dialog.querySelector(".ms-sample strong")?.textContent).toBe("Soft-lit alcove");
  expect(dialog.querySelector("canvas")?.width).toBeGreaterThan(0);
  expect(dialog.querySelector("form input:enabled")).toBeNull();
  expect(actions.accept).not.toHaveBeenCalled();
  items.click();
  expect(dialog.querySelector(".ms-sample strong")?.textContent).toBe("Chair");
  dialog.querySelector<HTMLButtonElement>(".ms-shelf button")!.click();
  expect(quantity.disabled).toBe(false);
  expect(quantity.value).toBe("3");
  expect(dialog.querySelector(".ms-sample strong")?.textContent).toBe("Chair");
  expect(actions.aim).not.toHaveBeenCalled();
});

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
  closePanel(dialog);
  const input = document.createElement("input");
  openPlacementDialog(parent, { title: "Other", floor, origin, fields: [input], update() {} }, actions);
  expect(key(input, { repeat: true })).toBe(false);
  expect(key(open().item, {})).toBe(false);
});

describe("catalog reflow", () => {
  function fixture() {
    const frames = new Map<number, FrameRequestCallback>();
    const disconnect = vi.fn();
    const observe = vi.fn();
    const viewport = Object.assign(new EventTarget(), { width: 800, height: 180, offsetTop: 0 });
    let frame = 0, notify = () => {};
    vi.stubGlobal("visualViewport", viewport);
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
      frames.set(++frame, fn);
      return frame;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    vi.stubGlobal("ResizeObserver", class {
      constructor(next: () => void) { notify = next; }
      observe = observe;
      disconnect = disconnect;
    });
    const state = open();
    const { dialog, item } = state;
    const shelf = dialog.querySelector<HTMLElement>(".ms-shelf")!;
    const fields = dialog.querySelector<HTMLElement>(".ms-placement-fields")!;
    const quantity = dialog.querySelector<HTMLInputElement>("form input:enabled")!;
    const size = { inner: 100, top: 230, height: 40 };
    for (const port of [dialog, shelf, fields]) {
      Object.defineProperties(port, {
        clientWidth: { value: 320 },
        clientHeight: { get: () => port === dialog ? 180 : size.inner },
        scrollHeight: { value: 500 },
      });
      port.style.overflowY = "auto";
      port.getBoundingClientRect = () => new DOMRect(0, port === dialog ? 0 : size.top - dialog.scrollTop, 320, port.clientHeight);
    }
    for (const control of [item, quantity]) {
      const port = control === item ? shelf : fields;
      control.style.outlineWidth = "2px";
      control.style.outlineStyle = "solid";
      control.style.outlineOffset = "2px";
      control.getBoundingClientRect = () =>
        new DOMRect(8, size.top + 120 - dialog.scrollTop - port.scrollTop, 100, size.height);
    }
    state.search.focus();
    item.focus();
    const resize = () => {
      viewport.width--;
      viewport.dispatchEvent(new Event("resize"));
    };
    const flush = () => {
      const callbacks = Array.from(frames.values());
      frames.clear();
      callbacks.forEach(fn => fn(0));
    };
    return { ...state, shelf, fields, quantity, size, viewport, frames, resize, flush, disconnect, observe, notify: () => notify() };
  }

  it("fits the inner shelf before the outer dialog, even when the entire shelf starts below the viewport", () => {
    const { dialog, item, shelf, fields, frames, resize, flush, notify, observe, actions } = fixture();
    expect(observe.mock.calls).toEqual([[dialog], [shelf], [fields]]);
    notify();
    window.dispatchEvent(new Event("resize"));
    expect(frames.size).toBe(0);
    resize();
    resize();
    notify();
    expect(frames.size).toBe(1);
    flush();
    expect(shelf.scrollTop).toBe(64);
    expect(dialog.scrollTop).toBe(150);
    expect(fields.scrollTop).toBe(0);
    expect(document.activeElement).toBe(item);
    expect(actions.aim).not.toHaveBeenCalled();
    expect(actions.accept).not.toHaveBeenCalled();
    shelf.scrollTop = 11;
    notify();
    flush();
    expect(shelf.scrollTop).toBe(11);
  });

  it("corrects a changed fields port alone and uses just the dialog for overflow-visible fields", () => {
    const { dialog, fields, shelf, size, quantity, notify, resize, flush } = fixture();
    size.top = 30;
    quantity.focus();
    size.inner = 90;
    notify();
    flush();
    expect(fields.scrollTop).toBe(74);
    expect(dialog.scrollTop).toBe(0);
    fields.style.overflowY = "visible";
    fields.scrollTop = 0;
    resize();
    flush();
    expect(fields.scrollTop).toBe(0);
    expect(dialog.scrollTop).toBe(14);
    expect(shelf.scrollTop).toBe(0);
    expect(document.activeElement).toBe(quantity);
  });

  it("does not chase a scroll or a focus change after queuing a resize", () => {
    const { item, quantity, shelf, fields, dialog, resize, flush, frames } = fixture();
    resize();
    shelf.scrollTop = 27;
    flush();
    expect(shelf.scrollTop).toBe(27);
    expect(dialog.scrollTop).toBe(0);
    resize();
    const previous = Array.from(frames.values())[0];
    quantity.focus();
    expect(frames.size).toBe(0);
    resize();
    previous(0);
    expect(shelf.scrollTop).toBe(27);
    expect(fields.scrollTop).toBe(0);
    expect(dialog.scrollTop).toBe(0);
    flush();
    expect(fields.scrollTop).toBe(64);
    expect(document.activeElement).toBe(quantity);
    expect(document.activeElement).not.toBe(item);
  });

  it("keeps one edge for a field taller than its port", () => {
    const { shelf, size, resize, flush, dialog } = fixture();
    size.height = 140;
    resize();
    flush();
    expect(shelf.scrollTop).toBe(116);
    const offset = dialog.scrollTop;
    size.inner = 98;
    resize();
    flush();
    expect(shelf.scrollTop).toBe(116);
    expect(dialog.scrollTop).toBe(offset);
  });

  it.each(["hidden", "disabled", "inert", "nested", "detached", "closed parent"])(
    "skips the old target if it is %s at paint", mode => {
      const { item, shelf, dialog, parent, resize, frames, flush, disconnect } = fixture();
      resize();
      if (mode === "hidden") item.hidden = true;
      if (mode === "disabled") item.disabled = true;
      if (mode === "inert") shelf.setAttribute("inert", "");
      if (mode === "nested") {
        // Change the owner without a focusin that would cancel the frame.
        shelf.setAttribute("role", "dialog");
        expect(document.activeElement).toBe(item);
        expect(frames.size).toBe(1);
      }
      if (mode === "detached") dialog.remove();
      if (mode === "closed parent") parent.open = false;
      flush();
      expect(shelf.scrollTop).toBe(0);
      expect(dialog.scrollTop).toBe(0);
      if (mode === "detached" || mode === "closed parent") expect(disconnect).toHaveBeenCalledOnce();
    },
  );

  it("retires the old frame before aim and reconnects only the returned catalog", () => {
    const { dialog, quantity, actions, frames, fields, resize, flush, observe, disconnect } = fixture();
    const form = dialog.querySelector("form")!;
    Object.defineProperty(form, "getClientRects", { value: () => [new DOMRect()] });
    quantity.focus();
    resize();
    const old = Array.from(frames.values())[0];
    form.requestSubmit();
    expect(actions.aim).toHaveBeenCalledOnce();
    expect(dialog.isConnected).toBe(false);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(frames.size).toBe(0);
    actions.aim.mock.calls[0][1](origin);
    expect(observe).toHaveBeenCalledTimes(6);
    dialog.dispatchEvent(new Event("close"));
    resize();
    old(0);
    expect(fields.scrollTop).toBe(0);
    expect(frames.size).toBe(1);
    flush();
    expect(fields.scrollTop).toBe(64);
    resize();
    closePanel(dialog);
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(frames.size).toBe(0);
    expect(actions.accept).not.toHaveBeenCalled();
  });

  it("adds no resize owner to an ordinary form or a failed catalog open", () => {
    const { parent, dialog, viewport, observe, actions } = fixture();
    const removeWindow = vi.spyOn(window, "removeEventListener");
    const removeViewport = vi.spyOn(viewport, "removeEventListener");
    closePanel(dialog);
    expect(removeWindow).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(removeViewport).toHaveBeenCalledWith("resize", expect.any(Function));
    const addWindow = vi.spyOn(window, "addEventListener");
    const addViewport = vi.spyOn(viewport, "addEventListener");
    openPlacementDialog(parent, { title: "Other", floor, origin, fields: [], update() {} }, actions);
    vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementationOnce(() => { throw Error("rejected"); });
    expect(() => openFurniture(parent, plan, floor, origin, actions)).toThrow("rejected");
    expect(observe).toHaveBeenCalledTimes(3);
    expect(addWindow.mock.calls.map(([type]) => type)).not.toContain("resize");
    expect(addViewport.mock.calls.map(([type]) => type)).not.toContain("resize");
  });
});
