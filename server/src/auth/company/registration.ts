import type { OAuthProviderId } from "../oauth-provider";
import { isIssuer, isSubject, trustedUrl } from "./identity";

export type CompanyLabel = "company" | "email";

export interface CompanyRegistration {
  readonly origin: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly label: CompanyLabel;
  readonly pins: {
    authorization_endpoint?: string;
    token_endpoint?: string;
    jwks_uri?: string;
  };
  admits(subject: string, assignment: unknown): boolean;
}

export interface CompanyPolicy {
  readonly requested: boolean;
  readonly registration?: CompanyRegistration;
  allows(provider: OAuthProviderId): boolean;
}

function invalid(): never { throw new Error("Invalid company sign-in settings"); }

function admission(env: NodeJS.ProcessEnv): CompanyRegistration["admits"] {
  const subjects = env.OIDC_ALLOWED_SUBJECTS?.trim();
  const required = env.OIDC_REQUIRED_ASSIGNMENT?.trim();
  // Exactly one scheme. Assignment refers only to the issuer-controlled,
  // application-specific pixeloffice_access claim in the signed ID token.
  if (subjects && !required) {
    const values: unknown = JSON.parse(subjects);
    if (!Array.isArray(values) || !values.length || values.length > 2048 ||
        !values.every(value => isSubject(value) && value !== "*")) invalid();
    const allowed = new Set<string>(values);
    return subject => allowed.has(subject);
  }
  if (!subjects && required && /^[a-zA-Z0-9._:-]{1,128}$/.test(required)) {
    return (_subject, claim) => claim === required;
  }
  return invalid();
}

function registration(env: NodeJS.ProcessEnv): CompanyRegistration {
  const label = env.OIDC_LABEL ?? "company";
  const origin = env.OAUTH_REDIRECT_BASE?.replace(/\/$/, "");
  const issuer = env.OIDC_ISSUER;
  const clientId = env.OIDC_CLIENT_ID;
  const clientSecret = env.OIDC_CLIENT_SECRET;
  if (env.OIDC_ENABLED !== "true" || (label !== "company" && label !== "email") ||
      !trustedUrl(origin) || origin !== new URL(origin).origin ||
      (env.CLIENT_APP_URL && env.CLIENT_APP_URL.replace(/\/$/, "") !== origin + "/app") ||
      !isIssuer(issuer) || !clientId || !/^[!-~]{1,255}$/.test(clientId) ||
      !clientSecret?.trim() || clientSecret.length > 2048 || /[\r\n]/.test(clientSecret)) invalid();
  const pins = Object.freeze({
    authorization_endpoint: env.OIDC_AUTHORIZATION_ENDPOINT,
    token_endpoint: env.OIDC_TOKEN_ENDPOINT,
    jwks_uri: env.OIDC_JWKS_URI,
  });
  for (const value of Object.values(pins)) if (value !== undefined && !trustedUrl(value)) invalid();
  return Object.freeze({ issuer, origin, clientId, clientSecret, pins, label, admits: admission(env) });
}

/** HR login stays exclusive. Opting into company sign-in always disables
 * guests and open administration, even if registration or discovery fails.
 * Calendar credentials alone never open another entry point in this mode. */
export function companyPolicy(
  env: NodeJS.ProcessEnv, warn: (message: string) => void = console.warn,
): CompanyPolicy {
  const hr = env.GREYTHR_LOGIN_ENABLED === "true";
  const requested = env.OIDC_ENABLED !== "false" && Object.entries(env).some(
    ([key, value]) => key.startsWith("OIDC_") && !!value?.trim(),
  );
  if (!requested) return { requested: false, allows: () => !hr };

  const legacy = env.OIDC_ALSO_ALLOW?.trim() ? env.OIDC_ALSO_ALLOW.split(",").map(s => s.trim()) : [];
  const allowed = new Set(legacy.every(p => p === "google" || p === "microsoft") ? legacy : []);
  const allows = (id: OAuthProviderId) => !hr && allowed.has(id);
  try {
    if (hr || allowed.size !== new Set(legacy).size) invalid();
    return { requested, allows, registration: registration(env) };
  } catch {
    warn("[PixelOffice] Company sign-in unavailable. Check the OIDC settings and the office sign-in policy.");
    return { requested, allows };
  }
}
