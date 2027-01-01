// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import * as downloads from "./map-download";
import * as pictures from "./floor-picture";
import { StudioDocument } from "./document";
import { addFloor, blankOffice } from "./floor-edits";
import { mountWorkspace } from "./workspace";
import * as workspace from "./workspace";
import { StudioSession, type StudioRoom } from "./session";
import { createMapStudio } from "../ui/map-studio";
import { HttpDraftStore } from "./draft-http";
import { PlanSurface } from "./surface";

let studio: ReturnType<typeof mountWorkspace>;
const texture = vi.fn<() => HTMLCanvasElement | null>();
const plan = buildDefaultBuilding();
const active = {
  storeId: "482df86e-b246-40ab-a7cf-b44598b8f6e6", id: plan.id, building: plan,
  name: plan.name, storageMode: "memory" as const, revision: 1, draftRevision: 1,
};
const find = <T extends HTMLElement = HTMLElement>(query: string) => document.querySelector<T>(query)!;
const part = <T extends HTMLElement = HTMLElement>(id: string) => find<T>(`[data-id="${id}"]`);
const tool = (id: string) => find<HTMLButtonElement>(`[data-tool="${id}"]`);
const escape = (target: HTMLElement) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

beforeEach(async () => {
  // JSDOM does not provide native dialog, canvas or ResizeObserver implementations.
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true, value() { this.setAttribute("open", ""); },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true, value() { this.removeAttribute("open"); this.dispatchEvent(new Event("close")); },
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HttpDraftStore.prototype, "active").mockResolvedValue(active);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected request")));
  texture.mockReset().mockReturnValue(null);
  studio = mountWorkspace(document.body, {
    storage: { base: "", token: null }, texture, onOpenChange: vi.fn(),
  });
  studio.open();
  await vi.waitFor(() => expect(part("state").textContent).toBe("Live v1"));
});

afterEach(() => {
  studio?.destroy();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  Reflect.deleteProperty(document, "elementFromPoint");
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  document.body.replaceChildren();
});

it("treats File and View as separate disclosures and returns focus before closing the editor", () => {
  const files = part<HTMLDetailsElement>("files"), guides = part<HTMLDetailsElement>("guides");
  files.open = true;
  tool("export").focus();
  expect(files.open).toBe(true);
  guides.querySelector("summary")!.focus();
  expect(files.open).toBe(false);
  guides.open = true;
  const grid = guides.querySelector<HTMLInputElement>('[value="grid"]')!;
  grid.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  find(".ms-shell").dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(guides.open).toBe(true);
  grid.focus();
  grid.click();
  expect(guides.open && grid.checked).toBe(true);
  expect(escape(grid)).toBe(false);
  expect(guides.open).toBe(false);
  expect(document.activeElement).toBe(guides.querySelector("summary"));
  expect(studio.isOpen).toBe(true);
  files.open = true;
  files.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(files.open).toBe(true);
  tool("select").dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(files.open).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps shortcut help isolated from edits and removes it on access loss", () => {
  part("shortcuts").click();
  const help = find<HTMLDialogElement>(".ms-shortcuts");
  expect(help.open).toBe(true);
  const save = new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true });
  expect(help.dispatchEvent(save)).toBe(false);
  expect(document.querySelector(".ms-drafts")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  studio.close();
  expect(help.open).toBe(false);
  expect(studio.isOpen).toBe(false);
});

const childPanels = [
  ["shortcuts", ".ms-shortcuts", () => part("shortcuts").click()],
  ["floors", ".ms-floors", () => tool("floors").click()],
  ["add", ".ms-add-menu", () => tool("add").click()],
  ["placement", ".ms-placement", () => {
    tool("add").click();
    find<HTMLButtonElement>(".ms-add-menu > button:nth-of-type(2)").click();
  }],
  ["compare", ".ms-review", () => part("compare").click()],
  ["drafts", ".ms-drafts", () => tool("drafts").click()],
] as const;

for (const [name, selector, open] of childPanels) {
  it.each(["ordinary", "throws", "delayed"])("retires only the current " + name + " on a %s child close", async mode => {
    const pending = vi.spyOn(HttpDraftStore.prototype, "overview").mockImplementation(() => new Promise(() => {}));
    const compare = vi.spyOn(HttpDraftStore.prototype, "active").mockImplementation(() => new Promise(() => {}));
    const edit = vi.spyOn(StudioDocument.prototype, "apply");
    const parent = find<HTMLDialogElement>(".ms-shell");
    const unrelated = document.createElement("dialog");
    document.body.append(unrelated);
    unrelated.showModal();
    open();
    const child = find<HTMLDialogElement>(selector);
    expect(child?.open).toBe(true);
    const read = () => name === "drafts" ? pending.mock.calls.at(-1)?.[0] :
      name === "compare" ? compare.mock.calls.at(-1)?.[0] : undefined;
    const first = read();
    if (name === "compare" || name === "drafts") expect(first?.aborted).toBe(false);
    const close = vi.spyOn(child, "close");
    if (mode === "throws") close.mockImplementation(() => { throw new Error("failed child close"); });
    if (mode === "delayed") close.mockImplementation(() => child.removeAttribute("open"));
    studio.close();
    studio.close();
    expect(close).toHaveBeenCalledOnce();
    expect(child.open || child.isConnected).toBe(false);
    expect(unrelated.open && unrelated.isConnected).toBe(true);
    expect(parent.open).toBe(false);
    if (first) expect(first.aborted).toBe(true);
    studio.open();
    open();
    const current = find<HTMLDialogElement>(selector);
    expect(current).not.toBe(child);
    const next = read();
    child.dispatchEvent(new Event("close"));
    await Promise.resolve();
    expect(parent.querySelectorAll("dialog[open]")).toHaveLength(1);
    expect(current.open && current.isConnected).toBe(true);
    if (first) expect(next?.aborted).toBe(false);
    studio.close();
    expect(current.open || current.isConnected).toBe(false);
    if (next) expect(next.aborted).toBe(true);
    expect(edit).not.toHaveBeenCalled();
    expect(studio.dirty).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    unrelated.remove();
  });
}

