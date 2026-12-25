import { describe, expect, it, vi } from "vitest";
import { buildAuthConfig } from "../auth-config";
import { InMemoryUserRepository, type StoredUser } from "../../repositories/user.repository";
import { companyId } from "./identity";
import { companyPolicy } from "./registration";
import { CompanySignIn, companyLifetime } from "./sign-in.service";
import type { CompanyMember, CompanyProvider } from "./provider";
import { OfficeAuthority } from "../authority/office-authority.service";
import type { AuthorityChange, AuthorityChangeResult, OfficeAccess, OfficeAuthorityRepository } from "../authority/office-authority.repository";

const issuer = "https://company.example.test";
const member = { id: companyId(issuer, "Sub"), name: "New member", email: "alias@example.test" };
function fixture(capacity = 2, authority?: OfficeAuthority) {
  const env = {
    OIDC_ENABLED: "true", OIDC_ISSUER: issuer, OIDC_ALLOWED_SUBJECTS: '["Sub"]',
    OIDC_CLIENT_ID: "office", OIDC_CLIENT_SECRET: "example", OAUTH_REDIRECT_BASE: "https://office.example.test",
    JWT_SECRET: "office-test", ADMIN_EMAILS: member.email,
  };
  const registration = companyPolicy(env).registration!;
  const auth = buildAuthConfig(env);
  const users = new InMemoryUserRepository();
  const redeem = vi.fn<() => Promise<CompanyMember | null>>().mockResolvedValue(member);
  const provider = { offer: vi.fn<CompanyProvider["offer"]>().mockResolvedValue({ authorizationUrl: issuer, redeem }) };
  let time = 0;
  const service = new CompanySignIn({ registration, auth, users, provider, authority }, () => time, capacity);
  async function start() {
    const attempt = await service.start();
    if (!attempt) throw new Error("test sign-in unavailable");
    const { state, browser, proof } = attempt;
    const callback = () => service.callback(state, browser, { code: "one" });
    const exchange = async () => {
      const result = await callback();
      if (!result || !("ticket" in result)) throw new Error("no handoff");
      return result.ticket;
    };
    const rawFinish = (ticket: string) => service.finish(state, browser, proof, ticket);
    const finish = async (ticket: string): Promise<{ consumed: false } | {
      consumed: true; session: { token: string; name: string; department: StoredUser["department"] } | null;
    }> => {
      const result = await rawFinish(ticket);
      if (result.consumed && "deliver" in result) {
        let session: { token: string; name: string; department: StoredUser["department"] } | null = null;
        result.deliver(value => { session = value; });
        return { consumed: true, session };
      }
      return result;
    };
    return { ...attempt, callback, exchange, cancel: () => service.cancel(state, browser, proof), rawFinish, finish };
  }
  return { service, users, auth, start, redeem, provider, advance: (ms: number) => { time += ms; } };
}

