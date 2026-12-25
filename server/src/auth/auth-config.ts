// ---------------------------------------------------------------------------
// Auth configuration assembled from the environment.
//
// This is the single place env vars are read for auth. It builds:
//   - the JwtService (ephemeral secret in dev)
//   - the enabled OAuth providers (only those whose credentials are present)
//   - the office role policy, default department, client app URL, and the
//     AUTH_REQUIRED gate.
// With NO env set: no OAuth providers, ephemeral JWT, AUTH_REQUIRED=false — the
// zero-config dev path is untouched (plan: integrations are optional).
// ---------------------------------------------------------------------------

import type { SignOptions } from "jsonwebtoken";
import { DEPARTMENTS, type Department } from "@pixeloffice/shared";
import { companyPolicy, type CompanyPolicy } from "./company/registration";
import { JwtService } from "./jwt.service";
import { createRolePolicy, type RolePolicy } from "./rbac";
import { GoogleOAuthProvider } from "./google-oauth.provider";
import { MicrosoftOAuthProvider } from "./microsoft-oauth.provider";
import type { OAuthProvider, OAuthProviderId } from "./oauth-provider";

const DEFAULT_LOCAL_CLIENT_APP_URL = "http://localhost:5173/app";

export interface AuthConfig {
  jwt: JwtService;
  /** Enabled OAuth providers keyed by id (empty in zero-config dev). */
  providers: Map<OAuthProviderId, OAuthProvider>;
  /** Deployment-specific grants, applied only on successful sign-in. */
  roles: RolePolicy;
  /** Department assigned to OAuth users unless overridden at login. */
  defaultDepartment: Department;
  /** Where to redirect the browser after a successful OAuth callback. */
  clientAppUrl: string;
  /** When true, admin REST + room join require a valid JWT. */
  authRequired: boolean;
  /** Shared secret used for the OAuth state HMAC (JwtService's secret). */
  stateSecret: string;
  /**
   * Lower-cased email domains allowed to sign in via OAuth (from
   * ALLOWED_EMAIL_DOMAINS). Empty = no domain restriction (any verified account
   * may join — the zero-config / unset default). When set, the OAuth callback
   * rejects an email whose domain is not in this set.
   */
  allowedEmailDomains: Set<string>;
}

/** Parse a comma-separated ALLOWED_EMAIL_DOMAINS list into a lower-cased set. */
function parseAllowedDomains(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const d = part.trim().toLowerCase().replace(/^@/, "");
    if (d) out.add(d);
  }
  return out;
}

function pickDepartment(raw: string | undefined): Department {
  if (raw && (DEPARTMENTS as readonly string[]).includes(raw)) {
    return raw as Department;
  }
  return "Engineering";
}

function isLocalHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost")
  );
}

function defaultClientAppUrl(env: NodeJS.ProcessEnv): string {
  const explicit = env.CLIENT_APP_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");

  const redirectBase = env.OAUTH_REDIRECT_BASE?.trim();
  if (!redirectBase) return DEFAULT_LOCAL_CLIENT_APP_URL;

  try {
    const u = new URL(redirectBase);
    if (isLocalHost(u.hostname)) return DEFAULT_LOCAL_CLIENT_APP_URL;
    return `${u.origin}/app`;
  } catch {
    return DEFAULT_LOCAL_CLIENT_APP_URL;
  }
}

/** Construct only completely configured providers. */
function buildProviders(
  env: NodeJS.ProcessEnv,
): Map<OAuthProviderId, OAuthProvider> {
  const providers = new Map<OAuthProviderId, OAuthProvider>();
  const redirectBase = (env.OAUTH_REDIRECT_BASE ?? "").trim();

  // A provider is only enabled when it has both creds AND a redirect base.
  if (
    redirectBase &&
    env.GOOGLE_CLIENT_ID &&
    env.GOOGLE_CLIENT_SECRET &&
    env.GOOGLE_CLIENT_ID.trim() &&
    env.GOOGLE_CLIENT_SECRET.trim()
  ) {
    providers.set(
      "google",
      new GoogleOAuthProvider({
        clientId: env.GOOGLE_CLIENT_ID.trim(),
        clientSecret: env.GOOGLE_CLIENT_SECRET.trim(),
        redirectBase,
      }),
    );
  }

  if (
    redirectBase &&
    env.MS_CLIENT_ID &&
    env.MS_CLIENT_SECRET &&
    env.MS_CLIENT_ID.trim() &&
    env.MS_CLIENT_SECRET.trim()
  ) {
    providers.set(
      "microsoft",
      new MicrosoftOAuthProvider({
        clientId: env.MS_CLIENT_ID.trim(),
        clientSecret: env.MS_CLIENT_SECRET.trim(),
        redirectBase,
        tenant: env.MS_TENANT?.trim() || undefined,
      }),
    );
  }

  return providers;
}

/** Assemble the full auth config from the environment. */
export function buildAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
  company: CompanyPolicy = companyPolicy(env),
): AuthConfig {
  const jwt = new JwtService({
    secret: env.JWT_SECRET,
    expiresIn: (env.JWT_EXPIRES_IN ?? "12h") as SignOptions["expiresIn"],
  });

  const providers = buildProviders(env);
  for (const id of providers.keys()) if (!company.allows(id)) providers.delete(id);
  return {
    jwt,
    providers,
    roles: createRolePolicy(env),
    defaultDepartment: pickDepartment(env.DEFAULT_DEPARTMENT),
    clientAppUrl: defaultClientAppUrl(env),
    authRequired: env.AUTH_REQUIRED === "true" || env.GREYTHR_LOGIN_ENABLED === "true" || company.requested,
    stateSecret: jwt.secretForState(),
    allowedEmailDomains: parseAllowedDomains(env.ALLOWED_EMAIL_DOMAINS),
  };
}
