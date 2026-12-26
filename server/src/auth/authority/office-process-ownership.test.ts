import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { companyId } from "../company/identity";
import type { Role } from "../jwt.service";
import type { OfficeAccess, OfficeAuthorityRepository } from "./office-authority.repository";
import { OfficeAuthority, type VerifiedOfficeSession } from "./office-authority.service";
import type { RegistrationObservation } from "./office-registration-observation";
import { prepareOfficeProcessOwnership } from "./office-process-ownership";
import { createProcessOwnership } from "./office-process-ownership.internal";
import type { StrictOfficeRegistration } from "./strict-office-registration";
import type { BoundOfficeAuthorityStorage } from "./bound-office-authority-storage";

const issuer = "https://office.example.test";
const owner = companyId(issuer, "owner"), member = companyId(issuer, "member");
function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(yes => { resolve = yes; }), resolve };
}

function fixture() {
  let mono = 1000, wall = 100_000, local = true;
  const hooks: { clock?: () => void; role?: () => void } = {};
  const rows = new Map<string, OfficeAccess>();
  const repository = {
    read: vi.fn(async (subject: string) => rows.get(subject) ?? null),
    readMany: vi.fn(async (subjects: readonly string[]) => new Map(
      subjects.flatMap(subject => rows.has(subject) ? [[subject, rows.get(subject)!] as const] : []))),
    recordVerifiedAdmission: vi.fn(async (subject: string) => {
      if (!rows.has(subject)) rows.set(subject, { subject, revision: "1", enabled: true });
      return rows.get(subject)!;
    }),
    change: vi.fn<OfficeAuthorityRepository["change"]>(async ({ target, enabled }) => {
      const access = { subject: target, enabled, revision: "2" };
      rows.set(target, access);
      return { kind: "changed", access };
    }),
  } satisfies OfficeAuthorityRepository;
  const witness = {
    locallyOwned: () => local,
    observe: vi.fn(async (): Promise<RegistrationObservation> => "sole"),
    close: vi.fn(() => { local = false; }),
  };
  const registration = {
    witness, stop: vi.fn(witness.close), releaseNeverExposed: vi.fn(),
  } as unknown as StrictOfficeRegistration;
  const policy = { issuer, repository, roles: {
    company: (id: string): Role => { hooks.role?.(); return id === owner ? "superadmin" : "member"; },
  }, now: () => wall, monotonicNow: () => { hooks.clock?.(); return mono; } };
  // Inspect the actual private consumer in the test only. No production
  // callback or accessor returns this authority to a caller.
  const refresh = vi.spyOn(OfficeAuthority.prototype, "refresh");
  const process = createProcessOwnership(policy, registration);
  const lifecycle = process.lifecycle;
  const open = async () => {
    expect(await lifecycle.start()).toBe(true);
    return refresh.mock.contexts.at(-1) as OfficeAuthority;
  };
  return { policy, registration, repository, witness, hooks, process, lifecycle, open,
    mono: (value: number) => { mono = value; }, wall: (value: number) => { wall = value; } };
}

