import { afterEach, describe, expect, it, vi } from "vitest";
import { ManagementAccess, verifyManagement } from "./access";
import { HttpDraftStore } from "./draft-http";

const config = { authRequired: true, providers: [], greythr: { enabled: false } };
const manager = { sub: "google:manager", email: "manager@example.invalid", name: "Manager", role: "admin" };
const signal = new AbortController().signal;

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe("standalone management policy", () => {
  it.each(["admin", "superadmin", "member"])("verifies policy and %s with no presence requests", async role => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(config)).mockResolvedValueOnce(Response.json({ ...manager, role }));
    const result = await verifyManagement("https://office.invalid", "credential", signal, fetch);
    expect(result).toEqual(role === "member" ? "denied" : { kind: "allowed", subject: manager.sub });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://office.invalid/api/auth/config", "https://office.invalid/api/auth/me",
    ]);
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer credential");
  });
  it("accepts development only from an explicit positive policy", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...config, authRequired: false }))
      .mockResolvedValueOnce(Response.json(config)).mockResolvedValueOnce(Response.json({}));
    expect(await verifyManagement("", null, signal, fetch)).toEqual({ kind: "allowed", subject: null });
    expect(await verifyManagement("", null, signal, fetch)).toBe("denied");
    await expect(verifyManagement("", null, signal, fetch)).rejects.toThrow();
    expect(fetch.mock.calls.length).toBe(3);
  });
  it.each([401, 403, 503])("does not silently downgrade an expired/unavailable %s token to dev", async status => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...config, authRequired: false }))
      .mockResolvedValueOnce(Response.json({}, { status }));
    const pending = verifyManagement("", "credential", signal, fetch);
    if (status === 503) await expect(pending).rejects.toThrow();
    else expect(await pending).toBe(status === 401 ? "expired" : "denied");
  });
  it("holds standalone greytHR but records only the verified HR identity for explicit sign-out", async () => {
    const policy = { ...config, greythr: { enabled: true } };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(policy))
      .mockResolvedValueOnce(Response.json({ ...manager, sub: "greythr:employee" }))
      .mockResolvedValueOnce(Response.json(policy)).mockResolvedValueOnce(Response.json(manager))
      .mockResolvedValueOnce(Response.json(policy));
    expect(await verifyManagement("", "old-hr-token", signal, fetch)).toEqual({
      kind: "unsupported", subject: "greythr:employee",
    });
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer old-hr-token");
    expect(await verifyManagement("", "non-hr-token", signal, fetch)).toEqual({
      kind: "unsupported", subject: manager.sub,
    });
    expect(await verifyManagement("", null, signal, fetch)).toEqual({ kind: "unsupported", subject: null });
    expect(fetch).toHaveBeenCalledTimes(5);
  });
  it("does not invent an HR linkage from policy or an expired/failed account check", async () => {
    const policy = { ...config, greythr: { enabled: true } };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(policy))
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json(policy)).mockResolvedValueOnce(Response.json({}, { status: 503 }));
    expect(await verifyManagement("", "unverified", signal, fetch)).toBe("expired");
    await expect(verifyManagement("", "unverified", signal, fetch)).rejects.toThrow();
  });
});