it("selects the exact desk and seat, keeps Delete outside the coordinate form and clears them on floor change", () => {
  const floor = part<HTMLSelectElement>("floor");
  const inventory = part<HTMLSelectElement>("items");
  floor.value = "floor-2";
  floor.dispatchEvent(new Event("change"));
  inventory.selectedIndex = Array.from(inventory.options).findIndex(o => o.text.startsWith("Engineering desk"));
  inventory.dispatchEvent(new Event("change"));
  const details = part("inspector");
  expect(details.querySelector("h2")?.textContent).toBe("Engineering desk");
  expect(details.textContent).toContain("moves with this desk");
  expect(details.querySelector(".ms-remove")?.closest("form")).toBeNull();
  expect(part("drawer").getAttribute("aria-label")).toContain("Engineering desk");
  find("#ms-panel").scrollTop = 130;
  expect(details.querySelectorAll('form input[type="number"]')).toHaveLength(2);
  floor.value = "floor-1";
  floor.dispatchEvent(new Event("change"));
  expect(inventory.selectedIndex).toBe(0);
  expect(find("#ms-panel").scrollTop).toBe(0);
  expect(part("drawer").getAttribute("aria-label")).toBe("Inspector");
  expect(details.querySelector("h2")?.textContent).toBe(floor.selectedOptions[0].text);
  expect(details.querySelector(".ms-remove")).toBeNull();
  expect(studio.dirty).toBe(false);
});

async function importGround(imported: typeof plan) {
  const file = part<HTMLInputElement>("file");
  const text = JSON.stringify(imported);
  Object.defineProperty(file, "files", { value: [{ size: text.length, text: async () => text }] });
  file.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(part("state").textContent).toBe("Imported copy"));
  const floor = part<HTMLSelectElement>("floor");
  floor.value = imported.floors[0].id;
  floor.dispatchEvent(new Event("change"));
  return part<HTMLSelectElement>("items");
}

it("resets only the selected saved caption, preserves focus and restores the exact import on Undo", async () => {
  const imported = structuredClone(plan);
  imported.floors[0].portals[0].label = "Elevator ↑ Floor 1";
  imported.floors[1].name = "Engineering";
  imported.floors[1].portals[0].label = "Return to the lobby";
  const inventory = await importGround(imported);
  const select = () => {
    inventory.selectedIndex = Array.from(inventory.options).findIndex(o => o.text.startsWith("Elevator ↑"));
    inventory.dispatchEvent(new Event("change"));
  };
  const reset = () => Array.from(part("inspector").querySelectorAll("button"))
    .find(b => b.textContent === "Use destination name");
  select();
  expect(part("inspector").textContent).toContain("To Engineering at 19, 27");
  expect(inventory.selectedOptions[0].text).toBe("Elevator ↑ Floor 1 · 24, 18");
  const stale = reset()!;
  const edit = vi.spyOn(StudioDocument.prototype, "apply");
  tool("preview").click();
  stale.click();
  expect(find("#ms-hint").textContent).toContain("Up · Elevator ↑ Engineering (“Elevator ↑ Floor 1”)");
  tool("preview").click();
  select();
  stale.click();
  expect(edit).not.toHaveBeenCalled();
  const current = reset()!;
  current.focus();
  current.click();
  expect(edit).toHaveBeenCalledOnce();
  expect(reset()).toBeUndefined();
  expect(inventory.selectedOptions[0].text).toBe("Elevator ↑ Engineering · 24, 18");
  expect(document.activeElement).toBe(inventory);
  const owner = edit.mock.contexts[0] as StudioDocument;
  const changed = structuredClone(imported);
  delete changed.floors[0].portals[0].label;
  expect(owner.plan).toEqual(changed);
  expect(owner.dirty).toBe(true);
  tool("undo").click();
  expect(JSON.parse(owner.export())).toEqual(imported);
  expect(owner.dirty).toBe(false);
  tool("redo").click();
  expect(owner.plan).toEqual(changed);
  expect(fetch).not.toHaveBeenCalled();
});

async function separateElevator() {
  const imported = structuredClone(plan);
  const art = imported.floors[0].furniture.find(piece => piece.kind === "elevator")!;
  // A valid file can have a standalone nonsolid sprite next to its portal.
  art.x = 23;
  const inventory = await importGround(imported);
  inventory.selectedIndex = Array.from(inventory.options).findIndex(o => o.text === "Elevator · 23, 18");
  inventory.dispatchEvent(new Event("change"));
  part("drawer").click();
  const { form, x, apply } = positionForm();
  x.value = "24";
  apply.focus();
  return { imported, inventory, form, apply };
}

it("retains the unsaved plan and both history directions after an exceptional child close", async () => {
  const { imported, form } = await separateElevator();
  const edit = vi.spyOn(StudioDocument.prototype, "apply");
  form.requestSubmit();
  const owner = edit.mock.contexts[0];
  if (!(owner instanceof StudioDocument)) throw new Error("Expected the local Studio document.");
  const retained = owner.export();
  tool("floors").click();
  const child = find<HTMLDialogElement>(".ms-floors");
  vi.spyOn(child, "close").mockImplementation(() => { throw new Error("close"); });
  studio.close();
  studio.open();
  expect(studio.dirty).toBe(true);
  expect(owner.export()).toBe(retained);
  expect(edit).toHaveBeenCalledOnce();
  tool("undo").click();
  expect(studio.dirty).toBe(false);
  expect(JSON.parse(owner.export())).toEqual(imported);
  tool("redo").click();
  expect(owner.export()).toBe(retained);
  expect(fetch).not.toHaveBeenCalled();
});

