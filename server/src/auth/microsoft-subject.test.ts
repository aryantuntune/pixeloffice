import { beforeAll, describe, expect, it } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { MicrosoftOAuthProvider } from "./microsoft-oauth.provider";
import type { FetchLike } from "./oauth-provider";
import { createRolePolicy } from "./rbac";

const tenant = "11111111-1111-4111-8111-111111111111";
const clientId = "22222222-2222-4222-8222-222222222222";
const issuer = "https://login.microsoftonline.com/" + tenant + "/v2.0";
const base = { clientId, tenant, clientSecret: "synthetic", redirectBase: "https://office.example.invalid" };
const email = "admin@example.invalid";
const subject = "StableSubject";
const nonce = "sign-in-nonce";
let keys: JWTVerifyGetKey;
let sign: (claims?: Record<string, unknown>) => Promise<string>;

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  keys = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: "test" }] });
  sign = (overrides = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      aud: clientId, tid: tenant, sub: subject, iss: issuer, nonce, ver: "2.0",
      iat: now, exp: now + 600, ...overrides,
    }).setProtectedHeader({ alg: "RS256", kid: "test" }).sign(privateKey);
  };
});

function provider(token?: string, info: object = { sub: subject, email }, config = base) {
  const fake: FetchLike = async url => ({
    ok: true, status: 200, text: async () => "",
    json: async () => url.endsWith("/token") ? { access_token: "local", id_token: token } : info,
  });
  return new MicrosoftOAuthProvider({ ...config, warn: () => {} }, fake, keys);
}

describe("tenant-scoped Microsoft management identity", () => {
  const roles = createRolePolicy({ OFFICE_OWNER_IDS: "microsoft:" + subject, ADMIN_EMAILS: email });

  it("requires the exact UserInfo subject, tenant, app, issuer and login nonce", async () => {
    const adapter = provider(await sign());
    const url = new URL(adapter.authorizationUrl("signed", nonce));
    expect(url.searchParams.get("state")).toBe("signed");
    expect(url.searchParams.get("nonce")).toBe(nonce);
    const id = await adapter.exchangeCode("code", nonce);
    expect(roles.oauth("microsoft", id)).toEqual({ role: "superadmin", accountIdEligible: true });
    const hint = await provider(await sign(), { sub: subject, preferred_username: email }).exchangeCode("code", nonce);
    expect(createRolePolicy({ ADMIN_EMAILS: email }).oauth("microsoft", hint).role).toBe("member");
  });

  it.each([
    { sub: "stablesubject" }, { tid: clientId }, { iss: issuer + "/" }, { ver: "1.0" },
    { aud: tenant }, { aud: [clientId, tenant] }, { azp: tenant }, { nonce: "different" },
    { exp: 1 }, { exp: undefined }, { iat: 1 }, { iat: undefined }, { nonce: undefined },
  ])("rejects incompatible pinned claims %j", async claims => {
    await expect(provider(await sign(claims)).exchangeCode("code", nonce)).rejects.toThrow();
  });

  it("declines missing proof or a missing login nonce on a pinned subject", async () => {
    await expect(provider().exchangeCode("code", nonce)).rejects.toThrow();
    await expect(provider(await sign()).exchangeCode("code")).rejects.toThrow();
  });

  it.each(["common", "organizations", "consumers", "company.example.invalid"])(
    "keeps legacy member sign-in without named grant at %s", async authority => {
      const id = await provider(undefined, { sub: subject, email }, { ...base, tenant: authority }).exchangeCode("code", nonce);
      expect(id.subject).toBe(subject);
      expect(roles.oauth("microsoft", id)).toEqual({ role: "member", accountIdEligible: false });
    },
  );

  it("keeps the historical oid fallback and unpinned app ineligible even if listed", async () => {
    const legacy = await provider(undefined, { oid: subject, preferred_username: email }).exchangeCode("code", nonce);
    const unpinned = await provider(undefined, { sub: subject, email }, { ...base, clientId: "unknown" })
      .exchangeCode("code", nonce);
    for (const id of [legacy, unpinned]) {
      expect(id.subject).toBe(subject);
      expect(roles.oauth("microsoft", id)).toEqual({ role: "member", accountIdEligible: false });
    }
  });
});