describe("one-use company transactions", () => {
  it("keeps simultaneous tabs separate and creates a profile only after a verified finish", async () => {
    const f = fixture();
    const [a, b] = await Promise.all([f.start(), f.start()]);
    expect(new Set([a.proof, a.state, a.browser, b.proof, b.state, b.browser]).size).toBe(6);
    expect(await f.service.callback(a.state, b.browser, "denied")).toBeNull();
    expect(f.service.cancel(a.state, a.browser, b.proof)).toBe("unavailable");
    expect(f.redeem).not.toHaveBeenCalled();
    const [ticket, duplicate] = await Promise.all([a.exchange(), a.callback()]);
    expect(duplicate).toBeNull();
    const second = await b.exchange();
    expect(await f.service.finish(a.state, b.browser, a.proof, ticket)).toEqual({ consumed: false });
    expect(await f.service.finish(a.state, a.browser, b.proof, ticket)).toEqual({ consumed: false });
    expect(await a.finish(second)).toEqual({ consumed: false });
    expect(await f.users.all()).toEqual([]);
    const [ok, replay] = await Promise.all([a.finish(ticket), a.finish(ticket)]);
    expect(replay).toEqual({ consumed: false });
    expect(ok).toMatchObject({ consumed: true, session: { name: member.name, department: "Engineering" } });
    if (!ok.consumed || !ok.session) throw new Error("missing session");
    expect(f.auth.jwt.verify(ok.session.token)).toMatchObject({ sub: member.id, role: "member", accountIdEligible: true });
    expect(await a.finish(ticket)).toEqual({ consumed: false });
    expect(await b.finish(second)).toMatchObject({ consumed: true, session: { name: member.name } });
    expect(await f.users.all()).toHaveLength(1);
    expect(f.redeem).toHaveBeenCalledTimes(2);
  });

  it("does not let an obsolete callback restore an invitation address", async () => {
    const f = fixture();
    const a = await f.start(), b = await f.start();
    const older = await a.exchange();
    f.redeem.mockResolvedValueOnce({ ...member, email: null });
    expect(await b.finish(await b.exchange())).toMatchObject({ consumed: true, session: { name: member.name } });
    expect(await a.finish(older)).toEqual({ consumed: true, session: null });
    expect((await f.users.findById(member.id))?.email).toBeUndefined();
  });

  it("reserves capacity before discovery, releases failed attempts and refuses old receipts after restart", async () => {
    const f = fixture(1);
    f.provider.offer.mockRejectedValueOnce(new Error("offline"));
    const first = f.service.start();
    expect(await f.service.start()).toBeNull();
    expect(await first).toBeNull();
    expect(f.provider.offer).toHaveBeenCalledOnce();
    const a = await f.start();
    expect(await fixture().service.callback(a.state, a.browser, { code: "one" })).toBeNull();
    f.advance(companyLifetime);
    expect(await a.callback()).toBeNull();
    const b = await f.start();
    const ticket = await b.exchange();
    expect(await fixture().service.finish(b.state, b.browser, b.proof, ticket)).toEqual({ consumed: false });
    f.advance(30_000);
    expect(await b.finish(ticket)).toEqual({ consumed: false });
    expect(await f.users.all()).toEqual([]);
    expect(await f.service.start()).toBeTruthy();
  });

  it.each(["invalid", "denied"] as const)("consumes an owned %s response without exchange", async error => {
    const f = fixture();
    const a = await f.start();
    expect(await f.service.callback(a.state, a.browser, error)).toHaveProperty("error");
    expect(await a.callback()).toBeNull();
    expect(f.redeem).not.toHaveBeenCalled();
  });

  it.each(["cancel", "expire", "disabled"] as const)("stops after %s during provider exchange", async reason => {
    const f = fixture();
    const a = await f.start();
    f.redeem.mockImplementationOnce(async () => {
      if (reason === "expire") f.advance(companyLifetime);
      if (reason === "cancel") expect(a.cancel()).toBe("canceled");
      if (reason === "disabled") f.auth.authRequired = false;
      return member;
    });
    expect(await a.callback()).toHaveProperty("error");
    expect(await a.callback()).toBeNull();
    expect(await f.users.all()).toEqual([]);
  });

  it("prevents identity writes before an authorized finish, including after cancellation or admission loss", async () => {
    const f = fixture();
    const a = await f.start(), b = await f.start();
    const [ticket, second] = await Promise.all([a.exchange(), b.exchange()]);
    expect(b.cancel()).toBe("canceled");
    expect(await b.finish(second)).toEqual({ consumed: false });
    f.auth.authRequired = false;
    expect(await a.finish(ticket)).toEqual({ consumed: false });
    expect(await f.users.all()).toEqual([]);
  });

  it.each([
    ["cancel", true], ["expire", true], ["cancel", false], ["expire", false],
  ] as const)("reports the handoff honestly and suppresses the session on %s (write commits: %s)", async (action, commits) => {
    const f = fixture(1);
    // Seed an existing invitation destination; this login explicitly retires it.
    const first = await f.start();
    expect(await first.finish(await first.exchange())).toMatchObject({ consumed: true, session: { name: member.name } });
    const sign = vi.spyOn(f.auth.jwt, "sign");
    f.redeem.mockResolvedValueOnce({ ...member, email: null });
    const a = await f.start(), ticket = await a.exchange();
    const persist = f.users.saveIdentity.bind(f.users);
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const save = vi.spyOn(f.users, "saveIdentity").mockImplementationOnce(async (profile, address) => {
      await gate;
      if (!commits) throw new Error("synthetic storage failure");
      return persist(profile, address);
    });
    const finishing = a.finish(ticket);
    expect(save).toHaveBeenCalledOnce();
    if (action === "cancel") expect(a.cancel()).toBe("finalizing");
    else f.advance(30_000);
    const fresh = await f.start(); // a blocked storage operation no longer reserves a slot
    expect(await a.finish(ticket)).toEqual({ consumed: false });
    resume();
    expect(await finishing).toEqual({ consumed: true, session: null });
    expect((await f.users.findById(member.id))?.email).toBe(commits ? undefined : member.email);
    expect(sign).not.toHaveBeenCalled();
    expect(fresh.cancel()).toBe("canceled");
  });

  it("fails closed for a legacy store, an invalid member and unavailable identity storage", async () => {
    const f = fixture();
    const a = await f.start();
    f.redeem.mockResolvedValueOnce({ ...member, id: "google:old" });
    expect(await a.callback()).toHaveProperty("error");
    vi.spyOn(f.users, "beginSignIn").mockRejectedValueOnce(new Error("fixture"));
    expect(await (await f.start()).callback()).toHaveProperty("error");
    Object.defineProperty(f.users, "supportsIndependentIdentities", { value: false });
    expect(f.service.status()).toEqual({ enabled: false });
    expect(await f.service.start()).toBeNull();
    expect(await f.users.all()).toEqual([]);
  });
});


