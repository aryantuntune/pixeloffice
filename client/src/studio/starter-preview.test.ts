// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { blankOffice } from "./floor-edits";
import { DraftSession } from "./drafts";
import { mountWorkspace } from "./workspace";

// JSDOM cannot draw the canvas. Keep the real editor, document, draft
// lifecycle, validation and preview walk behind the mounted controls.
vi.mock("./surface", () => ({
  PlanSurface: class {
    constructor(readonly canvas: HTMLCanvasElement) {}
    setFloor() {}
    refresh() {}
    fit() {}
    destroy() {}
  },
}));

const dialogs = HTMLDialogElement.prototype;
const { showModal, close } = dialogs;
let editor: ReturnType<typeof mountWorkspace> | undefined;
afterEach(() => {
  editor?.destroy();
  editor = undefined;
  Object.assign(dialogs, { showModal, close });
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const tool = (name: string) => document.querySelector<HTMLButtonElement>(`[data-tool="${name}"]`)!;
const part = (name: string) => document.querySelector(`[data-id="${name}"]`)!.textContent;
function press(label: string) {
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>(".ms-floors button"))
    .find(item => item.textContent === label);
  if (!button) throw new Error("Missing floor control: " + label);
  button.click();
}
function settings() {
  tool("floors").click();
  press("Office");
  return document.querySelector<HTMLInputElement>(".ms-floors input")!;
}
const starter = "Open starter as a local copy";

async function openOffice() {
  dialogs.showModal = function () { this.open = true; };
  dialogs.close = function () { this.open = false; this.dispatchEvent(new Event("close")); };
  const building = blankOffice("legacy", "North Office", { name: "Existing", width: 12, height: 8 });
  const request = vi.fn(async () => Response.json({
    building, id: building.id, storeId: "482df86e-b246-40ab-a7cf-b44598b8f6e6", revision: 7, draftRevision: 3,
  }));
  vi.stubGlobal("fetch", request);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const local = vi.spyOn(DraftSession.prototype, "local");
  editor = mountWorkspace(document.body, {
    storage: { base: "", token: null }, texture: () => null, onOpenChange: vi.fn(),
  });
  editor.open();
  await vi.waitFor(() => expect(part("state")).toBe("Live v7"));
  return { confirm, request, local };
}

it("previews a valid fresh local office with no draft revision, persistence or publication", async () => {
  const { confirm, request, local } = await openOffice();
  settings();
  press(starter);
  expect(confirm).not.toHaveBeenCalled();
  expect(local).toHaveBeenCalledOnce();
  const [doc, origin] = local.mock.calls[0];
  expect(origin).toBe("new");
  expect(doc.plan.id).not.toBe("legacy");
  expect(doc.plan.floors).toHaveLength(3);
  expect(doc.dirty).toBe(true);
  expect(doc.validate()).toEqual([]);
  expect(part("name")).toBe("Daylight Workshop");
  expect(part("state")).toBe("Unsaved edits");
  expect(tool("undo").disabled).toBe(true);
  tool("preview").click();
  expect(document.querySelector("canvas")!.dataset.mode).toBe("preview");
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith("/api/maps/studio/active", expect.objectContaining({ method: "GET" }));
});

it("keeps unapplied form values when the first confirmation is declined", async () => {
  const { confirm, request, local } = await openOffice();
  const name = settings();
  name.value = "Still typing";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  press(starter);
  expect(confirm).toHaveBeenCalledOnce();
  expect(name.isConnected).toBe(true);
  expect(name.value).toBe("Still typing");
  expect(part("state")).toBe("Live v7");
  expect(editor!.dirty).toBe(false);
  expect(local).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
});

it("keeps unsaved changes and their undo history when replacement is declined", async () => {
  const { confirm, request, local } = await openOffice();
  const name = settings();
  name.value = "Local edit";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  press("Apply office settings");
  settings();
  press(starter);
  expect(confirm).toHaveBeenCalledOnce();
  expect(part("name")).toBe("Local edit");
  expect(editor!.dirty).toBe(true);
  expect(local).not.toHaveBeenCalled();
  press("Cancel");
  tool("undo").click();
  expect(part("name")).toBe("North Office");
  expect(part("state")).toBe("Live v7");
  expect(request).toHaveBeenCalledOnce();
});
