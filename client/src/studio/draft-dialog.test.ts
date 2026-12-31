// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDefaultBuilding, type LayoutPublication, type StudioDraft } from "@pixeloffice/shared";
import * as raster from "./floor-raster";
import { openDrafts } from "./draft-dialog";
import { DraftRequestError } from "./draft-http";
import { DraftSession, type DraftStore, type StudioOverview } from "./drafts";
import { blankOffice } from "./floor-edits";
import { StudioPublisher, type PublicationStore } from "./publication";

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true, value() { this.setAttribute("open", ""); },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true, value() { this.removeAttribute("open"); },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  document.body.replaceChildren();
});

const building = blankOffice("west", "West", { name: "Studio", width: 8, height: 8 });
const storeId = "482df86e-b246-40ab-a7cf-b44598b8f6e6";
const version = { id: building.id, name: building.name, revision: 1, draftRevision: 1 };
const overview: StudioOverview = {
  storeId, maps: [{ ...version, active: true, publishedRevision: 1 }],
  storageMode: "memory", publicationEnabled: true, activeId: version.id, activeRevision: 1, activeDraftRevision: 1,
};
const button = (name: string) => Array.from(document.querySelectorAll("button")).find(b => b.textContent === name)!;
const status = () => document.querySelector('[role="status"]')!.textContent;
const idle = () => vi.waitFor(() => expect(status()).toBe(""));
function deferred<T>() {
  let release!: (data: T) => void;
  const promise = new Promise<T>(resolve => { release = resolve; });
  return { promise, release };
}

function setup() {
  const active = { ...version, building, storeId, storageMode: "memory" as const };
  const store = {
    owns: vi.fn().mockReturnValue(true),
    active: vi.fn<DraftStore["active"]>().mockResolvedValue(active),
    draft: vi.fn<DraftStore["draft"]>().mockResolvedValue(active),
    overview: vi.fn<DraftStore["overview"]>().mockResolvedValue(overview),
    history: vi.fn<DraftStore["history"]>().mockResolvedValue([version]),
    save: vi.fn<DraftStore["save"]>(), restore: vi.fn<DraftStore["restore"]>(),
    publish: vi.fn<PublicationStore["publish"]>(),
  };
  const session = new DraftSession(store);
  session.live(active);
  const publisher = new StudioPublisher(store, session);
  const actions = {
    texture: vi.fn(), exportCopy: vi.fn().mockReturnValue("requested"),
    published: vi.fn(), accept: vi.fn(), closed: vi.fn(),
  };
  const open = () => openDrafts(document.body, store, session, publisher, actions);
  return { store, session, actions, open };
}

it("retires the exact pending list and owner even when close and a cleanup step throw", async () => {
  const { open, store, actions, session } = setup();
  const first = deferred<StudioOverview>(), second = deferred<StudioOverview>();
  store.overview.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const panel = open();
  const dialog = document.querySelector("dialog")!;
  const cancel = vi.spyOn(session, "cancel").mockImplementationOnce(() => { throw Error("cancel"); });
  vi.spyOn(dialog, "close").mockImplementation(() => { throw Error("close"); });
  panel.close();
  expect(dialog.isConnected || dialog.open).toBe(false);
  expect(store.overview.mock.calls[0][0].aborted).toBe(true);
  expect(actions.closed).toHaveBeenCalledWith(false);
  const next = open();
  first.release(overview);
  await Promise.resolve();
  dialog.dispatchEvent(new Event("close"));
  panel.close();
  expect(store.history).not.toHaveBeenCalled();
  expect(store.overview.mock.calls[1][0].aborted).toBe(false);
  expect(actions.closed).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
  second.release(overview);
  await idle();
  expect(store.history).toHaveBeenCalledOnce();
  next.close();
  expect(actions.closed).toHaveBeenCalledTimes(2);
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(actions.accept).not.toHaveBeenCalled();
});

