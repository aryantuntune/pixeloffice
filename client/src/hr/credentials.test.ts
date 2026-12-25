import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetLegacyHrLogin, HrSignIn } from "./credentials";

const base = "https://office.test";
const identity = { token: "session-A", profile: { name: "Test", department: "Design" } };
afterEach(() => vi.useRealTimers());

describe("one-use greytHR sign-in", () => {
  it("removes exactly the two obsolete entries without accessing values or other preferences", () => {
    const removeItem = vi.fn().mockImplementationOnce(() => { throw new Error("denied"); });
    const storage = { removeItem, getItem: vi.fn(), clear: vi.fn() };
    forgetLegacyHrLogin(() => storage);
    expect(removeItem.mock.calls).toEqual([["pixeloffice.greythr.password"], ["pixeloffice.greythr.loginId"]]);
    expect(storage.getItem).not.toHaveBeenCalled();
    expect(storage.clear).not.toHaveBeenCalled();
    expect(() => forgetLegacyHrLogin(() => { throw new Error("storage blocked"); })).not.toThrow();
  });

  it("rejects incomplete entries locally and forwards exact whitespace only on explicit submit", async () => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(Response.json(identity));
    const login = new HrSignIn(base, network);
    await login.submit(" ", "fixture");
    await login.submit(" Employee ", "");
    expect(network).not.toHaveBeenCalled();
    const accepted = login.submit(" Employee ", "  fixture  ", "office");
    await expect(login.submit("Employee", "duplicate")).resolves.toBeUndefined();
    await expect(accepted).resolves.toEqual({ token: "session-A", name: "Test", department: "Design" });
    expect(network).toHaveBeenCalledOnce();
    const [url, init] = network.mock.calls[0];
    expect(url).toBe(base + "/api/auth/greythr/login");
    expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
    const data = JSON.parse(String(init?.body));
    expect(data.loginId).toBe("Employee");
    expect(data.password === "  fixture  ").toBe(true);
  });

  it.each([400, 401, 403, 429, 500, 502])("does not reflect a provider's text for %i", async status => {
    const login = new HrSignIn(base, async () => Response.json({ error: "private detail", ...identity }, { status }));
    const error = await login.submit("Employee", "fixture");
    expect(typeof error).toBe("string");
    expect(error).not.toContain("private detail");
  });

  it("ignores an obsolete reply even when the transport ignores abort", async () => {
    let release!: (r: Response) => void;
    const network = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce(Response.json(identity));
    const login = new HrSignIn(base, network);
    const old = login.submit("old", "fixture");
    login.cancel();
    const current = login.submit("new", "fixture");
    release(Response.json({ token: "old", profile: identity.profile }));
    expect(await old).toBeUndefined();
    expect(network.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(await current).toMatchObject({ token: identity.token });
  });

  it("bounds a hung attempt, waits for another press and refuses malformed success", async () => {
    vi.useFakeTimers();
    const network = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(Response.json({ token: "untrusted", profile: {} }))
      .mockResolvedValueOnce(new Response("not JSON"))
      .mockRejectedValueOnce(new Error("private detail"))
      .mockResolvedValueOnce(Response.json(identity));
    const login = new HrSignIn(base, network);
    const first = login.submit("Employee", "fixture");
    await vi.advanceTimersByTimeAsync(130_000);
    expect(typeof await first).toBe("string");
    expect(network).toHaveBeenCalledOnce();
    for (let i = 0; i < 3; i++) {
      const result = await login.submit("Employee", "fixture");
      expect(typeof result).toBe("string");
      expect(result).not.toContain("private detail");
    }
    expect(await login.submit("Employee", "fixture")).toMatchObject({ token: identity.token });
    expect(vi.getTimerCount()).toBe(0);
  });
});
