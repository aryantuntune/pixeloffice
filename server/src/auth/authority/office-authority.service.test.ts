import { describe, expect, it, vi } from "vitest";
import { companyId } from "../company/identity";
import type { Role } from "../jwt.service";
import {
  type AuthorityChange, type AuthorityChangeResult, type OfficeAccess, type OfficeAuthorityRepository,
} from "./office-authority.repository";
import { OfficeAuthority, type OfficeAdmission, type OfficeAuthorization, type VerifiedOfficeSession } from "./office-authority.service";

const issuer = "https://fixture.example.test";
const owner = companyId(issuer, "owner"), member = companyId(issuer, "member"), peer = companyId(issuer, "peer");
const foreign = companyId("https://other.example.test", "member");

function deferred() {
  let started!: () => void, finish!: () => void;
  return {
    entering: new Promise<void>(resolve => { started = resolve; }),
    waiting: new Promise<void>(resolve => { finish = resolve; }),
    started: () => started(), finish: () => finish(),
  };
}

function fixture(maxLeases = 10, maxReads = 10) {
  let time = 1000, monotonicTime = 1000, next = 0n;
  const clockSamples: number[] = [], monoSamples: number[] = [];
  const rows = new Map<string, OfficeAccess>();
  const roles = new Map<string, Role>([[owner, "superadmin"]]);
  const allocate = (subject: string, enabled: boolean): OfficeAccess => {
    const changed = { subject, enabled, revision: String(++next) };
    rows.set(subject, changed);
    return changed;
  };
  const repository = {
    read: vi.fn(async (subject: string) => rows.get(subject) ?? null),
    readMany: vi.fn(async (subjects: readonly string[]) => new Map(
      subjects.flatMap(subject => { const row = rows.get(subject); return row ? [[subject, row] as const] : []; }),
    )),
    recordVerifiedAdmission: vi.fn(async (subject: string) => rows.get(subject) ?? allocate(subject, true)),
    change: vi.fn(async (request: AuthorityChange): Promise<AuthorityChangeResult> => {
      const acting = rows.get(request.actor.subject), old = rows.get(request.target) ?? null;
      if (!acting?.enabled || acting.revision !== request.actor.revision || request.actor.expiresAt <= time || request.actor.expiresMono <= monotonicTime ||
          roles.get(request.actor.subject) !== "superadmin" || request.actor.subject === request.target) return { kind: "forbidden" };
      if ((old?.revision ?? null) !== request.expectedRevision || (!old && request.enabled)) return { kind: "conflict", current: old };
      if (old && old.enabled === request.enabled) return { kind: "unchanged", access: old };
      return { kind: "changed", access: allocate(request.target, request.enabled) };
    }),
  } satisfies OfficeAuthorityRepository;
  const authority = new OfficeAuthority({
    repository, issuer, roles: { company: id => roles.get(id) ?? "member" },
    now: () => clockSamples.shift() ?? time, monotonicNow: () => monoSamples.shift() ?? monotonicTime, leaseMs: 1000, maxLeases, maxReads,
  });
  const stamp = (result: OfficeAdmission, exp = 100): VerifiedOfficeSession => {
    if (result.kind !== "admitted") throw Error("Missing admitted stamp");
    return { sub: result.stamp.subject, role: result.stamp.role, exp,
      officeLoginId: result.stamp.officeLoginId, officeRevision: result.stamp.officeRevision };
  };
  const admit = async (subject: string, exp?: number) => stamp(await authority.prepareVerifiedCompanyAdmission(subject), exp);
  const lease = (result: OfficeAuthorization) => {
    if (result.kind !== "authorized") throw Error("Missing authorized lease");
    return result.lease;
  };
  return { authority, repository, rows, roles, allocate, admit, lease, setTime: (value: number) => { time = value; monotonicTime = value; },
    setWallTime: (value: number) => { time = value; }, setMonotonicTime: (value: number) => { monotonicTime = value; }, clockSamples, monoSamples };
}