it("keeps native values and exposes the distinguishing end of long names in both pickers", async () => {
  const { open, store } = setup();
  const prefix = "W".repeat(119);
  const first = { id: "north", name: prefix + "A", draftRevision: 3, publishedRevision: null, active: false };
  const second = { ...first, id: "south", name: prefix + "B" };
  store.overview.mockResolvedValue({ ...overview, maps: [...overview.maps, first, second] });
  store.history.mockResolvedValue([version, { ...version, name: first.name, revision: 2 },
    { ...version, name: second.name, revision: 3 }]);
  open();
  await idle();

  const [history, plans] = Array.from(document.querySelectorAll("select"));
  const details = document.querySelectorAll(".ms-choice");
  expect(details[0].textContent).toBe("");
  expect(details[1].textContent).toBe("Draft 1 · Live · ID west");
  const choose = (picker: HTMLSelectElement, index: number) => {
    picker.focus();
    picker.selectedIndex = index;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    expect(document.activeElement).toBe(picker);
  };
  for (const [i, plan] of [first, second].entries()) {
    choose(plans, i + 1);
    const draft = plan.name + " · Draft 3";
    expect(plans.value).toBe(plan.id);
    expect(plans.options[plans.selectedIndex].textContent).toBe(draft);
    expect(details[1].textContent).toBe(draft + " · ID " + plan.id);
    expect(details[1].firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector(".ms-plan-id")?.hasAttribute("aria-hidden")).toBe(false);

    choose(history, i + 1);
    const publication = "Version " + (i + 2) + " · " + plan.name;
    expect(history.value).toBe(String(i + 1));
    expect(history.options[history.selectedIndex].textContent).toBe(publication);
    expect(details[0].textContent).toBe(publication);
    expect(details[1].textContent).toBe(draft + " · ID " + plan.id);
  }
  expect(store.overview).toHaveBeenCalledTimes(1);
  expect(store.history).toHaveBeenCalledTimes(1);
  for (const action of [store.draft, store.save, store.restore, store.publish]) expect(action).not.toHaveBeenCalled();
});

it("clears the prior caption and ID when a refreshed catalogue is empty", async () => {
  const { open, store } = setup();
  open();
  await idle();
  expect(document.querySelector(".ms-plan-id")?.textContent).toBe("ID west");
  store.overview.mockResolvedValue({ ...overview, maps: [] });
  button("Refresh list").click();
  await idle();
  expect(button("Open draft").disabled).toBe(true);
  expect(document.querySelector(".ms-plan-id")).toBeNull();
  expect(document.querySelector(".ms-choice")?.textContent).toBe("");
});

it("keeps a single focusable refresh through both catalogue reads and admits a new click after settlement", async () => {
  const { open, store } = setup();
  open();
  const refresh = button("Refresh list");
  refresh.focus();
  const busy = () => {
    expect(button("Refresh list")).toBe(refresh);
    expect(refresh.disabled).toBe(false);
    expect(refresh.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(refresh);
    refresh.click();
  };
  busy();
  await idle();
  expect(store.overview).toHaveBeenCalledTimes(1);
  const list = deferred<StudioOverview>();
  const versions = deferred<LayoutPublication[]>();
  store.overview.mockReturnValueOnce(list.promise);
  store.history.mockReturnValueOnce(versions.promise);
  refresh.click();
  expect(status()).toBe("Checking storage…");
  busy();
  list.release(overview);
  await vi.waitFor(() => expect(status()).toBe("Loading published versions…"));
  busy();
  expect(store.overview).toHaveBeenCalledTimes(2);
  const signal = store.overview.mock.calls[1][0];
  expect(store.history.mock.calls[1][2]).toBe(signal);
  expect(signal.aborted).toBe(false);
  versions.release([version]);
  await idle();
  expect(refresh.hasAttribute("aria-disabled")).toBe(false);
  expect(document.activeElement).toBe(refresh);
  refresh.click();
  await idle();
  expect(store.overview).toHaveBeenCalledTimes(3);
  expect(store.history).toHaveBeenCalledTimes(3);
  expect(store.save).not.toHaveBeenCalled();
  expect(store.publish).not.toHaveBeenCalled();
});

it.each(["Enter", " "])("ignores held %j across a fast response without suppressing a fresh key press", async key => {
  const { open, store } = setup();
  open();
  await idle();
  const refresh = button("Refresh list");
  refresh.focus();
  for (const repeat of [false, true, true, false]) {
    const keydown = new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true });
    // JSDOM doesn't synthesize a native button click from a keyboard event.
    if (refresh.dispatchEvent(keydown)) refresh.click();
    await idle();
  }
  expect(store.overview).toHaveBeenCalledTimes(3);
});

