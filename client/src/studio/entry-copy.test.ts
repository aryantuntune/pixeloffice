// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import * as launcher from "../ui/map-studio";
import { bootStudio } from "./entry";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  document.body.classList.remove("studio-route");
});

it("reports only deliberate copy results for the same retained edit on the recovery card", async () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="public-root"></div><div id="login-root"></div>';
  let available = true, dirty = true;
  const policy = vi.fn(async () => available
    ? Response.json({ authRequired: false, providers: [], greythr: { enabled: false } })
    : new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", policy);
  const copy = vi.fn<launcher.StudioLauncher["exportCopy"]>().mockReturnValue("preparation-failed");
  const open = vi.fn();
  vi.spyOn(launcher, "createMapStudio").mockReturnValue({
    open, close: vi.fn(), isOpen: false, get dirty() { return dirty; },
    setAvailable: vi.fn(), destroy: vi.fn(), exportCopy: copy, refreshArtwork: vi.fn(),
  });
  bootStudio();
  const card = document.querySelector<HTMLElement>(".studio-entry-card")!;
  const button = (label: string) => Array.from(card.querySelectorAll("button")).find(b => b.textContent === label);
  const dev = () => Array.from(document.querySelectorAll<HTMLButtonElement>("#login-root button"))
    .find(b => b.textContent === "Open Map Studio in development mode");
  await vi.waitFor(() => expect(dev()).toBeDefined());
  dev()!.click();
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  const refresh = async (ok: boolean) => {
    available = ok;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(card.dataset.access).toBe(ok ? "allowed" : "unavailable"));
  };
  await refresh(false);
  const control = button("Export local copy")!;
  const management = card.querySelector('[role="status"]')!;
  const reads = policy.mock.calls.length;
  control.focus();
  const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, cancelable: true });
  control.dispatchEvent(repeat);
  expect(repeat.defaultPrevented).toBe(true);
  expect(copy).not.toHaveBeenCalled();
  control.click();
  const result = card.querySelectorAll('[role="status"]')[1];
  expect(result.textContent).toContain("Try Export local copy again");
  expect(management.textContent).toContain("Management access could not be verified");
  expect(document.activeElement).toBe(control);
  expect(policy).toHaveBeenCalledTimes(reads);
  const changed = vi.fn();
  const observer = new MutationObserver(changed);
  observer.observe(result, { childList: true, characterData: true, subtree: true });
  available = false;
  window.dispatchEvent(new Event("focus"));
  expect(card.dataset.access).toBe("checking");
  control.click();
  expect(copy).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(card.dataset.access).toBe("unavailable"));
  expect(document.activeElement).toBe(control);
  expect(result.isConnected).toBe(true);
  expect(changed).not.toHaveBeenCalled();
  observer.disconnect();
  copy.mockReturnValueOnce("activation-uncertain").mockReturnValueOnce("requested");
  control.click();
  expect(result.textContent).toContain("Check your downloads");
  control.click();
  expect(result.textContent).toBe("JSON download requested.");
  expect(copy).toHaveBeenCalledTimes(3);
  expect(policy).toHaveBeenCalledTimes(reads + 1);
  button("Enter office")!.focus();
  await refresh(false);
  expect(document.activeElement).toBe(button("Enter office"));
  expect(result.textContent).toBe("JSON download requested.");

  // A return to the editor ends this recovery episode, even on the same launcher.
  await refresh(true);
  expect(result.textContent).toBe("");
  expect(button("Export local copy")).toBeUndefined();
  await refresh(false);
  const replacement = button("Export local copy")!;
  expect(replacement).not.toBe(control);
  control.click();
  expect(copy).toHaveBeenCalledTimes(3);
  replacement.click();
  expect(copy).toHaveBeenCalledTimes(4);
  dirty = false;
  await refresh(false);
  expect(button("Export local copy")).toBeUndefined();
  expect(result.textContent).toBe("");
  replacement.click();
  expect(copy).toHaveBeenCalledTimes(4);
});