async function admit(authority: OfficeAuthority, subject: string): Promise<VerifiedOfficeSession> {
  const result = await authority.prepareVerifiedCompanyAdmission(subject);
  if (result.kind !== "admitted") throw Error("Expected a private synthetic admission");
  return { sub: subject, role: result.stamp.role, exp: 1000,
    officeRevision: result.stamp.officeRevision, officeLoginId: result.stamp.officeLoginId };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("private managed process lifetime", () => {
  it("does not accept a structurally matching binding and registration at the production entry", () => {
    const f = fixture();
    const structural: BoundOfficeAuthorityStorage = { repository: f.repository, close: vi.fn() };
    expect(() => prepareOfficeProcessOwnership(structural, f.registration)).toThrow(/storage is unavailable/);
    expect(f.witness.observe).not.toHaveBeenCalled();
  });

  it("is inert until start, coalesces concurrent opens and closes only its own timer and lifetime", async () => {
    const f = fixture(), other = setInterval(() => {}, 50_000);
    expect(Object.keys(f.lifecycle).sort()).toEqual(["close", "ready", "start"]);
    expect(Object.isFrozen(f.lifecycle)).toBe(true);
    expect(f.lifecycle.ready).toBe(false);
    expect(f.witness.observe).not.toHaveBeenCalled();
    const start = f.lifecycle.start();
    expect(f.lifecycle.start()).toBe(start);
    expect(await start).toBe(true);
    expect(await f.lifecycle.start()).toBe(true);
    expect(f.witness.observe).toHaveBeenCalledOnce();
    expect(f.repository.readMany.mock.calls).toEqual([[[]]]);
    expect(vi.getTimerCount()).toBe(2);
    expect(f.process.canRelease()).toBe(false);
    f.lifecycle.close(); f.lifecycle.close();
    expect(await f.lifecycle.start()).toBe(false);
    expect(f.registration.stop).toHaveBeenCalledOnce();
    expect(f.registration.releaseNeverExposed).not.toHaveBeenCalled();
    expect(f.process.canRelease()).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    clearInterval(other);
  });

  it("closing the synchronous reservation prevents even its first observation", async () => {
    const f = fixture();
    f.lifecycle.close();
    expect(await f.lifecycle.start()).toBe(false);
    expect(f.witness.observe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["lost", "busy", "unavailable"] as const)("first %s receipt permanently refuses startup", async receipt => {
    const f = fixture();
    f.witness.observe.mockResolvedValueOnce(receipt);
    expect(await f.lifecycle.start()).toBe(false);
    expect(await f.lifecycle.start()).toBe(false);
    expect(f.repository.readMany).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["observation", "bootstrap"] as const)("cannot revive a held %s after timeout or cancellation", async stage => {
    for (const cancel of [false, true]) {
      const f = fixture(), entered = deferred<void>(), held = deferred<void>();
      const pause = async () => { entered.resolve(); await held.promise; };
      if (stage === "observation") f.witness.observe.mockImplementationOnce(async () => { await pause(); return "sole"; });
      else f.repository.readMany.mockImplementationOnce(async () => { await pause(); return new Map(); });
      const started = f.lifecycle.start();
      await entered.promise;
      if (cancel) f.lifecycle.close(); else await vi.advanceTimersByTimeAsync(10_000);
      expect(await started).toBe(false);
      expect(f.process.canRelease()).toBe(false);
      held.resolve(); await vi.advanceTimersByTimeAsync(0);
      expect(f.lifecycle.ready).toBe(false);
      expect(f.process.canRelease()).toBe(true);
      expect(f.repository.readMany).toHaveBeenCalledTimes(stage === "bootstrap" ? 1 : 0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it.each(["observation", "bootstrap"] as const)("rejects a late %s even with withheld timer delivery", async stage => {
    const f = fixture();
    if (stage === "observation") f.witness.observe.mockImplementationOnce(async () => { f.mono(11_000); return "sole"; });
    else f.repository.readMany.mockImplementationOnce(async () => { f.mono(11_000); return new Map(); });
    expect(await f.lifecycle.start()).toBe(false);
    expect(f.repository.readMany).toHaveBeenCalledTimes(stage === "bootstrap" ? 1 : 0);
    expect(f.lifecycle.ready).toBe(false);
  });

  it("requires an actual successful empty authority read before first readiness", async () => {
    const f = fixture();
    f.repository.readMany.mockRejectedValueOnce(Error("synthetic unavailable"));
    expect(await f.lifecycle.start()).toBe(false);
    expect(f.lifecycle.ready).toBe(false);
    expect(f.repository.recordVerifiedAdmission).not.toHaveBeenCalled();
    expect(f.registration.stop).toHaveBeenCalledOnce();
  });

  it("runs one round across missed ticks and measures the next ceiling from attempt, never response", async () => {
    const f = fixture(), held = deferred<RegistrationObservation>();
    await f.open();
    f.witness.observe.mockReturnValueOnce(held.promise);
    f.mono(3500);
    await vi.advanceTimersByTimeAsync(9000);
    expect(f.witness.observe).toHaveBeenCalledTimes(2);
    f.mono(10_999); held.resolve("sole");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.witness.observe).toHaveBeenCalledTimes(2);
    expect(f.repository.readMany).toHaveBeenCalledTimes(2);
    f.mono(13_499); expect(f.lifecycle.ready).toBe(true);
    f.mono(13_500); expect(f.lifecycle.ready).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("an attempted renewal cannot bridge the prior proof deadline", async () => {
    const f = fixture(), held = deferred<RegistrationObservation>();
    await f.open();
    f.witness.observe.mockReturnValueOnce(held.promise);
    f.mono(9000); await vi.advanceTimersByTimeAsync(3000);
    f.mono(11_000); held.resolve("sole"); await vi.advanceTimersByTimeAsync(0);
    expect(f.lifecycle.ready).toBe(false);
    expect(f.repository.readMany).toHaveBeenCalledOnce();
  });

  it.each(["lost", "unavailable"] as const)("later %s proof retires even healthy leases", async receipt => {
    const f = fixture(), authority = await f.open();
    const retired = vi.fn();
    const auth = await authority.acquire(await admit(authority, member), retired);
    expect(auth.kind).toBe("authorized");
    f.witness.observe.mockResolvedValueOnce(receipt);
    await vi.advanceTimersByTimeAsync(3000);
    expect(retired).toHaveBeenCalledOnce();
    expect(f.lifecycle.ready).toBe(false);
    expect(await authority.refresh()).toBe(false);
    expect(f.repository.readMany).toHaveBeenCalledOnce();
  });

  it("busy gives no proof renewal even when admission, acquire, handoff and subject reads stay healthy", async () => {
    const f = fixture(), authority = await f.open();
    f.mono(8500); f.witness.observe.mockResolvedValueOnce("busy");
    await vi.advanceTimersByTimeAsync(3000);
    const session = await admit(authority, member);
    const auth = await authority.acquire(session);
    if (auth.kind !== "authorized") throw Error("Expected a lease");
    const checkpoint = auth.lease.captureOperation(10_000)!;
    const handoff = authority.captureVerifiedCompanyHandoff(member, 10_000)!;
    expect(await authority.refresh()).toBe(true);
    expect(checkpoint.current()).toBe(true);
    expect(authority.companyHandoffCurrent(handoff, member)).toBe(true);
    f.mono(11_000);
    expect(checkpoint.current()).toBe(false);
    expect(auth.lease.current()).toBe(false);
    expect(authority.companyHandoffCurrent(handoff, member)).toBe(false);
    expect(authority.captureVerifiedCompanyHandoff(member, 1000)).toBeNull();
    expect(await authority.acquire(session)).toEqual({ kind: "unavailable" });
    expect(await authority.prepareVerifiedCompanyAdmission(member)).toEqual({ kind: "unavailable" });
    expect(await authority.change(session, member, null, false)).toEqual({ kind: "unavailable" });
    expect(f.repository.change).not.toHaveBeenCalled();
    expect(f.repository.read).toHaveBeenCalledOnce();
    expect(f.repository.recordVerifiedAdmission).toHaveBeenCalledOnce();
  });

  it("a locally busy subject batch retains only earlier health even after fresh sole proof", async () => {
    const f = fixture(), authority = await f.open(), held = deferred<Map<string, OfficeAccess>>();
    f.repository.readMany.mockReturnValueOnce(held.promise);
    const pending = authority.refresh();
    f.mono(9000); await vi.advanceTimersByTimeAsync(3000);
    expect(f.witness.observe).toHaveBeenCalledTimes(2);
    expect(f.repository.readMany).toHaveBeenCalledTimes(2);
    expect(f.lifecycle.ready).toBe(true);
    f.mono(11_000);
    held.resolve(new Map());
    expect(await pending).toBe(false);
    expect(f.lifecycle.ready).toBe(false);
    expect(await authority.refresh()).toBe(false);
  });

  it.each(["unchanged", "changed", "pending"] as const)(
    "keeps the interval after a successful scheduled empty read superseded by a local %s change", async stage => {
      const f = fixture(), authority = await f.open();
      const actor = await admit(authority, owner);
      await admit(authority, member);
      const batch = deferred<Map<string, OfficeAccess>>(), resume = deferred<void>();
      f.repository.readMany.mockReturnValueOnce(batch.promise);
      f.mono(4000); await vi.advanceTimersByTimeAsync(3000);
      expect(f.repository.readMany.mock.calls).toEqual([[[]], [[]]]);
      if (stage === "unchanged") {
        f.repository.change.mockResolvedValueOnce({ kind: "unchanged", access: { subject: member, enabled: true, revision: "1" } });
      } else if (stage === "pending") {
        const change = f.repository.change.getMockImplementation()!;
        f.repository.change.mockImplementationOnce(async input => { await resume.promise; return change(input); });
      }
      const changing = authority.change(actor, member, "1", stage === "unchanged");
      try {
        if (stage !== "pending") expect((await changing).kind).toBe(stage);
        batch.resolve(new Map()); await vi.advanceTimersByTimeAsync(0);
        expect(f.lifecycle.ready).toBe(true);
        expect(f.registration.stop).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(1);
        resume.resolve();
        expect((await changing).kind).toBe(stage === "unchanged" ? "unchanged" : "changed");
        f.mono(7000); await vi.advanceTimersByTimeAsync(3000);
        expect(f.witness.observe).toHaveBeenCalledTimes(3);
        expect(f.repository.readMany).toHaveBeenCalledTimes(3);
        expect(f.lifecycle.ready).toBe(true);
      } finally { resume.resolve(); await changing; f.lifecycle.close(); }
    });

  it("a superseded positive read cannot renew an unrelated lease", async () => {
    const f = fixture(), authority = await f.open();
    const actor = await admit(authority, owner), auth = await authority.acquire(actor);
    if (auth.kind !== "authorized") throw Error("Expected an active lease");
    await admit(authority, member);
    const batch = deferred<Map<string, OfficeAccess>>();
    f.repository.readMany.mockReturnValueOnce(batch.promise);
    f.mono(4000); await vi.advanceTimersByTimeAsync(3000);
    expect((await authority.change(actor, member, "1", false)).kind).toBe("changed");
    f.mono(9000);
    batch.resolve(new Map([[owner, { subject: owner, enabled: true, revision: "1" }]]));
    await vi.advanceTimersByTimeAsync(0);
    expect(auth.lease.current()).toBe(true);
    f.mono(11_000);
    expect(auth.lease.current()).toBe(false);
    expect(f.lifecycle.ready).toBe(true); // the confirmed change independently proved health at 4000
    f.lifecycle.close();
  });

  it.each(["read", "role", "retirement"] as const)("retains only prior health when a change starts during %s", async stage => {
    const f = fixture(), authority = await f.open(), actor = await admit(authority, owner);
    let changing: ReturnType<OfficeAuthority["change"]> | undefined;
    const begin = () => { f.hooks.role = undefined; changing = authority.change(actor, member, "1", false); };
    const auth = await authority.acquire(await admit(authority, member), stage === "retirement" ? begin : undefined);
    expect(auth.kind).toBe("authorized");
    const batch = deferred<Map<string, OfficeAccess>>(), resume = deferred<void>();
    const change = f.repository.change.getMockImplementation()!;
    f.repository.change.mockImplementationOnce(async input => { await resume.promise; return change(input); });
    f.repository.readMany.mockReturnValueOnce(batch.promise);
    f.mono(4000); await vi.advanceTimersByTimeAsync(3000);
    if (stage === "read") begin();
    if (stage === "role") f.hooks.role = begin;
    batch.resolve(stage === "retirement" ? new Map() : new Map([[member, { subject: member, enabled: true, revision: "1" }]]));
    await vi.advanceTimersByTimeAsync(0);
    try {
      expect(f.repository.change).toHaveBeenCalledOnce();
      f.mono(10_999); expect(f.lifecycle.ready).toBe(true);
      f.mono(11_000); expect(f.lifecycle.ready).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally { resume.resolve(); await changing; f.lifecycle.close(); }
  });

  it.each(["rejected", "malformed"] as const)("a %s obsolete subject result still retires the process", async fault => {
    const f = fixture(), authority = await f.open(), actor = await admit(authority, owner);
    await admit(authority, member);
    const resume = deferred<void>();
    f.repository.readMany.mockImplementationOnce(async () => {
      await resume.promise;
      if (fault === "rejected") throw Error("synthetic storage failure");
      return new Map([[member, { subject: member, revision: "1", enabled: true }]]); // unexpected in an empty batch
    });
    f.mono(4000); await vi.advanceTimersByTimeAsync(3000);
    expect((await authority.change(actor, member, "1", false)).kind).toBe("changed");
    resume.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(f.lifecycle.ready).toBe(false);
    expect(f.registration.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a managed subject failure terminates while ordinary authority can recover", async () => {
    const f = fixture(), authority = await f.open(), ordinary = new OfficeAuthority(f.policy);
    f.repository.readMany.mockRejectedValueOnce(Error("synthetic unavailable"));
    expect(await authority.refresh()).toBe(false);
    expect(await authority.refresh()).toBe(false);
    expect(f.lifecycle.ready).toBe(false);
    f.repository.readMany.mockRejectedValueOnce(Error("synthetic unavailable"));
    expect(await ordinary.refresh()).toBe(false);
    expect(await ordinary.refresh()).toBe(true);
  });

  it.each(["backwards", "invalid", "clock-close", "reentered"] as const)("retires synchronously on %s clock", async fault => {
    const f = fixture();
    await f.open();
    if (fault === "backwards") f.mono(999);
    if (fault === "invalid") f.wall(NaN);
    if (fault === "clock-close") f.hooks.clock = () => f.lifecycle.close();
    if (fault === "reentered") f.hooks.clock = () => { void f.lifecycle.ready; };
    expect(f.lifecycle.ready).toBe(false);
    expect(await f.lifecycle.start()).toBe(false);
    expect(f.registration.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["prepare", "acquire", "lease", "operation"] as const)("rechecks retirement after the final %s role callback", async stage => {
    const f = fixture(), authority = await f.open();
    const session = await admit(authority, member);
    const auth = await authority.acquire(session);
    if (auth.kind !== "authorized") throw Error("Expected a lease");
    if (stage === "prepare" || stage === "acquire") auth.lease.release();
    let count = 0;
    f.hooks.role = () => {
      // acquire checks the session once before the read and once after.
      if (++count === (stage === "acquire" ? 2 : 1)) f.lifecycle.close();
    };
    if (stage === "prepare") expect(await authority.prepareVerifiedCompanyAdmission(member)).toEqual({ kind: "unavailable" });
    else if (stage === "acquire") expect(await authority.acquire(session)).toEqual({ kind: "unavailable" });
    else if (stage === "lease") expect(auth.lease.current()).toBe(false);
    else expect(auth.lease.captureOperation(1000)).toBeNull();
    expect(f.lifecycle.ready).toBe(false);
    expect(f.process.canRelease()).toBe(stage !== "prepare");
  });

  it("a clock callback cannot resurrect a discarded handoff or a released operation", async () => {
    const f = fixture(), authority = await f.open();
    const handoff = authority.captureVerifiedCompanyHandoff(member, 3000)!;
    f.hooks.clock = () => { f.hooks.clock = undefined; authority.discardCompanyHandoff(handoff); };
    expect(authority.companyHandoffCurrent(handoff, member)).toBe(false);
    const auth = await authority.acquire(await admit(authority, member));
    if (auth.kind !== "authorized") throw Error("Expected a lease");
    const operation = auth.lease.captureOperation(3000)!;
    f.hooks.clock = () => { f.hooks.clock = undefined; operation.release(); };
    expect(operation.current()).toBe(false);
    expect(auth.lease.current()).toBe(true);
    f.lifecycle.close();
  });

  it("a reentrant lease callback cannot authorize cleanup during retirement", async () => {
    const f = fixture(), authority = await f.open();
    const checks: boolean[] = [];
    await authority.acquire(await admit(authority, member), () => { checks.push(f.process.canRelease()); });
    f.lifecycle.close();
    expect(checks).toEqual([false]);
    expect(f.process.canRelease()).toBe(true);
  });

  it("cannot acknowledge a change if a synchronous retirement callback closes ownership", async () => {
    const f = fixture(), authority = await f.open();
    const actor = await admit(authority, owner), session = await admit(authority, member);
    const auth = await authority.acquire(session, f.lifecycle.close);
    expect(auth.kind).toBe("authorized");
    expect(await authority.change(actor, member, "1", false)).toEqual({ kind: "unavailable" });
    expect(f.repository.change).toHaveBeenCalledOnce();
    expect(f.lifecycle.ready).toBe(false);
    expect(f.process.canRelease()).toBe(false);
  });
});