async function durableFixture() {
  const rows = new Map<string, OfficeAccess>();
  const owner = companyId(issuer, "Owner");
  const peer = companyId(issuer, "Peer");
  let next = 0n, time = Date.now(), mono = 0;
  const put = (subject: string, enabled: boolean) => {
    const row = { subject, enabled, revision: String(++next) };
    rows.set(subject, row);
    return row;
  };
  const repository = {
    read: vi.fn(async (subject: string) => rows.get(subject) ?? null),
    readMany: vi.fn(async (subjects: readonly string[]) => new Map(
      subjects.flatMap(subject => { const row = rows.get(subject); return row ? [[subject, row] as const] : []; }),
    )),
    recordVerifiedAdmission: vi.fn(async (subject: string) => rows.get(subject) ?? put(subject, true)),
    change: vi.fn(async (request: AuthorityChange): Promise<AuthorityChangeResult> => {
      const actor = rows.get(request.actor.subject), current = rows.get(request.target) ?? null;
      if (request.actor.subject !== owner || !actor?.enabled || actor.revision !== request.actor.revision ||
          request.actor.expiresAt <= time || request.actor.expiresMono <= mono || request.target === owner) {
        return { kind: "forbidden" };
      }
      if ((current?.revision ?? null) !== request.expectedRevision || (!current && request.enabled)) {
        return { kind: "conflict", current };
      }
      if (current?.enabled === request.enabled) return { kind: "unchanged", access: current };
      return { kind: "changed", access: put(request.target, request.enabled) };
    }),
  } satisfies OfficeAuthorityRepository;
  const authority = new OfficeAuthority({ repository, issuer, roles: { company: id => id === owner ? "superadmin" : "member" },
    now: () => time, monotonicNow: () => mono, maxLeases: 1 });
  const f = fixture(2, authority);
  expect(await authority.refresh()).toBe(true);
  async function ownerSession() {
    const result = await authority.prepareVerifiedCompanyAdmission(owner);
    if (result.kind !== "admitted") throw Error("synthetic owner unavailable");
    return { sub: owner, role: result.stamp.role, officeRevision: result.stamp.officeRevision,
      officeLoginId: result.stamp.officeLoginId, exp: Math.floor(time / 1000) + 3600 };
  }
  return { ...f, authority, repository, rows, put, ownerSession, peer,
    advanceAuthority: (ms: number) => { time += ms; mono += ms; } };
}

