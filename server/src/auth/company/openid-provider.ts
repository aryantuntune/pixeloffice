import * as client from "openid-client";
import { invitationEmail } from "../../repositories/user.repository";
import { companyId, isSubject, trustedUrl } from "./identity";
import { companyCallback, type CompanyMember, type CompanyOffer, type CompanyProvider } from "./provider";
import { providerFetch } from "./provider-fetch";
import type { CompanyRegistration } from "./registration";

const metadataLifetimeMs = 5 * 60_000;
const supports = (values: unknown, expected: string) => Array.isArray(values) && values.includes(expected);

/** An explicit pin takes precedence over the default same-issuer-origin rule.
 * Metadata can rotate paths on its own origin, never delegate trust elsewhere. */
function endpoints(reg: CompanyRegistration, metadata: client.ServerMetadata) {
  function endpoint(key: keyof CompanyRegistration["pins"]): string {
    const value = metadata[key];
    const pin = reg.pins[key];
    if (!trustedUrl(value) ||
        (pin ? pin !== value : new URL(value).origin !== new URL(reg.issuer).origin)) {
      throw new Error("Untrusted company endpoint");
    }
    return new URL(value).href;
  }
  const authorize = endpoint("authorization_endpoint");
  const token = endpoint("token_endpoint");
  const keys = endpoint("jwks_uri");
  if (new Set([authorize, token, keys]).size !== 3 ||
      metadata.issuer !== reg.issuer ||
      !supports(metadata.response_types_supported, "code") ||
      !supports(metadata.response_modes_supported, "form_post") ||
      !supports(metadata.code_challenge_methods_supported, "S256") ||
      !supports(metadata.id_token_signing_alg_values_supported, "RS256") ||
      (metadata.token_endpoint_auth_methods_supported !== undefined &&
        !supports(metadata.token_endpoint_auth_methods_supported, "client_secret_basic"))) {
    throw new Error("Unsupported company sign-in settings");
  }
  return new Map<string, "GET" | "POST">([[token, "POST"], [keys, "GET"]]);
}

/** The library checks the signature, issuer, audience, times and nonce.
 * Also require an unambiguous client and a newly minted identity assertion. */
function member(
  reg: CompanyRegistration, claims: client.IDToken | undefined, domains: ReadonlySet<string>, now: number,
): CompanyMember | null {
  if (!claims) return null;
  const { iss, sub, aud, azp, exp, iat } = claims;
  const audience = Array.isArray(aud) && aud.length === 1 ? aud[0] : aud;
  if (iss !== reg.issuer || !isSubject(sub) || audience !== reg.clientId ||
      (azp !== undefined && azp !== reg.clientId) ||
      !Number.isSafeInteger(exp) || !Number.isSafeInteger(iat) ||
      iat > now + 5 || iat < now - 600 || exp <= iat || exp <= now ||
      !reg.admits(sub, claims.pixeloffice_access)) return null;
  const email = claims.email_verified === true ? invitationEmail(claims.email) : null;
  if (domains.size && (!email || !domains.has(email.split("@")[1].toLowerCase()))) return null;
  const name = typeof claims.name === "string" && !/\p{C}/u.test(claims.name)
    ? Array.from(claims.name.trim()).slice(0, 24).join("") : "";
  return { id: companyId(iss, sub), name: name || "Office member", email };
}

const requestProvider: client.CustomFetch = (url, { body, ...options }) => {
  if (body !== undefined && !(body instanceof URLSearchParams)) throw new Error("Unexpected request body");
  return fetch(url, { ...options, body, credentials: "omit" });
};

export class OpenIdCompanyProvider implements CompanyProvider {
  private cached?: { config: client.Configuration; expires: number };
  private pending?: Promise<client.Configuration>;

  constructor(
    private readonly registration: CompanyRegistration,
    private readonly domains: ReadonlySet<string>,
    private readonly request: client.CustomFetch = requestProvider,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs = 4000,
  ) {}

  private async discover(): Promise<client.Configuration> {
    const reg = this.registration;
    const discovery = reg.issuer.replace(/\/$/, "") + "/.well-known/openid-configuration";
    const config = await client.discovery(
      new URL(reg.issuer), reg.clientId,
      { id_token_signed_response_alg: "RS256", [client.clockTolerance]: 5 },
      client.ClientSecretBasic(reg.clientSecret),
      {
        timeout: Math.ceil(this.timeoutMs / 1000),
        [client.customFetch]: providerFetch(new Map([[discovery, "GET"]]), this.request, this.timeoutMs),
      },
    );
    const allowed = endpoints(reg, config.serverMetadata());
    if (allowed.has(discovery)) throw new Error("Ambiguous identity endpoint");
    config[client.customFetch] = providerFetch(allowed, this.request, this.timeoutMs);
    // Code flow alone can rely on TLS at the token endpoint. This office
    // additionally requires a signed ID token verified against the pinned JWKS.
    client.enableNonRepudiationChecks(config);
    this.cached = { config, expires: this.now() + metadataLifetimeMs };
    return config;
  }

  private configuration(): Promise<client.Configuration> {
    if (this.cached && this.cached.expires > this.now()) return Promise.resolve(this.cached.config);
    return this.pending ??= this.discover().finally(() => { this.pending = undefined; });
  }

  async offer(state: string): Promise<CompanyOffer | null> {
    try {
      const config = await this.configuration();
      const reg = this.registration;
      const redirect = reg.origin + companyCallback;
      const verifier = client.randomPKCECodeVerifier();
      const nonce = client.randomNonce();
      const url = client.buildAuthorizationUrl(config, {
        scope: "openid email profile",
        response_type: "code", response_mode: "form_post", redirect_uri: redirect,
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256", state, nonce,
      });
      return {
        authorizationUrl: url.href,
        redeem: async (code, issuer) => {
          if (issuer !== undefined && issuer !== reg.issuer) return null;
          try {
            const body = new URLSearchParams({ state, code });
            if (issuer !== undefined) body.set("iss", issuer);
            const tokens = await client.authorizationCodeGrant(
              config, new Request(redirect, { method: "POST", body }),
              { expectedNonce: nonce, expectedState: state, pkceCodeVerifier: verifier, idTokenExpected: true },
            );
            return member(reg, tokens.claims(), this.domains, Math.floor(this.now() / 1000));
          } catch {
            return null;
          }
        },
      };
    } catch {
      return null;
    }
  }
}
