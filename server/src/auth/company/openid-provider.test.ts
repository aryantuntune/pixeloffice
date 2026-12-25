import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CustomFetch } from "openid-client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { companyId } from "./identity";
import { OpenIdCompanyProvider } from "./openid-provider";
import { companyPolicy } from "./registration";

const issuer = "https://id.example.test/crew";
const redirect = "https://office.example.test/api/auth/company/callback";
const metadata = {
  issuer, authorization_endpoint: issuer + "/auth", token_endpoint: issuer + "/token",
  jwks_uri: issuer + "/keys", response_types_supported: ["code"], response_modes_supported: ["form_post"],
  id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["client_secret_basic"],
};
const discovery = issuer + "/.well-known/openid-configuration";
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
beforeAll(async () => { keys = await generateKeyPair("RS256"); });

function setup(domains: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const reg = companyPolicy({
    OIDC_ENABLED: "true", OIDC_ISSUER: issuer, OIDC_CLIENT_ID: "office",
    OIDC_CLIENT_SECRET: "private", OAUTH_REDIRECT_BASE: "https://office.example.test",
    OIDC_REQUIRED_ASSIGNMENT: "staff", ...env,
  }).registration!;
  const now = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = {
    iss: issuer, sub: "Subject,1", aud: "office", azp: "office", iat: now, exp: now + 300,
    pixeloffice_access: "staff", email: "Member@example.test", email_verified: true, name: " Member ",
  };
  let time = now * 1000;
  const document: Record<string, unknown> = { ...metadata };
  const transport = vi.fn<CustomFetch>(async url => {
    if (url === discovery) return Response.json(document);
    if (url === document.jwks_uri) return Response.json({ keys: [await exportJWK(keys.publicKey)] });
    if (url !== document.token_endpoint) throw new Error("Unexpected request");
    const id_token = await new SignJWT(claims).setProtectedHeader({ alg: "RS256" }).sign(keys.privateKey);
    return Response.json({ token_type: "Bearer", access_token: "provider-only", id_token });
  });
  const provider = new OpenIdCompanyProvider(reg, new Set(domains), transport, () => time);
  const begin = async () => {
    const offer = await provider.offer("specific-request");
    if (!offer) throw new Error("Offer unavailable");
    const url = new URL(offer.authorizationUrl);
    claims.nonce = url.searchParams.get("nonce");
    return { url, offer };
  };
  return { transport, document, provider, begin, claims, now, advance: () => { time += 301_000; } };
}