it.each(["Space", "pointer"])("ignores a %s press begun while busy even if it ends after settlement", async kind => {
  const { open, store } = setup();
  const versions = deferred<LayoutPublication[]>();
  store.history.mockReturnValueOnce(versions.promise);
  open();
  await vi.waitFor(() => expect(store.history).toHaveBeenCalledOnce());
  const refresh = button("Refresh list");
  refresh.focus();
  const down = () => refresh.dispatchEvent(kind === "Space"
    ? new KeyboardEvent("keydown", { key: " ", cancelable: true })
    : new MouseEvent("pointerdown", { button: 0, cancelable: true }));
  const release = () => refresh.dispatchEvent(new MouseEvent("click", { detail: kind === "pointer" ? 1 : 0 }));
  const accepted = down();
  versions.release([version]);
  await idle();
  // A browser may still dispatch click after a cancelled pointerdown.
  expect(accepted).toBe(false);
  if (kind === "pointer" || accepted) release();
  expect(store.overview).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(refresh);
  if (down()) release();
  await idle();
  expect(store.overview).toHaveBeenCalledTimes(2);
});

it.each(["stay", "scroll", "leave"] as const)(
  "respects a non-focusing pointer export during both catalogue reads (%s)", async choice => {
    const { open, store, actions } = setup();
    const list = deferred<StudioOverview>();
    const versions = deferred<LayoutPublication[]>();
    store.overview.mockReturnValueOnce(list.promise);
    store.history.mockReturnValueOnce(versions.promise);
    actions.exportCopy.mockReturnValue("preparation-failed");
    open();
    const dialog = document.querySelector("dialog")!;
    const download = button("Export JSON");
    // A WebKit button press can leave focus on the modal itself.
    dialog.tabIndex = -1;
    dialog.focus();
    Object.defineProperty(download, "scrollIntoView", { value: vi.fn() });
    download.click();
    expect(document.activeElement).toBe(dialog);
    expect(download.scrollIntoView).toHaveBeenCalledOnce();
    list.release(overview);
    await vi.waitFor(() => expect(store.history).toHaveBeenCalledOnce());
    expect(download.scrollIntoView).toHaveBeenCalledTimes(2);
    if (choice === "scroll") dialog.scrollTop = 41;
    if (choice === "leave") button("Close").focus();
    versions.release([version]);
    await idle();
    expect(download.scrollIntoView).toHaveBeenCalledTimes(choice === "stay" ? 3 : 2);
    expect(document.activeElement).toBe(choice === "leave" ? button("Close") : dialog);
    expect(document.querySelector(".ms-export-result")!.textContent).toContain("Couldn’t prepare");
    expect(actions.exportCopy).toHaveBeenCalledOnce();
    expect(store.save).not.toHaveBeenCalled();
  },
);

it("keeps local export feedback distinct from an active catalogue read and its unrelated notice", async () => {
  const { actions, store, open } = setup();
  const list = deferred<StudioOverview>();
  store.overview.mockReturnValueOnce(list.promise);
  actions.exportCopy.mockReturnValueOnce("preparation-failed")
    .mockReturnValueOnce("activation-uncertain").mockReturnValueOnce("requested");
  const panel = open();
  const download = button("Export JSON");
  download.focus();
  const pending = status();
  expect(pending).toBeTruthy();
  download.click();
  const feedback = document.querySelector(".ms-export-result")!;
  expect(feedback?.textContent).toContain("Couldn’t prepare");
  expect(feedback.getAttribute("role")).toBe("status");
  expect(status()).toBe(pending);
  list.release(overview);
  await idle();
  expect(feedback.textContent).toContain("Couldn’t prepare");
  expect(document.activeElement).toBe(download);
  expect(actions.exportCopy).toHaveBeenCalledOnce();

  store.overview.mockRejectedValueOnce(new Error("Cannot read drafts"));
  button("Refresh list").click();
  await idle();
  const unrelated = document.querySelector('[role="alert"]')!;
  expect(unrelated.textContent).toBe("Cannot read drafts");
  download.click();
  expect(feedback.textContent).toContain("Check your downloads");
  expect(feedback.classList.contains("ms-alert")).toBe(true);
  expect(download.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", repeat: true, cancelable: true, bubbles: true,
  }))).toBe(false);
  expect(actions.exportCopy).toHaveBeenCalledTimes(2);
  download.click();
  expect(feedback.textContent).toBe("JSON download requested.");
  expect(feedback.classList.contains("ms-alert")).toBe(false);
  expect(unrelated.textContent).toBe("Cannot read drafts");
  expect(document.activeElement).toBe(download);
  expect(actions.closed).not.toHaveBeenCalled();
  panel.close();
  download.click();
  expect(actions.exportCopy).toHaveBeenCalledTimes(3);
  expect(store.save).not.toHaveBeenCalled();
  expect(store.publish).not.toHaveBeenCalled();
});

