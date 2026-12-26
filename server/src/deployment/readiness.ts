// The release profile is opt-in; existing unprofiled development and legacy
// integrations remain compatible. An enterprise office must never listen with
// guest entry, an unusable signing key, or an unverified alternate entry path.
import { EnterpriseDatabaseConfigurationError, enterprisePostgresConfig } from "../persistence/enterprise-database-config";

export interface DeploymentServices {
  authConfig: {
    authRequired: boolean;
    jwt: { ephemeral: boolean };
    providers: { readonly size: number };
  };
  greytHrAuth: unknown;
  greytHrLoginConfig: { readonly subdomain: string } | null;
  // Structural seam for CompanySignIn, also compatible with older containers.
  companySignIn?: { status(): { enabled: boolean } } | null;
  layouts: { readonly ready: boolean };
}

type Diagnostic = "unknown-profile" | "enterprise-auth-required" |
  "enterprise-signing-secret" | "enterprise-proxy-required" | "enterprise-legacy-entry" |
  "enterprise-managed-media" | "enterprise-legacy-calendar";

const diagnostics: Record<Diagnostic, string> = {
  "unknown-profile": "OFFICE_DEPLOYMENT_PROFILE must be demo or enterprise (omit for legacy compatibility).",
  "enterprise-auth-required": "Enterprise mode requires authenticated entry. Configure company sign-in and AUTH_REQUIRED.",
  "enterprise-signing-secret": "Enterprise mode requires a fresh JWT_SECRET generated with openssl rand -hex 32.",
  "enterprise-proxy-required": "Enterprise mode requires TRUST_PROXY=true behind a trusted TLS-terminating reverse proxy.",
  "enterprise-legacy-entry": "Enterprise mode currently supports only assignment/subject-bound company sign-in. Disable legacy sign-in paths.",
  "enterprise-managed-media": "Enterprise mode does not support configured managed media. Unset LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET until verified call admission and revocation are available.",
  "enterprise-legacy-calendar": "Enterprise mode does not support configured legacy Google Calendar. Unset GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET until verified Calendar consent and grant lifecycle are available.",
};

export function trustProxyEnabled(env: NodeJS.ProcessEnv): boolean {
  return ["true", "1", "yes"].includes((env.TRUST_PROXY ?? "").toLowerCase());
}

/** Validate the documented format; the operator must generate the secret with
 * a CSPRNG and use a new value for each office and admission-policy cutover. */
function suitableSecret(secret: string | undefined): boolean {
  if (!secret || !/^[a-f0-9]{64}$/i.test(secret)) return false;
  const normalized = secret.toLowerCase();
  if (new Set(normalized).size < 8) return false;
  // Reject short repeating placeholder patterns, even if they look like hex.
  for (let period = 1; period <= 16; period++) {
    if ([...normalized].every((char, i) => char === normalized[i % period])) return false;
  }
  return true;
}

export interface ReadinessStatus {
  ready: boolean;
  storageReady: boolean;
  admissionReady: boolean;
}
export interface DeploymentReadiness {
  readonly preflightErrors: readonly string[];
  status(): ReadinessStatus;
}

export function createDeploymentReadiness(
  env: NodeJS.ProcessEnv, services: DeploymentServices,
  runtimeDatabaseFresh: () => boolean = () => false,
): DeploymentReadiness {
  const profile = env.OFFICE_DEPLOYMENT_PROFILE;
  const enterprise = profile === "enterprise";
  // Conservative: do not qualify one validated method while another exposed
  // login service lacks a verified organization admission policy of its own.
  const hrExposed = () => !!(services.greytHrAuth && services.greytHrLoginConfig);
  const legacyExposed = () => services.authConfig.providers.size > 0 || hrExposed();
  const errors: Diagnostic[] = [];
  if (profile !== undefined && profile !== "demo" && !enterprise) errors.push("unknown-profile");
  if (enterprise) {
    if (!services.authConfig.authRequired) errors.push("enterprise-auth-required");
    if (services.authConfig.jwt.ephemeral || !suitableSecret(env.JWT_SECRET)) {
      errors.push("enterprise-signing-secret");
    }
    if (!trustProxyEnabled(env)) errors.push("enterprise-proxy-required");
    if (legacyExposed()) errors.push("enterprise-legacy-entry");
    // Company policy can filter the Google sign-in provider while the
    // legacy Calendar consumer/router is independently configured by these
    // credentials. Never certify that unverified integration in enterprise,
    // including partial or whitespace-only configuration. OIDC_* is distinct.
    if (env.GOOGLE_CLIENT_ID || env.GOOGLE_CLIENT_SECRET) {
      errors.push("enterprise-legacy-calendar");
    }
    // Match the legacy media router's raw configured predicate: even a
    // partial, malformed or whitespace setting is not certified direct mode.
    // #93 must implement and verify provider-side private call admission and
    // retirement before any managed media path can qualify for enterprise.
    if (env.LIVEKIT_URL || env.LIVEKIT_API_KEY || env.LIVEKIT_API_SECRET) {
      errors.push("enterprise-managed-media");
    }
  }
  const databaseErrors: string[] = [];
  if (enterprise) {
    try { enterprisePostgresConfig(env); }
    catch (err) {
      databaseErrors.push(err instanceof EnterpriseDatabaseConfigurationError
        ? err.message : "Enterprise PostgreSQL configuration could not be verified.");
    }
  }
  const preflightErrors = Object.freeze([...errors.map(error => diagnostics[error]), ...databaseErrors]);

  return {
    preflightErrors,
    status() {
      // Enterprise must have a fresh runtime connectivity observation as well
      // as the existing layout readiness. The preflight-only command still
      // checks admissionReady without contacting a database or external IdP.
      let databaseFresh = !enterprise;
      if (enterprise) {
        try { databaseFresh = runtimeDatabaseFresh() === true; }
        catch { /* A missing/broken monitor is unverified, not a green probe. */ }
      }
      const storageReady = services.layouts.ready && databaseFresh;
      // Company status itself computes effective readiness from the selected
      // registration and current user repository, without contacting the IdP.
      let companyReady = false;
      try { companyReady = services.companySignIn?.status().enabled === true; }
      catch { /* Local admission status unavailable; never infer success. */ }
      // HR login is exclusive. Its service and routes can exist while the
      // normalized owner-pinned tenant is missing; the login then returns 503.
      // Never count hidden OAuth/company alternatives in that exclusive mode.
      const configuredMethod = hrExposed()
        ? !!services.greytHrLoginConfig?.subdomain
        : companyReady || services.authConfig.providers.size > 0;
      const admissionReady = preflightErrors.length === 0 && (enterprise
        ? services.authConfig.authRequired && !legacyExposed() && companyReady
        : !services.authConfig.authRequired || configuredMethod);
      return { storageReady, admissionReady, ready: storageReady && admissionReady };
    },
  };
}
