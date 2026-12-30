// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { BoardView } from "../whiteboard-session";
import { mountWhiteboard } from "./whiteboard";

// A failed local view with one unsent shape. No editor, provider or download.
const local = vi.hoisted(() => ({ close: vi.fn(), scene: vi.fn(), missing: false }));
vi.mock("../whiteboard-session", () => ({
  WhiteboardSession: class {
    failed = true;
    hasLocalEdits = true;
    hasImages = local.missing;
    constructor(readonly board: string, _wire: unknown, private view: BoardView) {}
    start() { this.view.show("failed", "delivery"); }
    exportScene() { return local.scene(); }
    close(force: boolean) { local.close(force); this.view.show("closed"); return true; }
  },
}));

afterEach(() => {
  local.missing = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  document.body.replaceChildren();
});

function fixture() {
  vi.useFakeTimers();
  const choose = vi.fn(() => true);
  const warn = vi.fn();
  vi.stubGlobal("confirm", choose);
  vi.stubGlobal("alert", warn);
  local.scene.mockReturnValue('{"elements":[{"type":"rectangle"}]}');
  const allocate = vi.fn(() => "blob:original");
  const revoke = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: allocate, revokeObjectURL: revoke });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const changed = vi.fn(), wire = vi.fn();
  const api = mountWhiteboard(document.body, {
    open: wire, close: wire, update: wire, clear: wire, confirm: wire, onOpenChange: changed,
  });
  const dialog = document.querySelector("dialog")!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  api.open("Engineering");
  const copy = dialog.querySelector<HTMLButtonElement>(".wb-notice button")!;
  const status = dialog.querySelector('.wb-notice [role="status"]')!;
  function retired() {
    expect(dialog.isConnected).toBe(false);
    expect(local.close.mock.calls).toEqual([[true]]);
    expect(changed.mock.calls).toEqual([[true], [false]]);
    expect(wire).not.toHaveBeenCalled();
  }
  return { api, dialog, choose, warn, allocate, revoke, click, copy, status, retired };
}

const fail = () => { throw Error("local test failure"); };

it("describes missing images before requesting a shapes-only copy on disconnect", () => {
  local.missing = true;
  const { api, dialog, copy, choose, click, retired } = fixture();
  const hint = dialog.querySelector("#wb-scope")!;
  expect(dialog.getAttribute("aria-describedby")).toBe(hint.id);
  expect(hint.getAttribute("aria-live")).toBe("polite");
  expect(hint.textContent).toMatch(/image data unavailable.*shapes and text only/i);
  expect(copy.textContent).toBe("Download shapes and text");
  api.destroy();
  expect(choose).toHaveBeenCalledWith(expect.stringMatching(/unavailable.*shapes and text only/i));
  expect(click.mock.contexts[0]).toMatchObject({ download: "Engineering-shapes-and-text.excalidraw" });
  retired();
});

it.each(["scene", "URL"] as const)("warns before retiring when %s preparation fails", step => {
  const { api, dialog, allocate, warn, choose, click, revoke, retired } = fixture();
  (step === "scene" ? local.scene : allocate).mockImplementationOnce(fail);
  let stillOpen = false;
  warn.mockImplementation(() => { stillOpen = dialog.open && dialog.isConnected; });
  api.destroy();
  api.destroy();
  expect(choose).toHaveBeenCalledOnce();
  expect(stillOpen).toBe(true);
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/prepare.*copy.*close/i));
  expect(local.scene).toHaveBeenCalledOnce();
  expect(click).not.toHaveBeenCalled();
  vi.runAllTimers();
  expect(revoke).not.toHaveBeenCalled();
  retired();
});

it("releases the URL even when preparing the link fails before activation", () => {
  const { api, warn, click, revoke, retired } = fixture();
  vi.spyOn(HTMLAnchorElement.prototype, "download", "set").mockImplementationOnce(fail);
  api.destroy();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/prepare.*copy/i));
  expect(click).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_000);
  expect(revoke.mock.calls).toEqual([["blob:original"]]);
  retired();
});

it("warns on uncertain activation without replaying it and releases the original URL after a grace period", () => {
  const { api, click, revoke, warn, retired } = fixture();
  click.mockImplementationOnce(function (this: HTMLAnchorElement) {
    this.href = "blob:replacement";
    fail();
  });
  api.destroy();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/check your downloads.*close/i));
  expect(click).toHaveBeenCalledOnce();
  expect(revoke).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_000);
  expect(revoke.mock.calls).toEqual([["blob:original"]]);
  retired();
});