it("keeps retry available after failure or an empty list and respects deliberate departure for Export", async () => {
  const { actions, store, open } = setup();
  open();
  await idle();
  const refresh = button("Refresh list");
  refresh.focus();
  store.overview.mockRejectedValueOnce(new Error("Cannot read drafts"));
  refresh.click();
  await idle();
  expect(document.querySelector('[role="alert"]')!.textContent).toBe("Cannot read drafts");
  expect(refresh.hasAttribute("aria-disabled")).toBe(false);
  expect(document.activeElement).toBe(refresh);
  const list = deferred<StudioOverview>();
  store.overview.mockReturnValueOnce(list.promise);
  refresh.click();
  const download = button("Export JSON");
  download.focus();
  download.click();
  expect(actions.exportCopy).toHaveBeenCalledOnce();
  list.release({ ...overview, maps: [] });
  await idle();
  expect(document.activeElement).toBe(download);
  expect(button("Open draft").disabled).toBe(true);
  expect(store.history).toHaveBeenCalledOnce();
  expect(store.overview).toHaveBeenCalledTimes(3);
});

it("retires pending history on Save a copy without releasing the newer Back request", async () => {
  const { open, store } = setup();
  const versions = deferred<LayoutPublication[]>();
  store.history.mockReturnValueOnce(versions.promise);
  open();
  await vi.waitFor(() => expect(store.history).toHaveBeenCalledOnce());
  button("Save a copy").click();
  expect(store.history.mock.calls[0][2].aborted).toBe(true);
  const refresh = button("Refresh list");
  expect(refresh.hasAttribute("aria-disabled")).toBe(false);
  const list = deferred<StudioOverview>();
  store.overview.mockReturnValueOnce(list.promise);
  button("Back").click();
  refresh.focus();
  versions.release([version]);
  await versions.promise;
  expect(refresh.getAttribute("aria-disabled")).toBe("true");
  expect(status()).toBe("Checking storage…");
  refresh.click();
  expect(store.overview).toHaveBeenCalledTimes(2);
  list.release(overview);
  await idle();
  expect(document.activeElement).toBe(refresh);
});

it("does not enable Refresh during a save or its conflict reload", async () => {
  const { open, store, session } = setup();
  const doc = session.source!.doc;
  doc.apply({ ...doc.plan, name: "Local edits" });
  open();
  await idle();
  const list = deferred<StudioOverview>();
  store.overview.mockReturnValueOnce(list.promise);
  store.save.mockRejectedValueOnce(new DraftRequestError("Newer draft", "conflict"));
  button("Save draft").click();
  const refresh = button("Refresh list");
  expect(refresh.disabled).toBe(true);
  refresh.click();
  await vi.waitFor(() => expect(store.overview).toHaveBeenCalledTimes(2));
  expect(refresh.disabled).toBe(true);
  refresh.click();
  list.release(overview);
  await idle();
  expect(refresh.disabled).toBe(false);
  expect(refresh.hasAttribute("aria-disabled")).toBe(false);
  expect(store.overview).toHaveBeenCalledTimes(2);
  expect(store.save).toHaveBeenCalledOnce();
  expect(doc.plan.name).toBe("Local edits");
  expect(document.querySelector('[role="alert"]')!.textContent).toBe("Newer draft");
});

it("lets opening a plan take ownership from pending history", async () => {
  const { open, store, actions } = setup();
  const versions = deferred<LayoutPublication[]>();
  const draft = deferred<StudioDraft>();
  store.history.mockReturnValueOnce(versions.promise);
  store.draft.mockReturnValueOnce(draft.promise);
  open();
  await vi.waitFor(() => expect(store.history).toHaveBeenCalledOnce());
  const refresh = button("Refresh list");
  button("Open draft").click();
  versions.release([version]);
  await versions.promise;
  expect(refresh.disabled).toBe(true);
  expect(status()).toBe("Opening draft…");
  refresh.click();
  expect(store.overview).toHaveBeenCalledOnce();
  draft.release({ building, storeId, draftRevision: 1 });
  await vi.waitFor(() => expect(actions.accept).toHaveBeenCalledOnce());
  expect(refresh.isConnected).toBe(false);
});

