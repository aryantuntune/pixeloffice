import { describe, expect, it, vi } from "vitest";
import { OfficeLaunch, type InstallOffice } from "./office-launch";
import type { JoinSubmission } from "./sign-in";

const guest: JoinSubmission = { name: "Nora", department: "Design", avatarId: "ruby" };
const account = { ...guest, token: "fixture" };

function setup(initial: string | null = null) {
  let identity = initial;
  const start = vi.fn();
  const install = vi.fn(() => start);
  const pending: { resolve(value: InstallOffice): void; reject(): void }[] = [];
  const load = vi.fn(() => new Promise<InstallOffice>((resolve, reject) => { pending.push({ resolve, reject }); }));
  const interrupted = vi.fn();
  const unavailable = vi.fn();
  const entry = new OfficeLaunch({
    readSession: () => identity, load, interrupted, unavailable,
  });
  return { start, install, load, interrupted, unavailable, entry, pending, replace: (id: string | null) => { identity = id; } };
}

describe("loading the office after sign-in", () => {
  it("does no work on construction, installs once and retains the original accepted submission", async () => {
    const f = setup();
    expect(f.load).not.toHaveBeenCalled();
    const ready = f.entry.submit(guest);
    const duplicate = f.entry.submit({ ...guest, name: "Duplicate" });
    expect(f.load).toHaveBeenCalledOnce();
    expect(f.install).not.toHaveBeenCalled();
    f.pending[0].resolve(f.install);
    await Promise.all([ready, duplicate]);
    expect(f.start.mock.calls).toEqual([[guest]]);
    f.replace("fixture");
    await f.entry.submit(account);
    expect(f.start.mock.calls).toEqual([[guest], [account]]);
    expect(f.load).toHaveBeenCalledOnce();
    expect(f.install).toHaveBeenCalledOnce();
  });

  it.each([guest, account])("stops when the tab identity changes before the import settles", async profile => {
    const f = setup(profile.token);
    const ready = f.entry.submit(profile);
    f.replace("someone-else");
    f.pending[0].resolve(f.install);
    await ready;
    expect(f.install).not.toHaveBeenCalled();
    expect(f.interrupted).toHaveBeenCalledWith(profile.token);
    expect(f.unavailable).not.toHaveBeenCalled();
  });

  it("never starts a stale guest when a session already exists", async () => {
    const f = setup("new-session");
    await f.entry.submit(guest);
    expect(f.load).not.toHaveBeenCalled();
    expect(f.interrupted).toHaveBeenCalledWith(undefined);
  });

  it("offers reload when preparing the module or installing the runtime fails", async () => {
    const f = setup();
    f.load.mockImplementationOnce(() => { throw Error("module setup"); });
    await f.entry.submit(guest);
    expect(f.unavailable).toHaveBeenCalledOnce();
    const next = f.entry.submit(guest);
    f.pending[0].resolve(() => { throw Error("installation"); });
    await next;
    expect(f.unavailable).toHaveBeenCalledTimes(2);
    expect(f.start).not.toHaveBeenCalled();
  });

  it("clears a rejected load and only tries again on a new decision", async () => {
    const f = setup("fixture");
    const first = f.entry.submit(account);
    f.pending[0].reject();
    await first;
    expect(f.unavailable).toHaveBeenCalledOnce();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.interrupted).not.toHaveBeenCalled();
    const next = f.entry.submit(account);
    expect(f.load).toHaveBeenCalledTimes(2);
    f.pending[1].resolve(f.install);
    await next;
    expect(f.start.mock.calls).toEqual([[account]]);
  });

  it("suspends an unresolved join, restores a choice once and shares the same load with a fresh choice", async () => {
    const f = setup();
    const old = f.entry.submit(guest);
    f.entry.suspend();
    f.entry.suspend();
    expect(f.interrupted).not.toHaveBeenCalled();
    f.entry.restore();
    f.entry.restore();
    expect(f.interrupted).toHaveBeenCalledOnce();
    const fresh = { ...guest, name: "Later" };
    const next = f.entry.submit(fresh);
    expect(f.load).toHaveBeenCalledOnce();
    f.pending[0].resolve(f.install);
    await Promise.all([old, next]);
    expect(f.install).toHaveBeenCalledOnce();
    expect(f.start.mock.calls).toEqual([[fresh]]);
  });

  it("does not install a late runtime in a hidden page, even for a verified session", async () => {
    const f = setup("fixture");
    const first = f.entry.submit(account);
    f.entry.suspend();
    f.pending[0].resolve(f.install);
    await first;
    expect(f.install).not.toHaveBeenCalled();
    expect(f.interrupted).not.toHaveBeenCalled();
    f.entry.restore();
    expect(f.interrupted).toHaveBeenCalledWith("fixture");
    expect(f.start).not.toHaveBeenCalled();
  });

  it("discards a late error after suspension and resets the load for an explicit retry", async () => {
    const f = setup();
    const first = f.entry.submit(guest);
    f.entry.suspend();
    f.pending[0].reject();
    await first;
    expect(f.unavailable).not.toHaveBeenCalled();
    f.entry.restore();
    const second = f.entry.submit(guest);
    expect(f.load).toHaveBeenCalledTimes(2);
    f.pending[1].resolve(f.install);
    await second;
    expect(f.start).toHaveBeenCalledOnce();
  });
});