it.each([true, false])("respects the local copy choice (%s) without claiming a save", accept => {
  const { api, choose, warn, click, revoke, retired } = fixture();
  choose.mockReturnValue(accept);
  api.destroy();
  expect(choose).toHaveBeenCalledOnce();
  expect(warn).not.toHaveBeenCalled();
  expect(local.scene).toHaveBeenCalledTimes(Number(accept));
  expect(click).toHaveBeenCalledTimes(Number(accept));
  if (accept) expect(click.mock.contexts[0]).toMatchObject({ download: "Engineering.excalidraw" });
  expect(revoke).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_000);
  expect(revoke.mock.calls).toEqual(accept ? [["blob:original"]] : []);
  retired();
});

it.each(["choice", "warning"])("still retires once if the %s cannot be shown", step => {
  const { api, choose, warn, allocate, click, retired } = fixture();
  allocate.mockImplementationOnce(fail);
  if (step === "choice") choose.mockImplementationOnce(fail);
  else warn.mockImplementationOnce(fail);
  api.destroy();
  expect(warn).toHaveBeenCalledTimes(step === "choice" ? 0 : 1);
  expect(click).not.toHaveBeenCalled();
  retired();
});

it("keeps an ordinary failed copy open, permits deliberate retry and replaces stale feedback", () => {
  const { api, dialog, allocate, click, warn, copy, status, choose, revoke, retired } = fixture();
  allocate.mockImplementationOnce(fail);
  const explanation = dialog.querySelector(".wb-notice p")!;
  const problem = explanation.textContent;
  copy.focus();
  copy.click();
  expect(document.activeElement).toBe(copy);
  expect(status.nextElementSibling).toBe(copy);
  expect(status.previousElementSibling).toBe(explanation);
  expect(explanation.textContent).toBe(problem);
  expect(status.textContent).toMatch(/prepare.*keep.*open/i);
  expect(dialog.open && !copy.hidden).toBe(true);
  expect(click).not.toHaveBeenCalled();
  click.mockImplementationOnce(fail);
  copy.click();
  expect(status.textContent).toMatch(/check your downloads/i);
  expect(click).toHaveBeenCalledOnce();
  expect(dialog.open).toBe(true);
  allocate.mockReturnValue("blob:another");
  copy.click();
  expect(status.textContent).toMatch(/download requested/i);
  expect(status.textContent).not.toMatch(/saved/i);
  expect(click).toHaveBeenCalledTimes(2);
  api.destroy();
  expect(choose).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_000);
  expect(revoke.mock.calls).toEqual([["blob:original"], ["blob:another"]]);
  retired();
});

it("does not treat an uncertain ordinary copy as saved on later disposal", () => {
  const { api, click, copy, choose, revoke, retired } = fixture();
  click.mockImplementationOnce(fail);
  copy.click();
  choose.mockReturnValue(false);
  api.destroy();
  expect(choose).toHaveBeenCalledOnce();
  expect(click).toHaveBeenCalledOnce();
  vi.runAllTimers();
  expect(revoke).toHaveBeenCalledOnce();
  retired();
});

it("reveals only the missing edge of a copy result when both it and the button fit", () => {
  const { dialog, copy, allocate, status, api } = fixture();
  const panel = dialog.querySelector<HTMLElement>(".wb-notice")!;
  Object.defineProperty(panel, "clientHeight", { value: 150 });
  panel.getBoundingClientRect = () => new DOMRect(0, 90, 300, 150);
  status.getBoundingClientRect = () => new DOMRect(0, 174.6 - panel.scrollTop, 300, 52);
  copy.getBoundingClientRect = () => new DOMRect(78, 230.6 - panel.scrollTop, 120, 44);
  allocate.mockImplementation(fail);
  copy.focus();
  panel.scrollTop = 95;
  copy.click();
  expect(panel.scrollTop).toBe(84);
  copy.click();
  expect(panel.scrollTop).toBe(84);
  panel.scrollTop = 0;
  copy.click();
  expect(panel.scrollTop).toBe(39);
  expect(document.activeElement).toBe(copy);
  api.destroy();
});

it("restores the normal notice and starts with a fresh copy decision after reopening", () => {
  const { dialog, copy, status, choose, api } = fixture();
  copy.click();
  dialog.querySelector<HTMLButtonElement>(".wb-done")!.click();
  expect(choose).not.toHaveBeenCalled();
  api.open("Engineering");
  expect(status.nextElementSibling).toBe(dialog.querySelector(".wb-notice p"));
  expect(status.textContent).toContain("unsaved");
  choose.mockReturnValue(false);
  api.destroy();
  expect(choose).toHaveBeenCalledOnce();
  expect(local.close.mock.calls).toEqual([[false], [true]]);
});