it("keeps a reopened panel independent of a late overview", async () => {
  const { open, store, actions } = setup();
  const old = deferred<StudioOverview>();
  const next = deferred<StudioOverview>();
  store.overview.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  open();
  const retired = button("Refresh list");
  button("Close").click();
  expect(actions.closed).toHaveBeenCalledWith(false);
  open();
  const current = button("Refresh list");
  current.focus();
  old.release(overview);
  await old.promise;
  retired.click();
  current.click();
  expect(store.overview).toHaveBeenCalledTimes(2);
  expect(store.history).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(current);
  expect(current.getAttribute("aria-disabled")).toBe("true");
  next.release(overview);
  await idle();
  expect(store.history).toHaveBeenCalledOnce();
});

async function inspectionSetup() {
  const app = setup();
  const saved = { ...buildDefaultBuilding(), id: "garden", name: building.name };
  const row = {
    id: saved.id, name: saved.name, draftRevision: 7, publishedRevision: null, active: false,
  };
  const list = { ...overview, maps: [...overview.maps, row, { ...row, id: "loft" }] };
  const reply = { building: saved, draftRevision: row.draftRevision, storeId };
  app.store.overview.mockResolvedValue(list);
  app.store.draft.mockResolvedValue(reply);
  const paint = vi.spyOn(raster, "renderFloor").mockImplementation((canvas, floor) => {
    canvas.width = floor.width * 32;
    canvas.height = floor.height * 32;
    return true;
  });
  const panel = app.open();
  await idle();
  const picker = document.querySelector<HTMLSelectElement>(".ms-saved-plans select")!;
  picker.value = row.id;
  picker.dispatchEvent(new Event("change"));
  const inspect = button("Inspect draft");
  const picture = () => document.querySelector<HTMLCanvasElement>(".ms-draft-picture");
  const error = () => document.querySelector('[role="alert"]:not(:empty)')?.textContent;
  return { ...app, panel, picker, inspect, paint, reply, list, picture, error };
}

it("reads the chosen revision once and keeps the original dirty plan, undo and redo", async () => {
  const { session, actions, store, picker, inspect, paint, picture, reply } = await inspectionSetup();
  const source = session.source!;
  const doc = source.doc;
  doc.apply({ ...doc.plan, name: "Local edits" });
  doc.apply({ ...doc.plan, name: "Another change" });
  doc.undo();
  const bytes = doc.export(), cost = doc.historyCost;
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  inspect.focus();
  inspect.click();
  inspect.click();
  await vi.waitFor(() => expect(picture()).not.toBeNull());
  expect(document.querySelector("#ms-draft-title")?.textContent).toBe("Inspect draft");
  expect(document.querySelector(".ms-draft-inspection")?.textContent).toContain("Draft 7 · ID garden");
  expect(store.draft).toHaveBeenCalledOnce();
  expect(store.draft).toHaveBeenCalledWith("garden", storeId, expect.any(AbortSignal));
  expect(confirm).not.toHaveBeenCalled();
  expect(button("Open draft").closest("[hidden]")).not.toBeNull();
  const canvas = picture()!;
  const floorPicker = document.querySelector<HTMLSelectElement>(".ms-draft-inspection select")!;
  expect(floorPicker.options).toHaveLength(reply.building.floors.length);
  for (const floor of reply.building.floors) {
    floorPicker.value = floor.id;
    floorPicker.dispatchEvent(new Event("change"));
    expect(picture()).toBe(canvas);
    expect(paint).toHaveBeenLastCalledWith(canvas, expect.objectContaining({ id: floor.id }), actions.texture);
    expect(canvas.getAttribute("aria-label")).toContain(floor.name);
  }
  expect(store.draft).toHaveBeenCalledOnce();
  button("Back to drafts").click();
  expect(document.activeElement).toBe(inspect);
  expect(picker.value).toBe("garden");
  expect(picture()).toBeNull();
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
  expect(session.source).toBe(source);
  expect(doc.export()).toBe(bytes);
  expect(doc.historyCost).toBe(cost);
  expect(doc.dirty && doc.canUndo && doc.canRedo).toBe(true);
  for (const action of [store.save, store.restore, store.publish, actions.accept, actions.exportCopy]) {
    expect(action).not.toHaveBeenCalled();
  }
  button("Open draft").click();
  expect(confirm).toHaveBeenCalledOnce();
  expect(store.draft).toHaveBeenCalledOnce();
  expect(doc.export()).toBe(bytes);
  confirm.mockReturnValue(true);
  button("Open draft").click();
  await vi.waitFor(() => expect(actions.accept).toHaveBeenCalledOnce());
  expect(store.draft).toHaveBeenCalledTimes(2);
  expect(session.source!.doc.plan.id).toBe("garden");
});