describe("optional durable company handoff seam (synthetic provider/storage)", () => {
  it("creates a private exact-revision login only at verified one-use finish and releases the provisional lease", async () => {
    const f = await durableFixture(), a = await f.start();
    const ticket = await a.exchange();
    expect(f.repository.recordVerifiedAdmission).not.toHaveBeenCalled();
    expect(await f.users.all()).toEqual([]);
    const result = await a.finish(ticket);
    if (!result.consumed || !result.session) throw Error("missing office session");
    expect(Object.keys(result.session).sort()).toEqual(["department", "name", "token"]);
    const verified = f.auth.jwt.verify(result.session.token);
    expect(verified).toMatchObject({ sub: member.id, role: "member",
      officeRevision: f.rows.get(member.id)?.revision, officeLoginId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(await a.finish(ticket)).toEqual({ consumed: false });
    const check = await f.authority.acquire(verified);
    if (check.kind !== "authorized") throw Error("the provisional lease was not released");
    check.lease.release();

    const b = await f.start(), next = await b.finish(await b.exchange());
    if (!next.consumed || !next.session) throw Error("missing second login");
    const second = f.auth.jwt.verify(next.session.token);
    expect(second.officeRevision).toBe(verified.officeRevision);
    expect(second.officeLoginId).not.toBe(verified.officeLoginId);
  });

  it("denies a blocked subject or another issuer before touching profiles or signing", async () => {
    const f = await durableFixture(), a = await f.start(), ticket = await a.exchange();
    f.put(member.id, false);
    const save = vi.spyOn(f.users, "saveIdentity"), sign = vi.spyOn(f.auth.jwt, "sign");
    expect(await a.finish(ticket)).toEqual({ consumed: true, session: null });
    const b = await f.start();
    f.redeem.mockResolvedValueOnce({ ...member, id: companyId("https://foreign.example.test", "Sub") });
    expect(await b.callback()).toEqual({ error: "unavailable" });
    expect(save).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(await f.users.all()).toEqual([]);
  });

  it.each(["target-toggle", "unrelated", "outage", "health-gap"] as const)(
    "rejects a verified but unconsumed callback after a %s authority change without enrollment or minting", async event => {
    const f = await durableFixture(), boss = await f.ownerSession();
    const original = f.put(member.id, true), peer = f.put(f.peer, true);
    const a = await f.start(), ticket = await a.exchange();
    const prepared = f.repository.recordVerifiedAdmission.mock.calls.length;
    if (event === "target-toggle") {
      const disabled = await f.authority.change(boss, member.id, original.revision, false);
      if (disabled.kind !== "changed") throw Error("test disable failed");
      expect((await f.authority.change(boss, member.id, disabled.access.revision, true)).kind).toBe("changed");
    } else if (event === "unrelated") {
      expect((await f.authority.change(boss, f.peer, peer.revision, false)).kind).toBe("changed");
    } else if (event === "outage") {
      f.repository.readMany.mockRejectedValueOnce(Error("synthetic outage"));
      expect(await f.authority.refresh()).toBe(false);
      expect(await f.authority.refresh()).toBe(true);
    } else {
      f.advanceAuthority(10_000); // a skipped refresh left a health gap
      expect(await f.authority.refresh()).toBe(true);
    }
    const save = vi.spyOn(f.users, "saveIdentity"), sign = vi.spyOn(f.auth.jwt, "sign");
    expect(await a.finish(ticket)).toEqual({ consumed: true, session: null });
    expect(save).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(f.repository.recordVerifiedAdmission).toHaveBeenCalledTimes(prepared);
    const b = await f.start(), fresh = await b.finish(await b.exchange());
    if (!fresh.consumed || !fresh.session) throw Error("fresh verified receipt rejected");
    expect(f.auth.jwt.verify(fresh.session.token).officeRevision).toBe(f.rows.get(member.id)?.revision);
  });

  it("does not mint a usable fresh generation from an older handoff after disable and re-enable during identity save", async () => {
    const f = await durableFixture(), boss = await f.ownerSession(), a = await f.start(), ticket = await a.exchange();
    const persist = f.users.saveIdentity.bind(f.users);
    let started!: () => void, resume!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(f.users, "saveIdentity").mockImplementationOnce(async (profile, address) => {
      started(); await gate; return persist(profile, address);
    });
    const pending = a.finish(ticket);
    await writing;
    const original = f.rows.get(member.id)!;
    const disabled = await f.authority.change(boss, member.id, original.revision, false);
    if (disabled.kind !== "changed") throw Error("disable failed");
    const enabled = await f.authority.change(boss, member.id, disabled.access.revision, true);
    if (enabled.kind !== "changed") throw Error("reenable failed");
    resume();
    expect(await pending).toEqual({ consumed: true, session: null });
    expect(f.repository.recordVerifiedAdmission.mock.calls.filter(([id]) => id === member.id)).toHaveLength(1);
    expect(await f.users.findById(member.id)).toBeTruthy(); // accepted profile write cannot be uncommitted
    const b = await f.start(), latest = await b.finish(await b.exchange());
    if (!latest.consumed || !latest.session) throw Error("new verified login rejected");
    const claims = f.auth.jwt.verify(latest.session.token);
    expect(claims.officeRevision).toBe(enabled.access.revision);
    expect(claims.officeRevision).not.toBe(original.revision);
  });

  it.each(["cancel", "expire"] as const)("suppresses and releases provisional authorization on %s during final durable read", async event => {
    const f = await durableFixture(), a = await f.start(), ticket = await a.exchange();
    let started!: () => void, resume!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    f.repository.read.mockImplementationOnce(async subject => {
      started(); await gate; return f.rows.get(subject) ?? null;
    });
    const sign = vi.spyOn(f.auth.jwt, "sign");
    const pending = a.finish(ticket);
    await reading;
    if (event === "cancel") expect(a.cancel()).toBe("finalizing");
    else f.advance(30_000);
    resume();
    expect(await pending).toEqual({ consumed: true, session: null });
    const issuedOnlyInternally = sign.mock.results[0].value as string;
    const check = await f.authority.acquire(f.auth.jwt.verify(issuedOnlyInternally));
    if (check.kind !== "authorized") throw Error("provisional lease leaked");
    check.lease.release();
  });

  it("does not expose a token before synchronous delivery and allows only one serialization even on reentry", async () => {
    const f = await durableFixture(), a = await f.start();
    const result = await a.rawFinish(await a.exchange());
    if (!result.consumed || !("deliver" in result)) throw Error("missing guarded delivery");
    expect(result.session).toBeNull();
    expect(JSON.stringify(result)).not.toContain("token");
    const serialized = vi.fn();
    expect(result.deliver(value => {
      serialized(value);
      expect(result.deliver(serialized)).toBe(false);
    })).toBe(true);
    expect(result.deliver(serialized)).toBe(false);
    expect(serialized).toHaveBeenCalledOnce();
    const check = await f.authority.acquire(f.auth.jwt.verify(serialized.mock.calls[0][0].token));
    if (check.kind !== "authorized") throw Error("delivery lease not released");
    check.lease.release();
  });

  it.each(["cancel", "expire", "unrelated-change"] as const)(
    "rejects delivery after intervening %s and releases the provisional lease", async action => {
    const f = await durableFixture(), boss = await f.ownerSession(), a = await f.start();
    const peer = f.put(f.peer, true), sign = vi.spyOn(f.auth.jwt, "sign");
    const result = await a.rawFinish(await a.exchange());
    if (!result.consumed || !("deliver" in result)) throw Error("missing guarded delivery");
    if (action === "cancel") expect(a.cancel()).toBe("finalizing");
    else if (action === "expire") f.advance(30_000);
    else expect((await f.authority.change(boss, f.peer, peer.revision, false)).kind).toBe("changed");
    const serialized = vi.fn();
    expect(result.deliver(serialized)).toBe(false);
    expect(serialized).not.toHaveBeenCalled();
    const check = await f.authority.acquire(f.auth.jwt.verify(sign.mock.results[0].value as string));
    if (check.kind !== "authorized") throw Error("delivery lease leaked");
    check.lease.release();
  });

  it("discards a one-use delivery and releases its lease if the trusted serializer throws", async () => {
    const f = await durableFixture(), a = await f.start(), sign = vi.spyOn(f.auth.jwt, "sign");
    const result = await a.rawFinish(await a.exchange());
    if (!result.consumed || !("deliver" in result)) throw Error("missing guarded delivery");
    expect(() => result.deliver(() => { throw Error("synthetic serializer error"); })).toThrow(/synthetic/);
    expect(result.deliver(vi.fn())).toBe(false);
    const check = await f.authority.acquire(f.auth.jwt.verify(sign.mock.results[0].value as string));
    if (check.kind !== "authorized") throw Error("serializer error leaked lease");
    check.lease.release();
  });

  it("retires an abandoned guarded delivery at the handoff timer even if no serializer is called", async () => {
    vi.useFakeTimers();
    try {
      const f = await durableFixture(), a = await f.start(), sign = vi.spyOn(f.auth.jwt, "sign");
      const result = await a.rawFinish(await a.exchange());
      if (!result.consumed || !("deliver" in result)) throw Error("missing guarded delivery");
      vi.advanceTimersByTime(30_000);
      const check = await f.authority.acquire(f.auth.jwt.verify(sign.mock.results[0].value as string));
      if (check.kind !== "authorized") throw Error("abandoned delivery lease leaked");
      check.lease.release();
      expect(result.deliver(vi.fn())).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("never contacts the provider or offers legacy authority fallback when the optional authority is unavailable", async () => {
    const f = await durableFixture();
    f.authority.close();
    expect(f.service.status()).toEqual({ enabled: false });
    expect(await f.service.start()).toBeNull();
    expect(f.provider.offer).not.toHaveBeenCalled();
  });
});
