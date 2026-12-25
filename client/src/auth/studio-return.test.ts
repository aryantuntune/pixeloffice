import { describe, expect, it, vi } from "vitest";
import { studioLoginReturn, studioSignInUrl } from "./studio-return";

function storage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: key => { data.delete(key); },
    clear: () => data.clear(),
    key: index => [...data.keys()][index] ?? null,
    get length() { return data.size; },
  };
}

describe("Studio redirect ownership", () => {
  const empty = { read: () => null };
  const start = (tab: Storage) => new URL(studioSignInUrl("https://office.invalid/api/auth/google/login", tab))
    .searchParams.get("studioAttempt")!;
  it("consumes only an exact initiating-tab return once", () => {
    const tab = storage(), strip = vi.fn();
    const nonce = start(tab);
    const hash = "#token=fixture&studioAttempt=" + nonce;
    expect(studioLoginReturn(hash, strip, empty, () => tab)).toEqual({ token: "fixture" });
    expect(studioLoginReturn(hash, strip, empty, () => tab)).toHaveProperty("error");
    expect(strip).toHaveBeenCalledTimes(2);
  });
  it("does not replace a newer session, another tab or a superseded return", () => {
    const tab = storage(), other = storage(), strip = vi.fn();
    const nonce = start(tab);
    const hash = "#token=fixture&studioAttempt=" + nonce;
    expect(studioLoginReturn(hash, strip, empty, () => other)).toHaveProperty("error");
    expect(studioLoginReturn(hash, strip, { read: () => "new-account" }, () => tab)).toHaveProperty("error");
    const old = start(tab);
    const newer = start(tab);
    expect(studioLoginReturn("#token=fixture&studioAttempt=" + old, strip, empty, () => tab)).toHaveProperty("error");
    expect(studioLoginReturn("#token=new-account&studioAttempt=" + newer, strip, empty, () => tab)).toEqual({ token: "new-account" });
    expect(strip).toHaveBeenCalledTimes(4);
  });
  it("does not take a Calendar callback into live office", () => {
    const tab = storage(), strip = vi.fn();
    expect(studioLoginReturn("#calendar=connected", strip, empty, () => tab)).toBeUndefined();
    expect(strip).not.toHaveBeenCalled();
  });
});
