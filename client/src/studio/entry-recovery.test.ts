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

it("requires a successful management retry before reopening and closes Studio when greytHR becomes required", async () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="public-root"></div><div id="login-root"></div>';
  const policy = (hr: boolean) => Response.json({ authRequired: hr, providers: [], greythr: { enabled: hr } });
  const request = vi.fn()
    .mockResolvedValueOnce(policy(false))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(policy(false))
    .mockResolvedValueOnce(policy(true));
  vi.stubGlobal("fetch", request);
  const open = vi.fn(), close = vi.fn();
  const launch = vi.spyOn(launcher, "createMapStudio").mockReturnValue({
    open, close, isOpen: false, dirty: false,
    setAvailable: vi.fn(), destroy: vi.fn(), exportCopy: vi.fn(), refreshArtwork: vi.fn(),
  });
  bootStudio();
  const card = document.querySelector<HTMLElement>(".studio-entry-card")!;
  const actions = () => Array.from(card.querySelectorAll("button"), button => button.textContent);
  const start = () => Array.from(document.querySelectorAll<HTMLButtonElement>("#login-root button"))
    .find(button => button.textContent === "Open Map Studio in development mode");
  await vi.waitFor(() => expect(start()).toBeDefined());
  start()!.click();
  await vi.waitFor(() => expect(card.dataset.access).toBe("unavailable"));
  expect(actions()).toEqual(["Retry verification", "Enter office", "Return to sign-in"]);
  expect(launch).not.toHaveBeenCalled();

  card.querySelector("button")!.click();
  await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  expect(card.dataset.access).toBe("allowed");
  expect(actions()).toEqual(["Open map editor", "Enter office", "Return to sign-in"]);

  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(card.dataset.access).toBe("unsupported"));
  expect(close).toHaveBeenCalledTimes(1);
  expect(card.querySelector('[role="status"]')?.textContent).toContain("greytHR");
  expect(actions()).toEqual(["Enter office", "Return to sign-in"]);
  expect(card.querySelector("form, input, canvas")).toBeNull();
  expect(open).toHaveBeenCalledTimes(1);
  expect(request.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(Array(4).fill("/api/auth/config"));
});