it.each(["revision", "store", "id", "name", "invalid geometry", "unavailable"])(
  "does not present an unverified picture for %s", async reason => {
    const { store, inspect, error, picture, paint, reply, actions } = await inspectionSetup();
    if (reason === "unavailable") store.draft.mockRejectedValueOnce(new Error("Draft unavailable"));
    if (reason === "revision") reply.draftRevision++;
    if (reason === "store") reply.storeId = "other";
    if (reason === "id") reply.building.id = "loft";
    if (reason === "name") reply.building.name = "Renamed";
    if (reason === "invalid geometry") reply.building.floors = [];
    inspect.click();
    await vi.waitFor(() => expect(error()).toBeTruthy());
    if (reason === "revision" || reason === "name") expect(error()).toContain("Refresh the list");
    expect(paint).not.toHaveBeenCalled();
    expect(picture()).toBeNull();
    expect(actions.accept).not.toHaveBeenCalled();
    button("Back to drafts").click();
    expect(document.activeElement).toBe(inspect);
  },
);

it("retires the exact preview on Back, refresh and close even when the reader ignores abort", async () => {
  const { store, inspect, picker, paint, reply, list, picture, panel } = await inspectionSetup();
  const first = deferred<StudioDraft>();
  store.draft.mockReturnValueOnce(first.promise);
  inspect.click();
  const signal = store.draft.mock.calls[0][2];
  button("Back to drafts").click();
  expect(signal.aborted).toBe(true);
  picker.value = "loft";
  const second = { ...reply, building: { ...reply.building, id: "loft" } };
  store.draft.mockResolvedValueOnce(second);
  inspect.click();
  await vi.waitFor(() => expect(picture()).not.toBeNull());
  const prior = picture()!;
  first.release(reply);
  await first.promise;
  expect(paint).toHaveBeenCalledOnce();
  expect(picture()).toBe(prior);
  expect(store.draft.mock.calls[1][0]).toBe("loft");
  store.overview.mockResolvedValueOnce({ ...list, maps: [] });
  const refresh = button("Refresh list");
  refresh.focus();
  refresh.click();
  await idle();
  expect(store.draft.mock.calls[1][2].aborted).toBe(true);
  expect(prior.width).toBe(0);
  expect(document.activeElement).toBe(refresh);
  expect(button("Inspect draft").disabled).toBe(true);
  inspect.click();
  expect(store.draft).toHaveBeenCalledTimes(2);
  refresh.click();
  await idle();
  const last = deferred<StudioDraft>();
  store.draft.mockReturnValueOnce(last.promise);
  button("Inspect draft").click();
  panel.close();
  expect(store.draft.mock.calls[2][2].aborted).toBe(true);
  last.release(reply);
  await last.promise;
  expect(paint).toHaveBeenCalledOnce();
  expect(picture()).toBeNull();
});

it("removes a partial or lost picture and never redraws after the office changes", async () => {
  const { store, inspect, picture, paint, error } = await inspectionSetup();
  paint.mockReturnValueOnce(false);
  inspect.click();
  await vi.waitFor(() => expect(error()).toContain("Floor picture unavailable"));
  expect(picture()).toBeNull();
  const picker = document.querySelector<HTMLSelectElement>(".ms-draft-inspection select")!;
  const change = () => picker.dispatchEvent(new Event("change"));
  picker.selectedIndex = 1;
  change();
  const canvas = picture()!;
  expect(canvas.width).toBeGreaterThan(0);
  expect(error()).toBeUndefined();
  canvas.dispatchEvent(new Event("contextlost"));
  expect(picture()).toBeNull();
  expect(canvas.width).toBe(0);
  picker.selectedIndex = 0;
  change();
  expect(picture()).toBe(canvas);
  store.owns.mockReturnValue(false);
  change();
  expect(picture()).toBeNull();
  expect(canvas.width).toBe(0);
  expect(paint).toHaveBeenCalledTimes(3);
  button("Back to drafts").click();
  expect(document.querySelector("#ms-draft-title")?.textContent).toBe("Previous office");
  expect(button("Inspect draft")).toBeUndefined();
});