describe("OpenID Connect company sign-in", () => {
  it("uses code, PKCE, nonce, form POST, and signed claims only", async () => {
    const f = setup(["example.test"]);
    expect(f.transport).not.toHaveBeenCalled();
    const { url, offer } = await f.begin();
    expect(url.origin + url.pathname).toBe(metadata.authorization_endpoint);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: "office", redirect_uri: redirect, response_type: "code", response_mode: "form_post",
      state: "specific-request", code_challenge_method: "S256", scope: "openid email profile",
    });
    expect(url.href).not.toMatch(/private|Member|Subject|code_verifier/);
    expect(url.searchParams.get("nonce")?.length).toBeGreaterThan(30);
    expect(url.searchParams.get("code_challenge")?.length).toBeGreaterThan(30);
    const member = await offer.redeem("one-use", issuer);
    expect(member).toEqual({ id: companyId(issuer, "Subject,1"), name: "Member", email: "Member@example.test" });
    expect(f.transport.mock.calls.map(([url, options]) => [url, options.method, options.redirect])).toEqual([
      [discovery, "GET", "manual"], [metadata.token_endpoint, "POST", "manual"], [metadata.jwks_uri, "GET", "manual"],
    ]);
    const request = f.transport.mock.calls[1][1];
    expect(request.headers.authorization).toMatch(/^Basic /);
    expect(Object.fromEntries(request.body as URLSearchParams)).toMatchObject({
      code_verifier: expect.any(String), code: "one-use", redirect_uri: redirect, grant_type: "authorization_code",
    });
  });

  it("requires signature verification even after a successful HTTPS code exchange", async () => {
    const f = setup();
    const { offer } = await f.begin();
    const other = await generateKeyPair("RS256");
    const normal = f.transport.getMockImplementation()!;
    f.transport.mockImplementation(async (url, options) =>
      url === metadata.jwks_uri ? Response.json({ keys: [await exportJWK(other.publicKey)] }) : normal(url, options));
    expect(await offer.redeem("code")).toBeNull();
    expect(f.transport.mock.calls.at(-1)?.[0]).toBe(metadata.jwks_uri);
  });

  it.each([
    { iss: "https://other.example.test" }, { aud: "other" }, { aud: ["office", "other"] },
    { azp: "other" }, { sub: "" }, { sub: "a".repeat(256) }, { nonce: "other" },
    { pixeloffice_access: "no" }, { pixeloffice_access: ["staff"] }, { pixeloffice_access: undefined },
    { iat: 1 }, { exp: 2 }, { nbf: 4102444800 },
  ])("declines missing assignment, wrong context or unsuitable claims %#", async patch => {
    const f = setup();
    const { offer } = await f.begin();
    Object.assign(f.claims, patch);
    expect(await offer.redeem("code")).toBeNull();
  });

  it("refuses an issuer mix-up without contacting the token endpoint", async () => {
    const f = setup();
    const { offer } = await f.begin();
    expect(await offer.redeem("code", "https://other.example.test")).toBeNull();
    expect(f.transport).toHaveBeenCalledOnce();
  });

  it.each([{ email_verified: false }, { email_verified: "true" }, { email: undefined }, { email: "not-mail" }])(
    "retires an unverified mailbox and denies access with a domain restriction %#", async patch => {
      for (const restricted of [true, false]) {
        const f = setup(restricted ? ["example.test"] : []);
        const { offer } = await f.begin();
        Object.assign(f.claims, patch, { name: "a\nb" });
        const result = await offer.redeem("code");
        if (restricted) expect(result).toBeNull();
        else expect(result).toMatchObject({ name: "Office member", email: null });
      }
    },
  );

  it("does not substitute a matching mail domain for application assignment", async () => {
    const f = setup(["other.example.test"]);
    const { offer } = await f.begin();
    expect(await offer.redeem("code")).toBeNull();
  });

  it.each([
    { authorization_endpoint: "https://elsewhere.test/login" },
    { token_endpoint: "https://elsewhere.test/token" }, { jwks_uri: "http://id.example.test/keys" },
    { issuer: issuer + "/" }, { token_endpoint: metadata.authorization_endpoint },
    { response_types_supported: ["id_token"] }, { response_modes_supported: ["query"] },
    { code_challenge_methods_supported: ["plain"] }, { id_token_signing_alg_values_supported: ["ES256"] },
    { token_endpoint_auth_methods_supported: ["client_secret_post"] }, { jwks_uri: discovery },
  ])("declines untrusted or unsupported metadata before offering a redirect %#", async patch => {
    const f = setup();
    Object.assign(f.document, patch);
    expect(await f.provider.offer("state")).toBeNull();
    expect(f.transport).toHaveBeenCalledOnce();
  });

  it("requires exact pins when configured, including on a separate origin", async () => {
    const endpoint = "https://different.example.test/keys";
    const f = setup([], { OIDC_JWKS_URI: endpoint });
    expect(await f.provider.offer("bad")).toBeNull();
    f.document.jwks_uri = endpoint;
    const { offer } = await f.begin();
    expect(await offer.redeem("code")).toMatchObject({ name: "Member" });
    expect(f.transport.mock.calls.at(-1)?.[0]).toBe(endpoint);
  });

  it("shares discovery, keeps separate nonces and fails closed after cache expiry until recovery", async () => {
    const f = setup();
    const [first, second] = await Promise.all([f.begin(), f.begin()]);
    for (const param of ["nonce", "code_challenge"]) {
      expect(first.url.searchParams.get(param)).not.toBe(second.url.searchParams.get(param));
    }
    expect(f.transport).toHaveBeenCalledOnce();
    f.advance();
    f.transport.mockRejectedValueOnce(new Error("private detail"));
    expect(await f.provider.offer("attempt")).toBeNull();
    expect(await f.provider.offer("fresh")).not.toBeNull();
    expect(f.transport).toHaveBeenCalledTimes(3);
  });
});
