import { describe, expect, it, vi } from "vitest";
import { buildAuthConfig } from "../auth-config";
import { InMemoryUserRepository } from "../../repositories/user.repository";
import { companyId } from "./identity";
import { companyPolicy } from "./registration";
import { CompanySignIn, companyLifetime } from "./sign-in.service";
import type { CompanyMember, CompanyProvider } from "./provider";

const issuer = "https://company.example.test";
const member = { id: companyId(issuer, "Sub"), name: "New member", email: "alias@example.test" };
function fixture(capacity = 2) {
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
  const service = new CompanySignIn({ registration, auth, users, provider }, () => time, capacity);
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
    return { ...attempt, callback, exchange, cancel: () => service.cancel(state, browser, proof),
      finish: (ticket: string) => service.finish(state, browser, proof, ticket) };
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
