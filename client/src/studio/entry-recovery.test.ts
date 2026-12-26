// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import * as launcher from "../ui/map-studio";
import { tabSession } from "../auth/tab-session";
import { bootStudio } from "./entry";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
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
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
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

  const retry = () => card.querySelector("button")!;
  retry().focus();
  retry().click();
  await vi.waitFor(() => expect(card.dataset.access).toBe("unavailable"));
  expect(document.activeElement).toBe(retry());
  expect(launch).not.toHaveBeenCalled();
  // While a second retry is pending the user can move to another action.
  retry().click();
  expect(card.dataset.access).toBe("checking");
  expect(document.activeElement).toBe(card.querySelector('[role="status"]'));
  card.querySelector<HTMLButtonElement>("button:last-child")!.focus();
  await vi.waitFor(() => expect(card.dataset.access).toBe("unavailable"));
  expect(document.activeElement?.textContent).toBe("Return to sign-in");
  retry().focus();
  retry().click();
  await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  expect(card.dataset.access).toBe("allowed");
  expect(actions()).toEqual(["Open map editor", "Enter office", "Return to sign-in"]);

  const outside = document.createElement("button");
  document.body.append(outside);
  outside.focus();
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(card.dataset.access).toBe("unsupported"));
  expect(document.activeElement).toBe(outside);
  expect(close).toHaveBeenCalledTimes(1);
  expect(card.querySelector('[role="status"]')?.textContent).toContain("greytHR");
  expect(actions()).toEqual(["Enter office", "Return to sign-in"]);
  expect(card.querySelector("form, input, canvas")).toBeNull();
  expect(open).toHaveBeenCalledTimes(1);
  expect(request.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(Array(6).fill("/api/auth/config"));
});

it.each(["denied", "unsupported", "expired", "changed"])(
  "keeps focus on the status when Retry disappears on %s", async result => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="public-root"></div><div id="login-root"></div>';
    const session = tabSession();
    session.replace(null, "original");
    const account = () => Response.json({
      sub: "google:manager", email: "manager@example.invalid", name: "Manager", role: "admin",
    });
    const request = vi.fn()
      .mockResolvedValueOnce(account())
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({
        authRequired: true, providers: [], greythr: { enabled: result === "unsupported" },
      }))
      .mockImplementationOnce(async () => {
        if (result === "denied") return new Response(null, { status: 403 });
        if (result === "expired") return new Response(null, { status: 401 });
        // The old owner's delayed success must not open an editor for the new owner.
        if (result === "changed") session.replace("original", "successor");
        return account();
      });
    vi.stubGlobal("fetch", request);
    const launch = vi.spyOn(launcher, "createMapStudio");
    bootStudio();
    const card = document.querySelector<HTMLElement>(".studio-entry-card")!;
    const status = card.querySelector('[role="status"]');
    await vi.waitFor(() => expect(card.dataset.access).toBe("unavailable"));
    const retry = card.querySelector("button")!;
    expect(retry.textContent).toBe("Retry verification");
    retry.focus();
    retry.click();
    expect(document.activeElement).toBe(status);
    await vi.waitFor(() => expect(card.dataset.access).toBe(result));
    expect(document.activeElement).toBe(status);
    expect(card.textContent).not.toContain("Retry verification");
    expect(session.read()).toBe(result === "changed" ? "successor" : "original");
    expect(launch).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(4);
  },
);