describe("one verified owner", () => {
  const granted = { kind: "allowed", subject: "google:manager" } as const;
  const tab = (token: string | null = "old") => {
    let current = token;
    return { read: () => current, replace(old: string | null, value: string | null) {
      if (old !== current) return "changed" as const;
      current = value;
      return "saved" as const;
    } };
  };
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }
  it("retains exact verified HR cleanup across an outage, but not across account replacement", async () => {
    const session = tab();
    const verify = vi.fn().mockResolvedValueOnce({ kind: "unsupported", subject: "greythr:employee" })
      .mockRejectedValueOnce(new Error("unavailable"));
    const access = new ManagementAccess("old", session, verify, vi.fn());
    expect(access.linkedHrForLogout()).toBe(false);
    await access.refresh();
    expect(access.linkedHrForLogout()).toBe(true);
    expect(() => access.check()).toThrow(); // still no Studio/draft access
    await access.refresh();
    expect(access.linkedHrForLogout()).toBe(true);
    session.replace("old", "new");
    expect(access.linkedHrForLogout()).toBe(false);
    const other = new ManagementAccess("new", session,
      async () => ({ kind: "unsupported", subject: "company:employee" }), vi.fn());
    await other.refresh();
    expect(other.linkedHrForLogout()).toBe(false);
  });

  it("permits cleanup of the restored verified HR bearer during its first Studio recheck or an outage only", async () => {
    const session = tab(), next = deferred<never>();
    const show = vi.fn();
    const pending = new ManagementAccess("old", session, () => next.promise, show, true);
    const checking = pending.refresh();
    expect(pending.linkedHrForLogout()).toBe(true);
    expect(() => pending.check()).toThrow(); // no management authorization yet
    pending.dispose();
    await checking;
    expect(pending.linkedHrForLogout()).toBe(false);
    const failed = new ManagementAccess("old", session, async () => { throw new Error("config unavailable"); }, show, true);
    await failed.refresh();
    expect(failed.linkedHrForLogout()).toBe(true);
    expect(() => failed.check()).toThrow();
    const nonHr = new ManagementAccess("old", session, async () => { throw new Error("config unavailable"); }, show);
    await nonHr.refresh();
    expect(nonHr.linkedHrForLogout()).toBe(false);
    session.replace("old", "new");
    expect(failed.linkedHrForLogout()).toBe(false);
  });

  it("ignores a late accepted result after a new account takes the tab", async () => {
    const session = tab(), response = deferred<typeof granted>(), show = vi.fn();
    const access = new ManagementAccess("old", session, () => response.promise, show);
    const checking = access.refresh();
    session.replace("old", "new");
    response.resolve(granted);
    await checking;
    expect(show).toHaveBeenLastCalledWith({ kind: "changed" });
    expect(() => access.check()).toThrow();
  });
  it("revokes the lease on denial and never issues the mutation before fresh verification", async () => {
    const session = tab(), verify = vi.fn().mockResolvedValueOnce(granted).mockResolvedValueOnce("denied");
    const access = new ManagementAccess("old", session, verify, vi.fn());
    await access.refresh();
    const lease = access.lifetime();
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await expect(new HttpDraftStore("", "old", access).save({} as never, signal)).rejects.toThrow("No request was sent");
    expect(lease.aborted).toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect(() => access.check()).toThrow();
  });
  it("rechecks the account in the continuation immediately before a protected write", async () => {
    const session = tab(), access = new ManagementAccess("old", session, async () => granted, vi.fn());
    await access.refresh();
    const beforeWrite = access.beforeWrite.bind(access);
    vi.spyOn(access, "beforeWrite").mockImplementation(async signal => {
      await beforeWrite(signal);
      queueMicrotask(() => session.replace("old", "new"));
    });
    const request = vi.fn().mockResolvedValue(Response.json({}));
    vi.stubGlobal("fetch", request);
    const store = new HttpDraftStore("", "old", access);
    await expect(store.save({} as never, signal)).rejects.toThrow("No request was sent");
    expect(request).not.toHaveBeenCalled();
  });
  it("permits a still-owned in-flight receipt during routine revalidation but rejects it after suspension", async () => {
    const next = deferred<typeof granted>();
    const verify = vi.fn().mockResolvedValueOnce(granted).mockImplementationOnce(() => next.promise);
    const access = new ManagementAccess("old", tab(), verify, vi.fn());
    await access.refresh();
    const lease = access.lifetime();
    const checking = access.refresh();
    expect(() => access.check()).toThrow();
    expect(() => access.complete(lease)).not.toThrow();
    access.suspend();
    expect(lease.aborted).toBe(true);
    expect(() => access.complete(lease)).toThrow();
    next.resolve(granted);
    await checking;
    expect(() => access.check()).toThrow();
  });
  it("discards late protected reads on account change and keeps a current 403 definitive", async () => {
    const session = tab(), access = new ManagementAccess("old", session, async () => granted, vi.fn());
    await access.refresh();
    const response = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => response.promise));
    const result = new HttpDraftStore("", "old", access).active(signal);
    session.replace("old", "new");
    response.resolve(Response.json({ secret: "prior account draft" }));
    await expect(result).rejects.toThrow();
    const access2 = new ManagementAccess("old", tab(), async () => granted, vi.fn());
    await access2.refresh();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({}, { status: 403 })));
    await expect(new HttpDraftStore("", "old", access2).publish({} as never, signal))
      .rejects.toThrow("Publishing needs management access");
    expect(access2.lifetime().aborted).toBe(true);
  });
});
