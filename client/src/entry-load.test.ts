import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEntry, prepareReload } from "./entry-load";

afterEach(() => { vi.useRealTimers(); });

describe("entry downloads", () => {
  it("cancels the deadline on success or early failure", async () => {
    vi.useFakeTimers();
    await expect(loadEntry(Promise.resolve("ok"))).resolves.toBe("ok");
    await expect(loadEntry(Promise.reject(Error("offline")))).rejects.toThrow("offline");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out a stalled download and never installs its late result", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const install = vi.fn();
    const reload = vi.fn();
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const entry = loadEntry(pending).then(install, reload);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await entry;
    expect(reload).toHaveBeenCalledOnce();
    finish();
    await pending;
    expect(install).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("reloading after a failed module", () => {
  beforeEach(() => { vi.stubGlobal("document", { querySelectorAll: () => [] }); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("revalidates failed same-origin scripts once, without credentials, referrer, redirects or bodies", async () => {
    const origin = "https://office.invalid";
    const request = vi.fn().mockResolvedValue({});
    vi.stubGlobal("location", { origin });
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("document", { querySelectorAll: () => [
      { href: origin + "/assets/interrupted.js" }, { href: origin + "/assets/ok.js" },
    ] });
    vi.stubGlobal("performance", { getEntriesByType: () => [
      { name: origin + "/assets/game.js", responseStatus: 503, decodedBodySize: 9 },
      { name: origin + "/assets/game.js", decodedBodySize: 0 },
      { name: origin + "/assets/route-1.js", decodedBodySize: 0 },
      { name: origin + "/assets/warm.js", responseStatus: 304, decodedBodySize: 0 },
      { name: origin + "/assets/ok.js", decodedBodySize: 44 },
      { name: origin + "/api/auth/me", responseStatus: 500 },
      { name: origin + "/assets/no.js?private", responseStatus: 503 },
      { name: origin + ".example/assets/third.js", responseStatus: 404 },
      { name: "https://cdn.invalid/assets/unrelated.js", responseStatus: 503 },
    ] });
    await prepareReload();
    expect(request.mock.calls.map(([path]) => path)).toEqual(["/assets/interrupted.js", "/assets/game.js", "/assets/route-1.js"]);
    for (const [, options] of request.mock.calls) {
      expect(options).toEqual({
        method: "HEAD", cache: "reload", credentials: "omit", referrerPolicy: "no-referrer",
        redirect: "error", signal: expect.any(AbortSignal),
      });
    }
  });

  it("allows a normal reload with no resource timings", async () => {
    vi.stubGlobal("performance", {});
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await prepareReload();
    expect(request).not.toHaveBeenCalled();
  });

  it("aborts a stalled revalidation so the button is never stuck", async () => {
    vi.useFakeTimers();
    const origin = "https://office.invalid";
    vi.stubGlobal("location", { origin });
    vi.stubGlobal("performance", { getEntriesByType: () => [
      { name: origin + "/assets/game.js", decodedBodySize: 0 },
    ] });
    const canceled = vi.fn();
    vi.stubGlobal("fetch", (_file: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal!.addEventListener("abort", () => { canceled(); reject(new Error("aborted")); });
    }));
    const pending = prepareReload();
    await vi.advanceTimersByTimeAsync(1_500);
    await pending;
    expect(canceled).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
