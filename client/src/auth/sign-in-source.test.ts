import { describe, expect, it, vi } from "vitest";
import { parseMethods, signInSource } from "./sign-in-source";
import { loginReturn, tabSession } from "./tab-session";

const config = { authRequired: false, providers: [], greythr: { enabled: false } };
const google = { id: "google", label: "Google" };
const microsoft = { id: "microsoft", label: "Microsoft" };
const profile = { sub: "google:a", email: "member@example.invalid", name: "Member", role: "member" };

describe("sign-in policy and identity boundary", () => {
  it("distinguishes dev, optional providers, required with none, and HR-only", () => {
    expect(parseMethods(config)).toEqual({ type: "office", guest: true, providers: [] });
    expect(parseMethods({ ...config, authRequired: true })).toEqual({ type: "office", guest: false, providers: [] });
    const both = { ...config, providers: [{ ...google, label: "unexpected response" }, microsoft] };
    expect(parseMethods(both)).toEqual({ type: "office", guest: true, providers: [google, microsoft] });
    expect(parseMethods({ ...both, greythr: { enabled: true, subdomain: "example" } }))
      .toEqual({ type: "hr", subdomain: "example" });
  });

  it("accepts only known company options for an authenticated non-HR office", () => {
    const office = { ...config, authRequired: true, providers: [google] };
    for (const label of ["email", "company"]) {
      expect(parseMethods({ ...office, company: { enabled: true, label } })).toEqual({
        type: "office", guest: false, providers: [google], company: label,
      });
    }
    expect(parseMethods({ ...office, company: { enabled: false } })).toMatchObject({
      guest: false, providers: [google], company: "unavailable",
    });
    const company = { enabled: true, label: "email" };
    expect(() => parseMethods({ ...config, company })).toThrow();
    expect(() => parseMethods({ ...office, company, greythr: { enabled: true } })).toThrow();
    expect(() => parseMethods({ ...office, company: { enabled: true, label: "arbitrary" } })).toThrow();
  });

  it.each([
    null, {}, [], { ...config, providers: null }, { ...config, authRequired: 0 }, { ...config, authRequired: "true" },
    { ...config, greythr: undefined }, { ...config, greythr: { enabled: "false" } },
    { ...config, greythr: { enabled: true, subdomain: 42 } },
    { ...config, providers: [null] }, { ...config, providers: [google, google] },
    { ...config, providers: [{ id: "future", label: "other" }] },
    { ...config, providers: [{ id: "google" }] }, { ...config, providers: [{ ...google, label: " " }] },
  ])("fails closed for incomplete policy %j", response => {
    expect(() => parseMethods(response)).toThrow();
  });

  it("requires explicit HTTP success and accepts only 401 as a definitive rejection", async () => {
    const signal = new AbortController().signal;
    const request = vi.fn<typeof fetch>();
    const api = signInSource("https://office.invalid", request);
    for (const status of [400, 403, 404, 429, 500, 503]) {
      request.mockResolvedValueOnce(Response.json(profile, { status }));
      await expect(api.account("fixture", signal)).rejects.toThrow();
    }
    request.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(api.account("fixture", signal)).resolves.toBe("expired");
    request.mockResolvedValueOnce(Response.json({ ...profile, department: "Design" }));
    await expect(api.account("fixture", signal)).resolves.toEqual({ name: "Member", department: "Design" });
    expect(request).toHaveBeenLastCalledWith("https://office.invalid/api/auth/me", {
      signal, cache: "no-store", redirect: "error", headers: { Authorization: "Bearer fixture" },
    });
    request.mockResolvedValueOnce(Response.json(config, { status: 503 }));
    await expect(api.methods(signal)).rejects.toThrow();
    request.mockResolvedValueOnce(Response.json(config));
    await expect(api.methods(signal)).resolves.toMatchObject({ guest: true });
    expect(request).toHaveBeenLastCalledWith("https://office.invalid/api/auth/config",
      { signal, cache: "no-store", redirect: "error" });
  });

  it.each([{}, null, { ...profile, sub: "" }, { ...profile, role: 1 }, { ...profile, department: "unknown" },
    { ...profile, name: 2 }, { ...profile, email: false }, { ...profile, name: "", email: "" }])(
    "rejects malformed account data %j", async input => {
      const api = signInSource("", async () => Response.json(input));
      await expect(api.account("example", new AbortController().signal)).rejects.toThrow();
    },
  );

  it("derives the cleanup hint only from the checked restored HR subject, not arbitrary reply fields", async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({
      ...profile, sub: "greythr:employee", department: "Design",
    })).mockResolvedValueOnce(Response.json({ ...profile, verifiedHrSession: true, department: "Design" }));
    const api = signInSource("", request);
    const signal = new AbortController().signal;
    expect(await api.account("verified-hr", signal)).toEqual({
      name: "Member", department: "Design", verifiedHrSession: true,
    });
    expect(await api.account("non-hr", signal)).toEqual({ name: "Member", department: "Design" });
  });

  it("removes auth fragments once, never rendering provider text or taking over Calendar consent", () => {
    const strip = vi.fn();
    expect(loginReturn("#calendar=connected", strip)).toBeUndefined();
    expect(strip).not.toHaveBeenCalled();
    expect(loginReturn("#token=example", strip)).toEqual({ token: "example" });
    for (const hash of ["#error=private%20message", "#token=private&token=other", "#token=private&error=denied",
      "#token=private%0Dmessage", "#token=", "#token=" + "a".repeat(8193)]) {
      const result = loginReturn(hash, strip);
      expect(result).toHaveProperty("error");
      expect(JSON.stringify(result)).not.toContain("private");
    }
    expect(strip).toHaveBeenCalledTimes(7);
  });
});

describe("one tab session", () => {
  it("uses memory if the storage API is unavailable", () => {
    const tab = tabSession(() => { throw new Error("disabled"); });
    expect(tab.read()).toBeNull();
    expect(tab.replace(null, "one")).toBe("volatile");
    expect(tab.read()).toBe("one");
    expect(tab.replace("two", null)).toBe("changed");
    expect(tab.replace("one", null)).toBe("volatile");
    expect(tab.read()).toBeNull();
  });

  it("shadows only an unwritable old record, respecting a newer account", () => {
    let value = "previous";
    const fail = vi.fn(() => { throw new Error("blocked"); });
    const tab = tabSession(() => ({ getItem: () => value, setItem: fail, removeItem: fail }) as unknown as Storage);
    expect(tab.replace("previous", "fresh")).toBe("volatile");
    expect(tab.read()).toBe("fresh");
    expect(tab.replace("fresh", null)).toBe("volatile");
    expect(tab.read()).toBeNull();
    value = "replacement";
    expect(tab.replace("previous", null)).toBe("changed");
    expect(tab.read()).toBe("replacement");
    expect(fail).toHaveBeenCalledTimes(2);
  });
});
