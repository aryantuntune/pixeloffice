import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createDeploymentReadiness, type DeploymentServices } from "./readiness";
import { buildAuthConfig } from "../auth/auth-config";
import { companyPolicy } from "../auth/company/registration";

// Public synthetic label: deterministic input only for isolated readiness tests.
const secret = createHash("sha256").update("pixeloffice public readiness test fixture").digest("hex");
const enterprise = {
  OFFICE_DEPLOYMENT_PROFILE: "enterprise",
  TRUST_PROXY: "true",
  JWT_SECRET: secret,
  DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:5432/fixture?sslmode=disable",
};

function services(overrides: Partial<DeploymentServices> = {}): DeploymentServices {
  return {
    authConfig: { authRequired: true, jwt: { ephemeral: false }, providers: new Map() },
    greytHrAuth: null,
    greytHrLoginConfig: null,
    layouts: { ready: true },
    ...overrides,
  };
}

describe("deployment preflight and readiness", () => {
  it.each([{}, { OFFICE_DEPLOYMENT_PROFILE: "demo" }])("preserves zero-config guest mode %j", env => {
    const deps = services();
    deps.authConfig.authRequired = false;
    deps.authConfig.jwt.ephemeral = true;
    const release = createDeploymentReadiness(env, deps);
    expect(release.preflightErrors).toEqual([]);
    expect(release.status()).toEqual({ ready: true, storageReady: true, admissionReady: true });
  });

  it("refuses an unrecognized profile instead of silently using demo", () => {
    const release = createDeploymentReadiness({ OFFICE_DEPLOYMENT_PROFILE: "secret-typo" }, services());
    expect(release.preflightErrors).toHaveLength(1);
    expect(release.preflightErrors.join()).not.toContain("secret-typo");
    expect(release.status().ready).toBe(false);
  });

  it("refuses open administration, ephemeral/unsafe keys, and missing reverse proxy configuration", () => {
    const deps = services();
    deps.authConfig.authRequired = false;
    deps.authConfig.jwt.ephemeral = true;
    const release = createDeploymentReadiness({ OFFICE_DEPLOYMENT_PROFILE: "enterprise", JWT_SECRET: "fixture-key-value" }, deps);
    expect(release.preflightErrors).toHaveLength(4);
    expect(release.preflightErrors.join()).not.toContain("fixture-key-value");
    expect(release.status().ready).toBe(false);
  });

  it.each(["", "a".repeat(64), "0123456789abcdef".repeat(4), " z".repeat(32)])("refuses malformed and repeating signing placeholders", key => {
    expect(createDeploymentReadiness({ ...enterprise, JWT_SECRET: key }, services()).preflightErrors).toHaveLength(1);
  });

  it.each(["", "postgresql://fixture:private-value@db.example.invalid/db?sslmode=disable"])(
    "refuses missing or unsafe durable enterprise storage without exposing connection details", DATABASE_URL => {
      const release = createDeploymentReadiness({ ...enterprise, DATABASE_URL }, services({
        companySignIn: { status: () => ({ enabled: true }) },
      }));
      expect(release.preflightErrors).toHaveLength(1);
      expect(release.preflightErrors[0]).toContain("Enterprise");
      expect(release.preflightErrors[0]).not.toContain("private-value");
      expect(release.status().ready).toBe(false);
    },
  );

  it("both legacy and enterprise require an actually configured sign-in method when auth is required", () => {
    for (const env of [{}, enterprise]) {
      const release = createDeploymentReadiness(env, services(), () => true);
      expect(release.preflightErrors).toEqual([]);
      expect(release.status()).toEqual({ ready: false, storageReady: true, admissionReady: false });
    }
  });

  it("uses the effective company status (including its actual storage capability) and the current layout gate", () => {
    let enabled = false;
    let storage = true;
    const status = vi.fn(() => ({ enabled }));
    const release = createDeploymentReadiness(enterprise, services({
      companySignIn: { status },
      layouts: { get ready() { return storage; } },
    }), () => true);
    expect(release.preflightErrors).toEqual([]);
    expect(release.status()).toEqual({ ready: false, storageReady: true, admissionReady: false });
    enabled = true;
    expect(release.status()).toEqual({ ready: true, storageReady: true, admissionReady: true });
    storage = false;
    expect(release.status()).toEqual({ ready: false, storageReady: false, admissionReady: true });
    expect(status).toHaveBeenCalledTimes(3);
  });

  it("requires fresh durable connectivity AND current layout/admission readiness, without changing preflight", () => {
    let fresh = false, layout = true, enabled = true;
    const deps = services({
      companySignIn: { status: () => ({ enabled }) }, layouts: { get ready() { return layout; } },
    });
    const check = vi.fn(() => fresh);
    const release = createDeploymentReadiness(enterprise, deps, check);
    expect(release.preflightErrors).toEqual([]);
    expect(release.status()).toEqual({ ready:false, storageReady:false, admissionReady:true });
    fresh = true;
    expect(release.status()).toEqual({ ready:true, storageReady:true, admissionReady:true });
    layout = false;
    expect(release.status()).toEqual({ ready:false, storageReady:false, admissionReady:true });
    layout = true; enabled = false;
    expect(release.status()).toEqual({ ready:false, storageReady:true, admissionReady:false });
    enabled = true;
    // Alternately constructed or preflight-only consumers cannot certify
    // runtime connectivity with an absent or failing monitor.
    expect(createDeploymentReadiness(enterprise, deps).status()).toEqual({ ready:false, storageReady:false, admissionReady:true });
    expect(createDeploymentReadiness(enterprise, deps, () => { throw Error("synthetic"); }).status().ready).toBe(false);
    for (const env of [{},{ OFFICE_DEPLOYMENT_PROFILE:"demo" }]) {
      const never = vi.fn(() => false);
      expect(createDeploymentReadiness(env,deps,never).status().ready).toBe(true);
      expect(never).not.toHaveBeenCalled();
    }
    expect(check).toHaveBeenCalledTimes(4);
  });

  it("accepts genuinely absent or empty managed media settings for enterprise direct mode", () => {
    const deps = services({ companySignIn: { status: () => ({ enabled: true }) } });
    for (const env of [{}, { LIVEKIT_URL: "", LIVEKIT_API_KEY: "", LIVEKIT_API_SECRET: "" }]) {
      const release = createDeploymentReadiness({ ...enterprise, ...env }, deps, () => true);
      expect(release.preflightErrors).toEqual([]);
      expect(release.status()).toEqual({ ready: true, storageReady: true, admissionReady: true });
    }
  });

  it.each([
    { LIVEKIT_URL: "wss://fixture-media.invalid" },
    { LIVEKIT_API_KEY: "fixture-media-key" },
    { LIVEKIT_API_SECRET: "fixture-media-secret" },
    { LIVEKIT_URL: " " }, { LIVEKIT_API_KEY: " " }, { LIVEKIT_API_SECRET: " " },
    { LIVEKIT_URL: "not-a-url", LIVEKIT_API_KEY: "fixture-media-key" },
    { LIVEKIT_API_KEY: "fixture-media-key", LIVEKIT_API_SECRET: "fixture-media-secret" },
    { LIVEKIT_URL: "wss://fixture-media.invalid", LIVEKIT_API_SECRET: "fixture-media-secret" },
    { LIVEKIT_URL: "wss://fixture-media.invalid", LIVEKIT_API_KEY: "fixture-media-key", LIVEKIT_API_SECRET: "fixture-media-secret" },
  ])("refuses any raw nonempty unmanaged-provider configuration in enterprise (%j)", config => {
    const deps = services({ companySignIn: { status: () => ({ enabled: true }) } });
    const release = createDeploymentReadiness({ ...enterprise, ...config }, deps, () => true);
    expect(release.preflightErrors).toEqual([
      "Enterprise mode does not support configured managed media. Unset LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET until verified call admission and revocation are available.",
    ]);
    expect(release.status()).toEqual({ ready: false, storageReady: true, admissionReady: false });
    for (const value of Object.values(config)) {
      if (value?.trim()) expect(release.preflightErrors.join()).not.toContain(value);
    }
    // This changes enterprise certification, never the legacy/demo router.
    for (const env of [{}, { OFFICE_DEPLOYMENT_PROFILE: "demo" }]) {
      const legacy = createDeploymentReadiness({ ...env, ...config }, deps);
      expect(legacy.preflightErrors).toEqual([]);
      expect(legacy.status().ready).toBe(true);
    }
  });

  const companyOnly = {
    OIDC_ENABLED: "true", OIDC_ISSUER: "https://accounts.google.com",
    OIDC_CLIENT_ID: "fixture-company-oidc-client", OIDC_CLIENT_SECRET: "fixture-company-oidc-secret",
    OIDC_REQUIRED_ASSIGNMENT: "staff", OAUTH_REDIRECT_BASE: "https://office.example.invalid",
  };

  it("accepts absent or explicit empty legacy Calendar settings with distinct company OIDC configuration", () => {
    for (const config of [{}, { GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" },
      { GOOGLE_TOKEN_BASE: "https://fixture-token.invalid" }]) {
      const env = { ...enterprise, ...companyOnly, ...config };
      const policy = companyPolicy(env);
      expect(policy.registration?.issuer).toBe(companyOnly.OIDC_ISSUER);
      expect(policy.registration?.clientId).toBe(companyOnly.OIDC_CLIENT_ID);
      const deps = services({ authConfig: buildAuthConfig(env, policy), companySignIn: { status: () => ({ enabled: true }) } });
      expect(deps.authConfig.providers.size).toBe(0);
      const release = createDeploymentReadiness(env, deps, () => true);
      expect(release.preflightErrors).toEqual([]);
      expect(release.status()).toEqual({ ready: true, storageReady: true, admissionReady: true });
    }
  });

  it.each([
    { GOOGLE_CLIENT_ID: "fixture-legacy-calendar-id" },
    { GOOGLE_CLIENT_SECRET: "fixture-legacy-calendar-secret" },
    { GOOGLE_CLIENT_ID: " " }, { GOOGLE_CLIENT_SECRET: " " },
    { GOOGLE_CLIENT_ID: "fixture-legacy-calendar-id", GOOGLE_CLIENT_SECRET: "" },
    { GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "fixture-legacy-calendar-secret" },
    { GOOGLE_CLIENT_ID: "fixture-legacy-calendar-id", GOOGLE_CLIENT_SECRET: "fixture-legacy-calendar-secret" },
  ])("refuses any raw nonempty legacy Calendar credential config even when company policy filters Google login (%j)", config => {
    const env = { ...enterprise, ...companyOnly, ...config };
    const policy = companyPolicy(env);
    expect(policy.registration).toBeDefined();
    const deps = services({ authConfig: buildAuthConfig(env, policy), companySignIn: { status: () => ({ enabled: true }) } });
    expect(deps.authConfig.providers.size).toBe(0); // independent Calendar path is the issue
    const release = createDeploymentReadiness(env, deps, () => true);
    expect(release.preflightErrors).toEqual([
      "Enterprise mode does not support configured legacy Google Calendar. Unset GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET until verified Calendar consent and grant lifecycle are available.",
    ]);
    expect(release.status()).toEqual({ ready: false, storageReady: true, admissionReady: false });
    for (const value of Object.values(config)) {
      if (value?.trim()) expect(release.preflightErrors.join()).not.toContain(value);
    }
    for (const profile of [{}, { OFFICE_DEPLOYMENT_PROFILE: "demo" }]) {
      const legacyEnv = { ...companyOnly, ...profile, ...config };
      const legacyDeps = services({ authConfig: buildAuthConfig(legacyEnv), companySignIn: { status: () => ({ enabled: true }) } });
      const legacy = createDeploymentReadiness(legacyEnv, legacyDeps);
      expect(legacy.preflightErrors).toEqual([]);
      expect(legacy.status().ready).toBe(true);
    }
  });

  it.each(["oauth", "hr"])("never certifies mixed enterprise admission if an unverified %s path is exposed", mode => {
    const deps = services({ companySignIn: { status: () => ({ enabled: true }) } });
    if (mode === "oauth") deps.authConfig.providers = new Map([["legacy-provider", {}]]);
    else {
      deps.greytHrAuth = {};
      deps.greytHrLoginConfig = { subdomain: "fixture-company" };
    }
    const release = createDeploymentReadiness(enterprise, deps);
    expect(release.preflightErrors).toHaveLength(1);
    expect(release.status().ready).toBe(false);
  });

  it.each(["oauth", "hr"])("preserves a valid configured legacy %s alternative when company sign-in is unavailable", mode => {
    const deps = services({ companySignIn: { status: () => { throw Error("fixture-private"); } } });
    if (mode === "oauth") deps.authConfig.providers = new Map([["legacy-provider", {}]]);
    else {
      deps.greytHrAuth = {};
      deps.greytHrLoginConfig = { subdomain: "fixture-company" };
    }
    expect(createDeploymentReadiness({}, deps).status().ready).toBe(true);
  });

  it("does not mark a mounted but unconfigured HR tenant or hidden alternatives ready", () => {
    const deps = services({
      greytHrAuth: {},
      greytHrLoginConfig: { subdomain: "" },
      companySignIn: { status: () => ({ enabled: true }) },
    });
    deps.authConfig.providers = new Map([["legacy-provider", {}]]);
    expect(createDeploymentReadiness({}, deps).status().ready).toBe(false);
    expect(createDeploymentReadiness(enterprise, deps).preflightErrors).toHaveLength(1);
    deps.greytHrLoginConfig = { subdomain: "fixture-company" };
    expect(createDeploymentReadiness({}, deps).status().ready).toBe(true);
  });

  it("does not equate an HR config without a mounted login service to an available method", () => {
    expect(createDeploymentReadiness({}, services({ greytHrLoginConfig: { subdomain: "fixture-company" } })).status().ready).toBe(false);
  });
});