describe("single-process durable-authority admission and leases", () => {
  it("uses an opaque one-use, subject-bound handoff with bounded lifetime and no enrollment on capture", async () => {
    const f = fixture();
    expect(await f.authority.refresh()).toBe(true);
    const handoff = f.authority.captureVerifiedCompanyHandoff(member, 500)!;
    expect(handoff).toBeTruthy();
    expect(f.repository.recordVerifiedAdmission).not.toHaveBeenCalled();
    expect(f.authority.captureVerifiedCompanyHandoff(foreign, 500)).toBeNull();
    expect(f.authority.captureVerifiedCompanyHandoff(member, 30_001)).toBeNull();
    expect(await f.authority.prepareVerifiedCompanyAdmission(peer, handoff)).toEqual({ kind: "unavailable" });
    expect((await f.authority.prepareVerifiedCompanyAdmission(member, handoff)).kind).toBe("admitted");
    expect(await f.authority.prepareVerifiedCompanyAdmission(member, handoff)).toEqual({ kind: "unavailable" });
    f.authority.discardCompanyHandoff(handoff);
    expect(f.authority.companyHandoffCurrent(handoff, member)).toBe(false);
    const expiring = f.authority.captureVerifiedCompanyHandoff(member, 500)!;
    f.setTime(1500);
    expect(f.authority.companyHandoffCurrent(expiring, member)).toBe(false);
    expect(await f.authority.prepareVerifiedCompanyAdmission(member, expiring)).toEqual({ kind: "unavailable" });
  });

  it("accepts only fresh exact verified issuer, role, revision, private owner and deadline", async () => {
    const f = fixture();
    expect(f.authority.ready).toBe(false);
    expect(await f.authority.refresh()).toBe(true); // explicit durable health probe
    expect(f.authority.ready).toBe(true);
    const a = await f.admit(member), b = await f.admit(member);
    expect(a.officeRevision).toBe(b.officeRevision);
    expect(a.officeLoginId).not.toBe(b.officeLoginId);
    for (const invalid of [
      { ...a, sub: foreign }, { ...a, officeLoginId: undefined }, { ...a, officeRevision: undefined },
      { ...a, officeRevision: "001" }, { ...a, role: "superadmin" as const }, { ...a, exp: 1 },
    ]) expect(await f.authority.acquire(invalid)).toEqual({ kind: "denied" });
    expect(f.repository.read).not.toHaveBeenCalled();
    expect(await f.authority.acquire({ ...a, officeRevision: "999" })).toEqual({ kind: "denied" });
    expect(f.lease(await f.authority.acquire(a)).current()).toBe(true);
  });

  it("bounds concurrent leases/reads; expiry, release and refresh loss never resurrect a retired lease", async () => {
    const f = fixture(1, 1), a = await f.admit(member, 4), b = await f.admit(member, 20);
    const retired = vi.fn(), first = f.lease(await f.authority.acquire(a, retired));
    expect(first.current()).toBe(true);
    expect(await f.authority.acquire(b)).toEqual({ kind: "unavailable" });
    f.setTime(1800);
    expect(await f.authority.refresh()).toBe(true);
    expect(first.current()).toBe(true);
    f.setTime(2800);
    expect(first.current()).toBe(false); // strict unrenewed authority lease, even before prune
    expect(await f.authority.refresh()).toBe(true);
    expect(retired).toHaveBeenCalledOnce();
    expect(first.current()).toBe(false);
    const second = f.lease(await f.authority.acquire(b));
    second.release();
    expect(second.current()).toBe(false);
    const delay = deferred();
    f.repository.read.mockImplementationOnce(async subject => {
      delay.started(); await delay.waiting; return f.rows.get(subject) ?? null;
    });
    const pending = f.authority.acquire(b);
    await delay.entering;
    expect(await f.authority.acquire(b)).toEqual({ kind: "unavailable" });
    delay.finish();
    expect(f.lease(await pending).current()).toBe(true);
  });

  it("retires both same-subject sessions before acknowledging disable and requires fresh verified sign-in after re-enable", async () => {
    const f = fixture(), boss = await f.admit(owner), a = await f.admit(member), b = await f.admit(member), c = await f.admit(peer);
    const first = vi.fn(() => { throw Error("broken transport"); }), second = vi.fn();
    const l1 = f.lease(await f.authority.acquire(a, first)), l2 = f.lease(await f.authority.acquire(b, second));
    const other = f.lease(await f.authority.acquire(c));
    const blocked = await f.authority.change(boss, member, a.officeRevision!, false);
    expect(blocked.kind).toBe("changed");
    if (blocked.kind !== "changed") throw Error("missing change");
    expect(first).toHaveBeenCalledOnce(); expect(second).toHaveBeenCalledOnce();
    expect(l1.current()).toBe(false); expect(l2.current()).toBe(false);
    expect(other.current()).toBe(true);
    expect(await f.authority.acquire(a)).toEqual({ kind: "denied" });
    expect(await f.authority.prepareVerifiedCompanyAdmission(member)).toEqual({ kind: "denied" });
    expect(await f.authority.change(a, peer, c.officeRevision!, false)).toEqual({ kind: "denied" });
    const enabled = await f.authority.change(boss, member, blocked.access.revision, true);
    expect(enabled.kind).toBe("changed");
    expect(await f.authority.acquire(a)).toEqual({ kind: "denied" });
    const fresh = await f.admit(member);
    expect(f.lease(await f.authority.acquire(fresh)).current()).toBe(true);
    expect(l1.current()).toBe(false);
  });

  it("does not issue a lease or prepared stamp from pre-change data, or renew an older batch after change", async () => {
    const f = fixture(), boss = await f.admit(owner), a = await f.admit(member), c = await f.admit(peer);
    const active = f.lease(await f.authority.acquire(a)), sibling = f.lease(await f.authority.acquire(c));
    const old = f.rows.get(member)!;
    const read = deferred(), login = deferred(), batch = deferred();
    f.repository.read.mockImplementationOnce(async () => { read.started(); await read.waiting; return old; });
    f.repository.recordVerifiedAdmission.mockImplementationOnce(async () => { login.started(); await login.waiting; return old; });
    f.repository.readMany.mockImplementationOnce(async subjects => {
      const snapshot = new Map(subjects.map(subject => [subject, f.rows.get(subject)!] as const));
      batch.started(); await batch.waiting; return snapshot;
    });
    const pending = f.authority.acquire(a);
    const prepared = f.authority.prepareVerifiedCompanyAdmission(member);
    const refresh = f.authority.refresh();
    await Promise.all([read.entering, login.entering, batch.entering]);
    expect((await f.authority.change(boss, member, a.officeRevision!, false)).kind).toBe("changed");
    read.finish(); login.finish(); batch.finish();
    expect(await pending).toEqual({ kind: "unavailable" });
    expect(await prepared).toEqual({ kind: "unavailable" });
    expect(await refresh).toBe(false);
    expect(active.current()).toBe(false); expect(sibling.current()).toBe(true);
    f.setTime(2000);
    expect(sibling.current()).toBe(false); // the stale batch did not extend sibling freshness either
  });

  it("does not let a late failed pre-change read revoke current post-change leases", async () => {
    const f = fixture(), boss = await f.admit(owner), a = await f.admit(member), c = await f.admit(peer);
    const read = deferred();
    f.repository.read.mockImplementationOnce(async () => { read.started(); await read.waiting; throw Error("synthetic"); });
    const pending = f.authority.acquire(a);
    await read.entering;
    expect((await f.authority.change(boss, member, a.officeRevision!, false)).kind).toBe("changed");
    const fresh = f.lease(await f.authority.acquire(c));
    read.finish();
    expect(await pending).toEqual({ kind: "unavailable" });
    expect(fresh.current()).toBe(true);
  });

  it("fails closed on an ambiguous durable owner change and never revives old leases after reconnecting storage", async () => {
    const f = fixture(), boss = await f.admit(owner), a = await f.admit(member), b = await f.admit(peer);
    const one = vi.fn(), two = vi.fn();
    const memberLease = f.lease(await f.authority.acquire(a, one)), peerLease = f.lease(await f.authority.acquire(b, two));
    const apply = f.repository.change.getMockImplementation()!;
    f.repository.change.mockImplementationOnce(async request => { await apply(request); throw Error("synthetic ambiguous commit"); });
    expect(await f.authority.change(boss, member, a.officeRevision!, false)).toEqual({ kind: "unavailable" });
    expect(f.authority.ready).toBe(false);
    expect(memberLease.current()).toBe(false); expect(peerLease.current()).toBe(false);
    expect(one).toHaveBeenCalledOnce(); expect(two).toHaveBeenCalledOnce();
    expect(await f.authority.refresh()).toBe(true);
    expect(f.authority.ready).toBe(true);
    expect(await f.authority.acquire(a)).toEqual({ kind: "denied" }); // the commit did happen
    expect(f.lease(await f.authority.acquire(b)).current()).toBe(true);
    expect(peerLease.current()).toBe(false);
  });

  it("cannot grant an unbounded lease on a transiently invalid renewal timestamp", async () => {
    const f = fixture(), a = await f.admit(member), b = await f.admit(peer);
    const retired = vi.fn(), existing = f.lease(await f.authority.acquire(b, retired));
    const saved = f.rows.get(member)!;
    f.repository.read.mockImplementationOnce(async () => {
      // The two generation checks succeed; the health renewal clock itself fails.
      f.clockSamples.push(1000, 1000, NaN);
      return saved;
    });
    expect(await f.authority.acquire(a)).toEqual({ kind: "unavailable" });
    expect(f.authority.ready).toBe(false);
    expect(existing.current()).toBe(false);
    expect(retired).toHaveBeenCalledOnce();
    expect(await f.authority.refresh()).toBe(false);
  });

  it("fails closed after clock rollback rather than resurrecting an expired lease", async () => {
    const f = fixture(), a = await f.admit(member), retired = vi.fn();
    const lease = f.lease(await f.authority.acquire(a, retired));
    f.setTime(2000);
    expect(lease.current()).toBe(false);
    f.setWallTime(1001);
    expect(lease.current()).toBe(false);
    expect(await f.authority.refresh()).toBe(false);
    expect(retired).toHaveBeenCalledOnce();
    expect(await f.authority.prepareVerifiedCompanyAdmission(member)).toEqual({ kind: "unavailable" });
  });

  it("limits freshness by independent monotonic time even if wall time stalls", async () => {
    const f = fixture(), a = await f.admit(member);
    const retired = vi.fn(), lease = f.lease(await f.authority.acquire(a, retired));
    f.setMonotonicTime(2000); // wall time has not moved
    expect(lease.current()).toBe(false);
    expect(retired).toHaveBeenCalledOnce();
    expect(await f.authority.refresh()).toBe(true);
    expect(lease.current()).toBe(false);
    expect(f.lease(await f.authority.acquire(a)).current()).toBe(true);
  });

  it("does not renew a lease whose prior monotonic deadline passes between batch result and renewal", async () => {
    const f = fixture(), a = await f.admit(member);
    const retired = vi.fn(), lease = f.lease(await f.authority.acquire(a, retired));
    f.repository.readMany.mockImplementationOnce(async () => {
      f.setMonotonicTime(2000);
      f.monoSamples.push(1998, 1999); // result fence and renewal sampled before prior deadline
      return new Map([[member, f.rows.get(member)!]]);
    });
    expect(await f.authority.refresh()).toBe(true);
    expect(lease.current()).toBe(false);
    expect(retired).toHaveBeenCalledOnce();
  });

  it("does not report a successful refresh if the final retirement callback closes or changes authority", async () => {
    const f = fixture(), a = await f.admit(member);
    f.lease(await f.authority.acquire(a, () => f.authority.close()));
    f.repository.readMany.mockResolvedValueOnce(new Map());
    expect(await f.authority.refresh()).toBe(false);
    expect(f.authority.ready).toBe(false);

    const g = fixture(), boss = await g.admit(owner), b = await g.admit(member), c = await g.admit(peer);
    let changing: ReturnType<OfficeAuthority["change"]> | undefined;
    const delay = deferred(), apply = g.repository.change.getMockImplementation()!;
    g.repository.change.mockImplementationOnce(async request => { delay.started(); await delay.waiting; return apply(request); });
    g.lease(await g.authority.acquire(b, () => {
      changing = g.authority.change(boss, peer, c.officeRevision!, false);
    }));
    g.repository.readMany.mockResolvedValueOnce(new Map());
    expect(await g.authority.refresh()).toBe(false);
    await delay.entering;
    delay.finish();
    expect((await changing!).kind).toBe("changed");
  });

  it("retains the signed monotonic ceiling across a held read and refuses re-admission while wall time stalls", async () => {
    const f = fixture(), a = await f.admit(member, 2);
    const delay = deferred();
    f.repository.read.mockImplementationOnce(async subject => {
      delay.started(); await delay.waiting; return f.rows.get(subject) ?? null;
    });
    const pending = f.authority.acquire(a);
    await delay.entering;
    f.setMonotonicTime(2000);
    delay.finish();
    expect(await pending).toEqual({ kind: "denied" });
    expect(await f.authority.acquire(a)).toEqual({ kind: "denied" });
  });

  it("sends the operation-entry monotonic ceiling to storage instead of recalculating after an awaited owner change", async () => {
    const f = fixture(), boss = await f.admit(owner, 2), a = await f.admit(member);
    const delay = deferred(), apply = f.repository.change.getMockImplementation()!;
    f.repository.change.mockImplementationOnce(async request => {
      delay.started(); await delay.waiting; return apply(request);
    });
    const pending = f.authority.change(boss, member, a.officeRevision!, false);
    await delay.entering;
    expect(f.repository.change.mock.calls[0][0].actor.expiresMono).toBe(2000);
    f.setMonotonicTime(2000);
    delay.finish();
    expect(await pending).toEqual({ kind: "forbidden" });
    expect(f.rows.get(member)?.enabled).toBe(true);
  });

  it("does not dispatch an owner mutation after a known monotonic clock fault", async () => {
    const f = fixture(), boss = await f.admit(owner), a = await f.admit(member);
    const before = f.rows.get(member);
    f.setMonotonicTime(NaN);
    expect(f.authority.ready).toBe(false);
    f.setMonotonicTime(1001);
    expect(await f.authority.change(boss, member, a.officeRevision!, false)).toEqual({ kind: "unavailable" });
    expect(f.repository.change).not.toHaveBeenCalled();
    expect(f.rows.get(member)).toEqual(before);
  });

  it("stops on failed/partial batch, current-role mismatch, shutdown and invalid wall clock", async () => {
    const f = fixture(), a = await f.admit(member), b = await f.admit(peer);
    const removed = vi.fn(), first = f.lease(await f.authority.acquire(a, removed));
    const second = f.lease(await f.authority.acquire(b));
    f.repository.readMany.mockRejectedValueOnce(Error("unreachable storage"));
    expect(await f.authority.refresh()).toBe(false);
    expect(first.current()).toBe(false); expect(second.current()).toBe(false);
    expect(removed).toHaveBeenCalledOnce();
    const fresh = f.lease(await f.authority.acquire(a));
    f.repository.readMany.mockResolvedValueOnce(new Map()); // subject is absent
    expect(await f.authority.refresh()).toBe(true);
    expect(fresh.current()).toBe(false);
    const active = f.lease(await f.authority.acquire(b));
    f.roles.set(peer, "admin");
    expect(active.current()).toBe(false);
    expect(await f.authority.acquire(b)).toEqual({ kind: "denied" });
    f.setTime(NaN);
    expect(f.authority.ready).toBe(false);
    expect(await f.authority.prepareVerifiedCompanyAdmission(member)).toEqual({ kind: "unavailable" });
    f.authority.close();
    expect(active.current()).toBe(false);
  });
});