it("ignores a late close after returning from aim to the very same placement form", () => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  tool("add").click();
  find<HTMLButtonElement>(".ms-add-menu > button:last-child").click();
  const dialog = find<HTMLDialogElement>(".ms-placement");
  const form = dialog.querySelector("form")!;
  Object.defineProperty(form, "getClientRects", { value: () => [new DOMRect()] });
  const close = vi.spyOn(dialog, "close").mockImplementationOnce(() => dialog.removeAttribute("open"));
  dialog.querySelector<HTMLButtonElement>(".ms-shelf button")!.click();
  form.requestSubmit();
  expect(dialog.isConnected).toBe(false);
  part("trip-back").click();
  expect(find(".ms-placement")).toBe(dialog);
  dialog.dispatchEvent(new Event("close"));
  expect(dialog.isConnected && dialog.open).toBe(true);
  close.mockImplementationOnce(() => { throw new Error("second close"); });
  studio.close();
  expect(close).toHaveBeenCalledTimes(2);
  expect(dialog.isConnected || dialog.open).toBe(false);
  expect(studio.dirty).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it("reports the exact File export outcome and preserves the selected edit until an explicit undo", async () => {
  const { inventory, form } = await separateElevator();
  form.requestSubmit();
  inventory.selectedIndex = Array.from(inventory.options).findIndex(o => o.text.startsWith("Arrival point"));
  inventory.dispatchEvent(new Event("change"));
  expect(inventory.selectedIndex).toBeGreaterThan(0);
  expect(studio.dirty).toBe(true);
  const selected = inventory.value;
  const files = part<HTMLDetailsElement>("files");
  const summary = files.querySelector("summary")!;
  const hint = find("#ms-hint");
  const request = vi.spyOn(downloads, "requestMapDownload")
    .mockReturnValueOnce("preparation-failed").mockReturnValueOnce("activation-uncertain")
    .mockReturnValueOnce("requested");
  for (const [i, text] of ["Couldn’t prepare", "Check your downloads", "JSON download requested."].entries()) {
    files.open = true;
    tool("export").focus();
    tool("export").click();
    expect(hint.textContent).toContain(text);
    expect(hint.classList.contains("ms-alert")).toBe(i < 2);
    expect(part("file-result").getAttribute("aria-hidden")).toBe("true");
    expect(part("file-result").textContent).toBe(hint.textContent);
    expect(part("file-result").classList.contains("ms-alert")).toBe(i < 2);
    expect(document.activeElement).toBe(summary);
    expect(files.open).toBe(false);
    expect(request).toHaveBeenCalledTimes(i + 1);
    expect(studio.dirty).toBe(true);
    expect(inventory.value).toBe(selected);
    expect(tool("undo").disabled).toBe(false);
  }
  expect(new Set(request.mock.calls.map(([serialize]) => serialize())).size).toBe(1);
  tool("undo").click();
  expect(tool("redo").disabled).toBe(false);
  expect(part("file-result").textContent).toBe("");
  studio.close();
  tool("export").click();
  expect(request).toHaveBeenCalledTimes(3);
});

it("offers a floor picture beside JSON, keeps File focus and reports unavailable artwork", async () => {
  const files = part<HTMLDetailsElement>("files");
  const summary = files.querySelector("summary")!;
  files.open = true;
  const picture = tool("picture");
  expect(picture).toBe(tool("export").nextElementSibling);
  expect(picture.getAttribute("aria-label")).toBe("Download floor picture (PNG)");
  const json = vi.spyOn(downloads, "requestMapDownload");
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click");
  picture.focus();
  picture.click();
  await vi.waitFor(() => expect(find("#ms-hint").textContent).toMatch(/artwork/i));
  expect(files.open).toBe(false);
  expect(document.activeElement).toBe(summary);
  expect(part("file-result").textContent).toBe(find("#ms-hint").textContent);
  expect(find("#ms-hint").classList.contains("ms-alert")).toBe(true);
  expect(picture.disabled).toBe(false);
  expect(studio.dirty).toBe(false);
  expect(json).not.toHaveBeenCalled();
  expect(anchor).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

function holdPicture() {
  let finish!: () => void;
  let owned!: () => boolean;
  const request = vi.spyOn(pictures, "requestFloorPicture").mockImplementationOnce(async (_, __, current) => {
    owned = current;
    await new Promise<void>(resolve => { finish = resolve; });
    return current() ? "requested" : "cancelled";
  });
  const picture = tool("picture");
  picture.click();
  expect(owned()).toBe(true);
  expect(picture.disabled).toBe(true);
  expect(picture.getAttribute("aria-busy")).toBe("true");
  expect(find("#ms-hint").textContent).toMatch(/Preparing/);
  picture.click();
  expect(request).toHaveBeenCalledTimes(1);
  return { owned, finish: async () => {
    finish();
    await request.mock.results[0].value;
    expect(owned()).toBe(false);
    expect(picture.getAttribute("aria-busy")).toBe("false");
  } };
}

it.each(["edit", "floor", "close", "preview"])("retires a picture through %s and return to the same plan", async action => {
  const { form, x } = arrival();
  const attempt = holdPicture();
  if (action === "floor") {
    const picker = part<HTMLSelectElement>("floor");
    const original = picker.value;
    for (const id of ["floor-1", original]) {
      picker.value = id;
      picker.dispatchEvent(new Event("change"));
    }
  } else if (action === "edit") {
    x.value = "23";
    form.requestSubmit();
    expect(studio.dirty).toBe(true);
    tool("undo").click();
    expect(studio.dirty).toBe(false);
    expect(tool("redo").disabled).toBe(false);
  } else if (action === "preview") {
    tool("preview").click();
    tool("preview").click();
  } else {
    studio.close();
    studio.open();
  }
  expect(attempt.owned()).toBe(false);
  const status = find("#ms-hint").textContent;
  await attempt.finish();
  expect(find("#ms-hint").textContent).toBe(status);
  expect(tool("picture").disabled).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it("never activates a held picture for a detached editor", async () => {
  const attempt = holdPicture();
  find(".ms-shell").remove();
  expect(attempt.owned()).toBe(false);
  await attempt.finish();
});

it("leaves the selected edit, zoom and JSON available while preparing the current floor", async () => {
  const { form, inventory } = await separateElevator();
  form.requestSubmit();
  inventory.selectedIndex = 1;
  inventory.dispatchEvent(new Event("change"));
  const selected = inventory.value;
  const attempt = holdPicture();
  tool("plus").click();
  vi.spyOn(downloads, "requestMapDownload").mockReturnValue("requested");
  tool("export").click();
  expect(attempt.owned()).toBe(true);
  await attempt.finish();
  expect(find("#ms-hint").textContent).toBe("JSON download requested.");
  expect(inventory.value).toBe(selected);
  expect(studio.dirty).toBe(true);
  expect(tool("undo").disabled).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["admission", "lease", "check", "previous office"])("rechecks picture access after a change of %s", async change => {
  studio.destroy();
  const room = { current: { storeId: active.storeId } };
  const access = new AbortController();
  const guard = {
    lifetime: () => access.signal, check: vi.fn(), beforeWrite: vi.fn(), complete: vi.fn(), denied: vi.fn(),
  };
  studio = mountWorkspace(document.body, {
    storage: { base: "", token: null, guard, room }, texture, onOpenChange: vi.fn(),
  });
  studio.open();
  await vi.waitFor(() => expect(part("state").textContent).toBe("Live v1"));
  const attempt = holdPicture();
  if (change === "admission") room.current = { ...room.current };
  if (change === "lease") access.abort();
  if (change === "check") guard.check.mockImplementation(() => { throw new Error("No access"); });
  if (change === "previous office") room.current = { storeId: "7a449b02-6c86-4619-abc2-666399a3e857" };
  expect(attempt.owned()).toBe(false);
  await attempt.finish();
  expect(find("#ms-hint").textContent).toMatch(/cancelled/);
  if (change === "previous office") {
    expect(tool("picture").disabled).toBe(true);
    expect(tool("export").disabled).toBe(false);
  }
  expect(guard.beforeWrite).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("returns to the object picker when an accepted move attaches loose elevator art to a portal", async () => {
  const { imported, inventory, form, apply } = await separateElevator();
  const edit = vi.spyOn(StudioDocument.prototype, "apply");
  form.requestSubmit();
  expect(edit).toHaveBeenCalledOnce();
  expect(apply.isConnected).toBe(false);
  expect(part("inspector").querySelector("form")).toBeNull();
  expect(inventory.selectedIndex).toBe(0);
  expect(document.activeElement).toBe(inventory);
  expect(part("drawer").getAttribute("aria-expanded")).toBe("true");
  expect(find("#ms-hint").textContent).toBe("Moved Elevator.");
  const owner = edit.mock.contexts[0];
  if (!(owner instanceof StudioDocument)) throw new Error("The move did not apply to a Studio document.");
  expect(owner.plan).toEqual(plan);
  tool("undo").click();
  expect(JSON.parse(owner.export())).toEqual(imported);
  expect(tool("undo").disabled).toBe(true);
  expect(studio.dirty).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["focus", "floor", "close"])("does not follow retired art across a %s change", async change => {
  const { inventory, form } = await separateElevator();
  const focus = vi.spyOn(inventory, "focus");
  vi.spyOn(PlanSurface.prototype, "reveal").mockImplementationOnce(() => {
    if (change === "focus") tool("select").focus();
    if (change === "close") studio.close();
    if (change === "floor") {
      const floor = part<HTMLSelectElement>("floor");
      floor.value = "floor-1";
      floor.dispatchEvent(new Event("change"));
    }
  });
  form.requestSubmit();
  expect(focus).not.toHaveBeenCalled();
  if (change === "focus") expect(document.activeElement).toBe(tool("select"));
  if (change === "floor") expect(part<HTMLSelectElement>("floor").value).toBe("floor-1");
  if (change === "close") expect(studio.isOpen).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

function arrival() {
  const floor = part<HTMLSelectElement>("floor");
  floor.value = plan.floors.find(f => f.name === "Ground Floor")!.id;
  floor.dispatchEvent(new Event("change"));
  const items = part<HTMLSelectElement>("items");
  items.selectedIndex = Array.from(items.options).findIndex(o => o.text.startsWith("Arrival point"));
  items.dispatchEvent(new Event("change"));
  return positionForm();
}

function positionForm() {
  const form = part("inspector").querySelector("form")!;
  const [x, y] = Array.from(form.querySelectorAll("input"));
  return { form, x, y, apply: form.querySelector("button")! };
}

it.each(["x", "y", "apply"] as const)("keeps %s focus on the same object through a coordinate edit and its next edit", key => {
  const old = arrival();
  const items = part<HTMLSelectElement>("items"), value = items.value;
  part("drawer").click();
  old.x.value = "23";
  old[key].focus();
  expect(studio.dirty).toBe(false);
  const panel = find("#ms-panel"), aside = find("aside");
  panel.scrollTop = 98;
  aside.scrollTop = 25;
  old.form.requestSubmit();
  const next = positionForm();
  expect(document.activeElement).toBe(next[key]);
  expect([next.x.value, next.y.value]).toEqual(["23", "19"]);
  expect(items.value).toBe(value);
  expect(part("drawer").getAttribute("aria-expanded")).toBe("true");
  expect([panel.scrollTop, aside.scrollTop]).toEqual([98, 25]);
  expect(studio.dirty).toBe(true);
  next.x.value = "22";
  next.form.requestSubmit();
  expect(document.activeElement).toBe(positionForm()[key]);
  expect(positionForm().x.value).toBe("22");
  tool("undo").click();
  expect(tool("undo").disabled).toBe(false);
  tool("undo").click();
  expect(studio.dirty).toBe(false);
  expect(tool("undo").disabled).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps the native field and undo position on no-op and rejected coordinates", () => {
  const { x, form } = arrival();
  x.focus();
  for (const value of ["24", "0", "24"]) {
    x.value = value;
    form.requestSubmit();
    expect(document.activeElement).toBe(x);
    expect(positionForm().x.value).toBe(value);
    expect(find("#ms-hint").classList.contains("ms-alert")).toBe(value === "0");
    expect(tool("undo").disabled).toBe(true);
    expect(studio.dirty).toBe(false);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it("does not reclaim a deliberate focus change or revive a retired coordinate form", () => {
  const old = arrival();
  const inventory = part<HTMLSelectElement>("items");
  old.x.value = "23";
  inventory.focus();
  old.form.requestSubmit();
  expect(positionForm().x.value).toBe("23");
  expect(document.activeElement).toBe(inventory);
  old.x.value = "22";
  old.form.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(positionForm().x.value).toBe("23");
  expect(document.activeElement).toBe(inventory);
  tool("undo").click();
  expect(studio.dirty).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it("leaves focus in a newer owner during a move and ignores closed or covered forms", () => {
  const { form, x } = arrival();
  x.focus();
  x.value = "23";
  vi.spyOn(PlanSurface.prototype, "reveal").mockImplementationOnce(() => tool("select").focus());
  form.requestSubmit();
  expect(document.activeElement).toBe(tool("select"));
  const current = positionForm();
  current.x.value = "22";
  part("shortcuts").click();
  current.form.requestSubmit();
  expect(positionForm().form).toBe(current.form);
  expect(document.querySelector(".ms-shortcuts[open]")).not.toBeNull();
  find<HTMLDialogElement>(".ms-shortcuts").close();
  tool("undo").click();
  expect(studio.dirty).toBe(false);
  const last = arrival();
  studio.close();
  last.x.value = "23";
  last.form.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(studio.dirty).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { start: 46, top: 58, bottom: 96, expected: 38 },
  { start: 46, top: 127, bottom: 165, expected: 53 },
  { start: 46, top: 79, bottom: 117, expected: 46 },
])("only adjusts the inner pane to fit an outline at $top", ({ start, top, bottom, expected }) => {
  const { x, form } = arrival();
  x.value = "23";
  x.focus();
  const pane = find("#ms-panel");
  Object.defineProperties(pane, {
    clientTop: { value: 2 }, clientHeight: { value: 100 }, scrollHeight: { value: 360 },
  });
  pane.scrollTop = start;
  vi.spyOn(pane, "getBoundingClientRect").mockReturnValue({ top: 60 } as DOMRect);
  vi.spyOn(PlanSurface.prototype, "reveal").mockImplementationOnce(() => {
    const next = positionForm().x;
    next.style.outlineWidth = "2px";
    next.style.outlineOffset = "2px";
    vi.spyOn(next, "getBoundingClientRect").mockReturnValue({ top, bottom } as DOMRect);
  });
  form.requestSubmit();
  expect(document.activeElement).toBe(positionForm().x);
  expect(pane.scrollTop).toBe(expected);
  expect(find("aside").scrollTop).toBe(0);
  expect(find(".ms-shell").scrollTop).toBe(0);
});

it("does not use a previous floor's form to move a newly selected arrival point", () => {
  const previous = arrival();
  previous.x.value = "23";
  const floor = part<HTMLSelectElement>("floor");
  floor.value = "floor-2";
  floor.dispatchEvent(new Event("change"));
  const inventory = part<HTMLSelectElement>("items");
  inventory.selectedIndex = Array.from(inventory.options).findIndex(o => o.text.startsWith("Arrival point"));
  inventory.dispatchEvent(new Event("change"));
  const current = positionForm();
  current.y.focus();
  previous.form.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(document.activeElement).toBe(current.y);
  expect(find("#ms-hint").classList.contains("ms-alert")).toBe(false);
  expect(studio.dirty).toBe(false);
});

it("recovers only the current inspector sample when the floor bitmap returns", () => {
  const contexts = vi.mocked(HTMLCanvasElement.prototype.getContext);
  const base = contexts.mock.contexts[0] as HTMLCanvasElement;
  const drawImage = vi.fn();
  contexts.mockReturnValue({ drawImage, fillRect: vi.fn() } as unknown as CanvasRenderingContext2D);
  texture.mockReturnValue(document.createElement("canvas"));
  const floor = part<HTMLSelectElement>("floor");
  floor.value = "floor-2";
  floor.dispatchEvent(new Event("change"));
  const items = part<HTMLSelectElement>("items");
  const pick = (name: string) => {
    items.selectedIndex = Array.from(items.options).findIndex(o => o.text.startsWith(name));
    items.dispatchEvent(new Event("change"));
    return find<HTMLCanvasElement>(".ms-selection canvas");
  };
  base.dispatchEvent(new Event("contextlost"));
  const replaced = pick("Engineering desk");
  const current = pick("Design desk");
  expect(current.hidden).toBe(true);
  base.dispatchEvent(new Event("contextrestored"));
  expect(current.hidden).toBe(false);
  expect(replaced.hidden).toBe(true);
  expect(contexts.mock.contexts.filter(c => c === current)).toHaveLength(1);
  expect(drawImage.mock.calls.filter(([source]) => source === base)).toHaveLength(1);

  base.dispatchEvent(new Event("contextlost"));
  floor.value = "floor-1";
  floor.dispatchEvent(new Event("change"));
  contexts.mockClear();
  base.dispatchEvent(new Event("contextrestored"));
  expect(contexts.mock.contexts).not.toContain(current);
  expect(document.querySelector(".ms-selection canvas")).toBeNull();
  expect(studio.dirty).toBe(false);
});

it("keeps the current Add target with its placement preview until the user cancels", () => {
  const redraw = vi.spyOn(PlanSurface.prototype, "refresh");
  const canvas = find<HTMLCanvasElement>(".ms-stage canvas");
  tool("add").click();
  const desks = Array.from(document.querySelectorAll<HTMLButtonElement>(".ms-add-menu button"))
    .find(button => button.querySelector("strong")?.textContent === "Desks");
  desks!.click();
  // JSDOM has no layout. The form accepts submission only while visible.
  const form = find<HTMLFormElement>(".ms-placement form");
  vi.spyOn(form, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  form.requestSubmit();
  expect(document.activeElement).toBe(canvas);
  const current = () => redraw.mock.calls.at(-1)?.[0];
  const start = current()?.cursor;
  expect(start).toBeDefined();
  expect(current()?.placement?.boxes).toHaveLength(2);
  canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  const target = { x: start!.x + 1, y: start!.y };
  expect(current()?.cursor).toEqual(target);
  expect(current()?.placement?.boxes[0]).toMatchObject(target);
  expect(studio.dirty).toBe(false);
  escape(canvas);
  expect(current()?.placement).toBeUndefined();
  expect(document.activeElement).toBe(canvas);
  expect(studio.dirty).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

async function layoutWarning(compact: boolean, missingEntry = false) {
  const size = { width: 32, height: 24 };
  const base = blankOffice("office", "Office", { ...size, name: "Ground" });
  const imported = missingEntry ? { ...base, entryFloorId: "absent" } :
    addFloor(base, "annex", { ...size, name: "Annex" });
  const file = part<HTMLInputElement>("file");
  const text = JSON.stringify(imported);
  Object.defineProperty(file, "files", { value: [{ size: text.length, text: async () => text }] });
  file.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(part("state").textContent).toBe("Imported copy"));

  const drawer = part("drawer"), row = part("problems").querySelector("button")!;
  const canvas = find<HTMLCanvasElement>(".ms-stage canvas");
  const visible = [new DOMRect(0, 0, 150, 60)] as unknown as DOMRectList;
  // Model the one CSS distinction that matters. Native viewport tests exercise the breakpoints.
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(visible[0]);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => canvas });
  vi.spyOn(row, "getClientRects").mockImplementation(() =>
    compact && drawer.getAttribute("aria-expanded") !== "true" ? [] as unknown as DOMRectList : visible);
  part("checks").click();
  expect(document.activeElement).toBe(row);
  return { drawer, row, canvas, floor: part<HTMLSelectElement>("floor") };
}

it("hands a hidden focused check to the plan, ignores the held Enter and accepts immediate navigation", async () => {
  const { row, canvas, floor, drawer } = await layoutWarning(true);
  const focus = vi.spyOn(canvas, "focus");
  const reveal = vi.spyOn(PlanSurface.prototype, "reveal");
  const key = (key: string, repeat = false) => document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true }));
  key("Enter");
  row.click();
  expect(floor.value).toBe("annex");
  expect(find("#ms-hint").textContent).toBe("No route from the entrance floor");
  expect(drawer.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(canvas);
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(key("Enter", true)).toBe(false);
  expect(part("position").textContent).toBe("");
  expect(reveal).not.toHaveBeenCalled();
  canvas.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
  expect(key("ArrowRight")).toBe(false);
  expect(part("position").textContent).toMatch(/X 17\s+Y 12/);
  expect(reveal).toHaveBeenCalledOnce();
  expect(key("Enter")).toBe(false);
  expect(studio.dirty).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it("uses the visible checks control when the plan is scrolled out and does not reopen on Enter repeat", async () => {
  const { row, floor, drawer } = await layoutWarning(true);
  const checks = part("checks");
  vi.spyOn(document, "elementFromPoint").mockReturnValue(checks);
  const press = (repeat: boolean) => document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true }));
  press(false);
  row.click();
  expect(floor.value).toBe("annex");
  expect(document.activeElement).toBe(checks);
  expect(press(true)).toBe(false);
  expect(drawer.getAttribute("aria-expanded")).toBe("false");
  expect(press(false)).toBe(true);
  checks.click();
  expect(document.activeElement).toBe(row);
});

it("keeps the original warning focused if it is still visible, including on a repeat visit", async () => {
  const { row, floor } = await layoutWarning(false);
  row.click();
  expect(floor.value).toBe("annex");
  expect(document.activeElement).toBe(row);
  row.click();
  expect(document.activeElement).toBe(row);
});

it("preserves focus for a check without a destination and leaves the list available", async () => {
  const { row, floor, drawer } = await layoutWarning(true, true);
  row.click();
  expect(floor.value).toBe("ground");
  expect(drawer.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(row);
  expect(find("#ms-hint").textContent).toBe("Choose an existing entrance floor");
});

it("does not take focus for an unfocused click or if a different control gains it during collapse", async () => {
  const { row, canvas, drawer } = await layoutWarning(true);
  const focus = vi.spyOn(canvas, "focus");
  row.blur();
  row.click();
  expect(focus).not.toHaveBeenCalled();
  part("checks").click();
  const set = drawer.setAttribute.bind(drawer);
  vi.spyOn(drawer, "setAttribute").mockImplementation((name, value) => {
    set(name, value);
    if (value === "false") tool("select").focus();
  });
  row.click();
  expect(document.activeElement).toBe(tool("select"));
  expect(focus).not.toHaveBeenCalled();
});

it("keeps deliberate focus changes during navigation and blocks covered checks", async () => {
  const { row, floor, canvas } = await layoutWarning(true);
  const focus = vi.spyOn(canvas, "focus");
  part("shortcuts").click();
  row.click();
  expect(floor.value).toBe("ground");
  find<HTMLDialogElement>(".ms-shortcuts").close();
  row.focus();
  const original = PlanSurface.prototype.setFloor;
  vi.spyOn(PlanSurface.prototype, "setFloor").mockImplementationOnce(function (this: PlanSurface, next, force) {
    original.call(this, next, force);
    tool("select").focus();
  });
  row.click();
  expect(floor.value).toBe("annex");
  expect(document.activeElement).toBe(tool("select"));
  expect(focus).not.toHaveBeenCalled();
});

it("recovers browser focus loss on collapse and ignores an old check in a closed workspace", async () => {
  const { row, canvas, drawer, floor } = await layoutWarning(true);
  const set = drawer.setAttribute.bind(drawer);
  vi.spyOn(drawer, "setAttribute").mockImplementation((name, value) => {
    set(name, value);
    if (value === "false") row.blur();
  });
  row.click();
  expect(document.activeElement).toBe(canvas);
  floor.value = "ground";
  floor.dispatchEvent(new Event("change"));
  studio.close();
  row.click();
  expect(floor.value).toBe("ground");
});

it("keeps the plan focused through an inspected desk move and retains the save state after changing tools", () => {
  const floor = part<HTMLSelectElement>("floor");
  floor.value = "floor-2";
  floor.dispatchEvent(new Event("change"));
  const inventory = part<HTMLSelectElement>("items");
  inventory.selectedIndex = Array.from(inventory.options).findIndex(o => o.text.startsWith("Engineering desk"));
  inventory.dispatchEvent(new Event("change"));
  const coordinates = () => Array.from(part("inspector").querySelectorAll("input"), field => field.valueAsNumber);
  const canvas = find<HTMLCanvasElement>(".ms-stage canvas");
  const drawer = part("drawer");
  drawer.click();
  expect(drawer.getAttribute("aria-expanded")).toBe("true");
  // JSDOM has no native Tab traversal. Focus the plan immediately before the drawer.
  canvas.focus();
  const press = (key: string) => document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
  );
  press("m");
  press("ArrowLeft");
  expect(canvas.dataset.mode).toBe("place");
  expect(coordinates()).toEqual([2, 12]);
  expect(studio.dirty).toBe(false);
  expect(part("state").textContent).toBe("Live v1");
  press("Enter");
  expect(document.activeElement).toBe(canvas);
  expect(coordinates()).toEqual([1, 12]);
  expect(drawer.getAttribute("aria-expanded")).toBe("true");
  tool("select").click();
  expect(find("#ms-hint").textContent).not.toContain("Moved");
  expect(part("name").textContent).toBe(plan.name);
  expect(part("state").textContent).toBe("Unsaved edits");
  tool("undo").click();
  expect(part("state").textContent).toBe("Live v1");
  expect(fetch).not.toHaveBeenCalled();
});

it("closes a guide first during preview and compares without opening a write path", async () => {
  tool("preview").click();
  expect(tool("preview").getAttribute("aria-pressed")).toBe("true");
  const guides = part<HTMLDetailsElement>("guides");
  guides.open = true;
  escape(guides);
  expect(tool("preview").getAttribute("aria-pressed")).toBe("true");
  expect(part<HTMLButtonElement>("compare").disabled).toBe(true);
  escape(guides);
  expect(tool("preview").getAttribute("aria-pressed")).toBe("false");
  part("compare").click();
  await vi.waitFor(() => expect(find(".ms-review-status").textContent).toContain("Live revision 1"));
  expect(HttpDraftStore.prototype.active).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
  expect(studio.dirty).toBe(false);
});

it("keeps publication gated and requires a separate decision after a stored draft is opened", async () => {
  const local = { ...plan, id: "courtyard", name: "Courtyard" };
  const draft = { building: local, storeId: active.storeId, draftRevision: 2 };
  const overview = {
    activeId: active.id, activeRevision: 1, activeDraftRevision: 1,
    storageMode: active.storageMode, storeId: active.storeId, publicationEnabled: false,
    maps: [
      { id: plan.id, name: plan.name, draftRevision: 1, active: true, publishedRevision: 1 },
      { id: local.id, name: local.name, draftRevision: 2, active: false, publishedRevision: null },
    ],
  };
  const store = HttpDraftStore.prototype;
  vi.spyOn(store, "overview").mockResolvedValue(overview);
  vi.spyOn(store, "draft").mockResolvedValue(draft);
  vi.spyOn(store, "history").mockResolvedValue([]);
  const button = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(".ms-drafts button"))
    .find(node => node.textContent === text);
  tool("drafts").click();
  await vi.waitFor(() => expect(button("Open draft")).toBeDefined());
  expect(document.querySelector(".ms-publish")).toBeNull();
  find<HTMLSelectElement>(".ms-drafts select").value = local.id;
  button("Open draft")!.click();
  await vi.waitFor(() => expect(part("state").textContent).toBe("Draft 2"));
  overview.publicationEnabled = true;
  tool("drafts").click();
  await vi.waitFor(() => expect(button("Review publication")).toBeDefined());
  expect(button("Save draft")?.disabled).toBe(true);
  expect(button("Publish draft 2")).toBeUndefined();
  button("Review publication")!.click();
  await vi.waitFor(() => expect(button("Publish draft 2")).toBeDefined());
  expect(document.activeElement).toBe(find("#ms-draft-title"));
  expect(button("Publish draft 2")?.type).toBe("button");
  expect(find(".ms-figures").textContent).toContain("Courtyard");
  button("Back to drafts")!.click();
  expect(button("Publish draft 2")).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  expect(studio.dirty).toBe(false);
});

it.each(["workspace", "surface", "modal", "lock"])("retires the real launcher and editor after a local %s failure", async where => {
  studio.destroy(); // Replace the shared editor fixture with an actual lazy launcher.
  const session = new StudioSession();
  const onOpenChange = vi.fn((open: boolean) => {
    if (!open && where === "lock") throw new Error("release");
  });
  const mount = () => createMapStudio(document.body, {
    storage: { base: "", token: null }, texture, onOpenChange,
  });
  const replace = () => session.welcome({}, "next", true)(mount);
  const real = workspace.mountWorkspace;
  vi.spyOn(workspace, "mountWorkspace").mockImplementationOnce((parent, options) => {
    const instance = real(parent, options);
    if (where === "workspace") {
      const destroy = instance.destroy;
      instance.destroy = () => { destroy(); throw new Error("teardown"); };
    }
    return instance;
  });
  session.welcome({}, "first", true)(mount);
  const first = session.current!;
  const trigger = find<HTMLButtonElement>(".ms-trigger");
  const unbind = vi.spyOn(trigger, "removeEventListener");
  trigger.click();
  await vi.waitFor(() => expect(part("state").textContent).toBe("Live v1"));
  const dialog = find<HTMLDialogElement>(".ms-shell");
  if (where === "modal") Object.defineProperty(dialog, "close", { value() { throw new Error("close"); } });
  const release = PlanSurface.prototype.destroy;
  const surface = vi.spyOn(PlanSurface.prototype, "destroy").mockImplementationOnce(function (this: PlanSurface) {
    release.call(this);
    replace();
    if (where === "surface") throw new Error("surface");
  });
  const recovery = document.createElement("button");
  document.body.append(recovery);
  session.disconnect(() => false, vi.fn());
  recovery.focus();
  expect(surface).toHaveBeenCalledOnce();
  expect(onOpenChange.mock.calls).toEqual([[true], [false]]);
  expect(trigger.isConnected).toBe(false);
  expect(unbind).toHaveBeenCalledWith("click", first.open);
  expect(dialog.isConnected).toBe(false);
  expect(document.querySelectorAll(".ms-trigger")).toHaveLength(1);
  expect(document.querySelector(".ms-shell")).toBeNull();
  expect(first.isOpen).toBe(false);
  expect(first.exportCopy()).toBe("preparation-failed");
  first.destroy();
  trigger.click();
  await vi.dynamicImportSettled();
  expect(document.activeElement).toBe(recovery);
  expect(session.current).not.toBe(first);
  session.current!.open();
  await vi.waitFor(() => expect(session.current?.isOpen).toBe(true));
  expect(document.querySelectorAll(".ms-shell")).toHaveLength(1);
  session.clear();
});

it("drops a pending lazy open without stealing recovery focus from its replacement", async () => {
  studio.destroy();
  const options = { storage: { base: "", token: null }, texture, onOpenChange: vi.fn() };
  const first = createMapStudio(document.body, options);
  const old = find<HTMLButtonElement>(".ms-trigger");
  old.click();
  expect(old.getAttribute("aria-busy")).toBe("true");
  first.destroy();
  const second = createMapStudio(document.body, options);
  const next = find<HTMLButtonElement>(".ms-trigger");
  next.focus();
  await vi.dynamicImportSettled();
  expect(document.activeElement).toBe(next);
  expect(old.isConnected).toBe(false);
  expect(document.querySelectorAll(".ms-trigger")).toHaveLength(1);
  expect(document.querySelector(".ms-shell")).toBeNull();
  expect(options.onOpenChange).not.toHaveBeenCalled();
  second.destroy();
});

it("retires the selected draft read when the room suspends the editor", async () => {
  studio.destroy();
  const owner = {}, session = new StudioSession();
  const mount = (room: Readonly<StudioRoom>) => createMapStudio(document.body, {
    storage: { base: "", token: null, room }, texture, onOpenChange: vi.fn(),
  });
  const welcome = () => session.welcome(owner, "one", true, undefined, active.storeId)(mount);
  vi.spyOn(HttpDraftStore.prototype, "overview").mockResolvedValue({
    activeId: active.id, activeRevision: 1, activeDraftRevision: 1,
    storageMode: "memory", storeId: active.storeId, publicationEnabled: false,
    maps: [{ id: plan.id, name: plan.name, draftRevision: 1, active: true, publishedRevision: null }],
  });
  let release!: (draft: typeof active) => void;
  const response = new Promise<typeof active>(resolve => { release = resolve; });
  const read = vi.spyOn(HttpDraftStore.prototype, "draft").mockReturnValueOnce(response);
  welcome();
  const launcher = session.current!;
  launcher.open();
  await vi.waitFor(() => expect(part("state").textContent).toBe("Live v1"));
  tool("drafts").click();
  await vi.waitFor(() => expect(find(".ms-saved-plans")).toBeTruthy());
  find<HTMLButtonElement>(".ms-saved-plans button").click();
  expect(read).toHaveBeenCalledOnce();
  session.suspend();
  expect(read.mock.calls[0][2].aborted).toBe(true);
  expect(document.querySelector(".ms-drafts")).toBeNull();
  welcome();
  launcher.open();
  release(active);
  await response;
  expect(document.querySelector(".ms-draft-picture")).toBeNull();
  expect(part("name").textContent).toBe(plan.name);
  expect(part("state").textContent).toBe("Live v1");
  expect(launcher.dirty).toBe(false);
  session.clear();
});

it("detaches a broken modal during suspension and reopens only on request", async () => {
  studio.destroy();
  const session = new StudioSession(), owner = {}, onOpenChange = vi.fn();
  const mount = () => createMapStudio(document.body, {
    storage: { base: "", token: null }, texture, onOpenChange,
  });
  session.welcome(owner, "one", true)(mount);
  const launcher = session.current!;
  launcher.open();
  await vi.waitFor(() => expect(part("state").textContent).toBe("Live v1"));
  const modal = find<HTMLDialogElement>(".ms-shell");
  Object.defineProperty(modal, "close", { configurable: true, value() { throw new Error("close"); } });
  expect(() => session.suspend()).not.toThrow();
  expect(modal.isConnected).toBe(false);
  expect(launcher.isOpen).toBe(false);
  expect(onOpenChange.mock.calls).toEqual([[true], [false]]);
  launcher.open();
  expect(modal.isConnected).toBe(false);
  session.welcome(owner, "one", true)(mount);
  expect(modal.isConnected).toBe(false);
  Reflect.deleteProperty(modal, "close");
  launcher.open();
  expect(find(".ms-shell")).toBe(modal);
  expect(launcher.isOpen).toBe(true);
  expect(session.current).toBe(launcher);
  session.clear();
  expect(modal.isConnected).toBe(false);
});
