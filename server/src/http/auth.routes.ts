// ---------------------------------------------------------------------------
// OAuth + session REST routes (mounted at /api/auth).
//
// Endpoints:
//   GET  /api/auth/config            -> which providers are enabled + flags
//   GET  /api/auth/:provider/login   -> 302 to the IdP consent screen (signed state)
//   GET  /api/auth/:provider/callback-> exchange code -> upsert user -> issue OUR
//                                       JWT -> 302 to the client app with #token=
//   GET  /api/auth/me                -> verified session claims (Bearer token)
//
// Dependencies are injected (no module singletons) so the integrator wires this
// from the container without this file importing it. Plan rules honored:
//   - no username/password; OAuth only
//   - integrations optional: with no providers configured the login routes 404
//     and the office still runs on the dev path
// ---------------------------------------------------------------------------

import { Router, type Request, type Response } from "express";
import { DEPARTMENTS, type Department } from "@pixeloffice/shared";
import { avatarForSubject } from "../auth/avatar";
import type { CompanySignIn } from "../auth/company/sign-in.service";
import type { AuthConfig } from "../auth/auth-config";
import { invitationEmail, type UserRepository } from "../repositories/user.repository";
import { createState, loginState, verifyState } from "../auth/oauth-state";
import { bearerToken } from "../auth/middleware";
import type { OAuthProviderId } from "../auth/oauth-provider";
import type { GoogleTokenStore } from "../auth/google-token.store";
import type { FetchLike } from "../auth/oauth-provider";
import { greytHrOwner } from "../auth/greythr/greythr-session.store";
import { greytHrTenant } from "../auth/greythr/greythr-auth.config";
import {
  GreytHrAuthError,
  type GreytHrAuthService,
} from "../auth/greythr/greythr-auth.service";
import { diagnostic } from "../logging/logger";

/**
 * Optional Google Calendar connect deps. Present ONLY when GOOGLE_CLIENT_ID +
 * GOOGLE_CLIENT_SECRET are set; absent on the zero-config dev path so the
 * /api/auth/google/calendar/* routes 404 cleanly (integrations are optional).
 *
 * Endpoint bases are env-overridable so a local stub can stand in for Google.
 */
export interface GoogleCalendarConnectDeps {
  clientId: string;
  clientSecret: string;
  /** `${redirectBase}/api/auth/google/calendar/callback` is the registered URI. */
  redirectBase: string;
  /** Override https://accounts.google.com (GOOGLE_AUTH_BASE). */
  authBase: string;
  /** Override https://oauth2.googleapis.com (GOOGLE_TOKEN_BASE). */
  tokenBase: string;
  /** Refresh-token store keyed by stable identity.userId. */
  tokens: GoogleTokenStore;
  /**
   * Resolve a live Colyseus sessionId to its stable userId, exactly like the HR
   * routes do (via the OfficeRoom player list). Returns null for unknown/offline
   * sessions and for NPCs (NPCs can never connect a calendar).
   */
  resolveSessionUserId(sessionId: string): string | null;
  /** Injectable fetch for tests (token exchange). Defaults to global fetch. */
  fetchImpl?: FetchLike;
}

/** greytHR login deps; present only when GREYTHR_LOGIN_ENABLED=true. */
export interface GreytHrLoginDeps {
  service: GreytHrAuthService;
  /** Operator-configured tenant. Never choose an employee namespace from a credential form. */
  subdomain: string;
}

export interface AuthRouterDeps {
  config: AuthConfig;
  users: UserRepository;
  /** Present only when Google Calendar is configured (else routes 404). */
  googleCalendar?: GoogleCalendarConnectDeps;
  /** Present only when greytHR login is enabled (else /greythr/login 404s). */
  greytHrLogin?: GreytHrLoginDeps;
  companySignIn?: CompanySignIn;
}

function isProviderId(v: string): v is OAuthProviderId {
  return v === "google" || v === "microsoft";
}

/** True when no allowlist is configured, or the email's domain is allowed. */
function emailDomainAllowed(email: string, allowed: Set<string>): boolean {
  if (allowed.size === 0) return true; // no restriction configured
  const at = email.lastIndexOf("@");
  if (at === -1) return false;
  return allowed.has(email.slice(at + 1).toLowerCase());
}

function pickDepartment(raw: unknown, fallback: Department): Department {
  return typeof raw === "string" && (DEPARTMENTS as readonly string[]).includes(raw)
    ? (raw as Department)
    : fallback;
}

const CAL_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events.readonly",
  "https://www.googleapis.com/auth/calendar.events.owned",
] as const;

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();
  const { config, users } = deps;
  const hrTenant = greytHrTenant(deps.greytHrLogin?.subdomain);

  // --- Google Calendar incremental-grant connect flow --------------------
  // Only mounted when Google Calendar is configured; otherwise these paths fall
  // through to the router's default 404 (integrations optional).
  if (deps.googleCalendar) {
    mountGoogleCalendarRoutes(router, config, deps.googleCalendar);
  }

  // --- greytHR ESS login (credentials -> our JWT) ------------------------
  // Only mounted when greytHR login is enabled; otherwise the path 404s.
  if (deps.greytHrLogin) {
    mountGreytHrLoginRoutes(router, config, deps.greytHrLogin, hrTenant);
  }

  // GET /api/auth/config --------------------------------------------------
  router.get("/config", (_req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    res.json({
      ...(deps.companySignIn && !deps.greytHrLogin && { company: deps.companySignIn.status() }),
      providers: deps.greytHrLogin ? [] : [...config.providers.values()].map((p) => ({
        id: p.id,
        label: p.label,
      })),
      authRequired: config.authRequired,
      defaultDepartment: config.defaultDepartment,
      departments: DEPARTMENTS,
      // An unconfigured HR tenant must never fall through to a different login policy.
      greythr: hrTenant
        ? { enabled: true, subdomain: hrTenant }
        : { enabled: false },
    });
  });

  // GET /api/auth/me ------------------------------------------------------
  router.get("/me", (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const token = bearerToken(req);
    const session = token ? config.jwt.tryVerify(token) : null;
    if (!session) {
      res.status(401).json({ error: "Invalid or missing token" });
      return;
    }
    res.json({
      sub: session.sub,
      email: session.email,
      name: session.name,
      department: pickDepartment(session.department, config.defaultDepartment),
      role: session.role,
      accountIdEligible: session.accountIdEligible,
    });
  });

  // GET /api/auth/:provider/login -----------------------------------------
  router.get("/:provider/login", (req: Request, res: Response) => {
    const id = req.params.provider;
    if (!isProviderId(id)) {
      res.status(404).json({ error: "Unknown provider" });
      return;
    }
    const provider = deps.greytHrLogin ? undefined : config.providers.get(id);
    if (!provider) {
      res.status(404).json({ error: "Provider not enabled" });
      return;
    }
    const department = pickDepartment(req.query.department, config.defaultDepartment);
    const destination = req.query.destination;
    const attempt = req.query.studioAttempt;
    if ((destination !== undefined && destination !== "app" && destination !== "studio") ||
        (destination === "studio"
          ? typeof attempt !== "string" || !/^[a-f0-9]{64}$/.test(attempt)
          : attempt !== undefined)) {
      res.status(400).json({ error: "Invalid sign-in destination" });
      return;
    }
    const { state, nonce } = loginState(config.stateSecret, id, department,
      destination === "studio" ? attempt as string : undefined);
    res.set("Cache-Control", "no-store");
    res.redirect(provider.authorizationUrl(state, nonce));
  });

  // GET /api/auth/:provider/callback --------------------------------------
  router.get("/:provider/callback", async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const id = req.params.provider;
    if (!isProviderId(id)) {
      res.status(404).json({ error: "Unknown provider" });
      return;
    }
    const provider = deps.greytHrLogin ? undefined : config.providers.get(id);
    if (!provider) {
      res.status(404).json({ error: "Provider not enabled" });
      return;
    }

    const code = typeof req.query.code === "string" ? req.query.code : "";
    const stateRaw = typeof req.query.state === "string" ? req.query.state : "";
    const state = verifyState(stateRaw, config.stateSecret);
    if (!state || state.provider !== id || provider.id !== id || state.userId !== undefined) {
      res.status(400).json({ error: "Invalid or expired state" });
      return;
    }
    let returnTo = config.clientAppUrl + "/";
    if (state.destination === "studio") {
      try {
        const studio = new URL("/studio", config.clientAppUrl);
        if (!["https:", "http:"].includes(studio.protocol) || studio.username || studio.password)
          throw new Error("Invalid client origin");
        returnTo = studio.href;
      } catch {
        res.status(400).json({ error: "Studio sign-in destination unavailable" });
        return;
      }
    }
    const finish = (key: "error" | "token", value: string) => {
      const fragment = new URLSearchParams({ [key]: value });
      if (state.studioAttempt) fragment.set("studioAttempt", state.studioAttempt);
      res.redirect(returnTo + "#" + fragment);
    };
    if (typeof req.query.error === "string") {
      finish("error", "oauth_cancelled");
      return;
    }
    if (!code) {
      res.status(400).json({ error: "Missing authorization code" });
      return;
    }

    let identity, revision;
    try {
      revision = await users.beginSignIn();
      identity = await provider.exchangeCode(code, state.nonce);
    } catch {
      finish("error", "oauth_exchange_failed");
      return;
    }

    // Apply the deployment's admission filter before evaluating any grants.
    // Microsoft profile addresses are hints and never establish a role.
    if (!emailDomainAllowed(identity.email, config.allowedEmailDomains)) {
      finish("error", "domain_not_allowed");
      return;
    }

    const department = pickDepartment(state.department, config.defaultDepartment);
    const avatarId = avatarForSubject(identity.subject);
    const userId = `${id}:${identity.subject}`;

    // Only a successful fresh exchange may attest or retire a destination.
    // Never mint a session for a superseded callback or echo a storage error.
    try {
      const saved = await users.saveIdentity({
        id: userId, name: identity.name, department, avatarId,
      }, {
        revision, email: identity.invitationVerified === true ? invitationEmail(identity.email) : null,
      });
      if (!saved) {
        finish("error", "sign_in_superseded");
        return;
      }
    } catch {
      finish("error", "sign_in_unavailable");
      return;
    }

    const { role, accountIdEligible } = config.roles.oauth(id, identity);
    const token = config.jwt.sign({
      sub: userId,
      email: identity.email,
      name: identity.name,
      department,
      role,
      accountIdEligible,
    });

    // Redirect to the client app with the token in the fragment (never logged
    // by servers/proxies). The client strips it and stores it in sessionStorage.
    finish("token", token);
  });

  return router;
}

/** Mount POST /greythr/login (mint our JWT) and POST /greythr/logout. */
function mountGreytHrLoginRoutes(
  router: Router,
  config: AuthConfig,
  deps: GreytHrLoginDeps,
  tenant: string | undefined,
): void {
  // Existing clients echo the advertised tenant. It is a consistency check,
  // never the source of the tenant sent to the trusted office ESS proxy.
  function pinnedTenant(hint: unknown, res: Response): string | undefined {
    if (!tenant) {
      res.status(503).json({ error: "greytHR sign-in is not configured for this office." });
      return;
    }
    if (hint !== undefined && greytHrTenant(hint) !== tenant) {
      res.status(400).json({ error: "greytHR tenant does not match this office." });
      return;
    }
    return tenant;
  }
  router.post("/greythr/login", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const loginId =
      (typeof body.loginId === "string" && body.loginId.trim()) ||
      (typeof body.username === "string" && body.username.trim()) ||
      "";
    const password = typeof body.password === "string" ? body.password : "";
    const subdomain = pinnedTenant(body.subdomain, res);
    if (!subdomain) return;

    if (!loginId || !password) {
      res.status(400).json({ error: "loginId and password are required" });
      return;
    }

    try {
      const abort = new AbortController();
      res.once("close", () => { if (!res.writableFinished) abort.abort(); });
      const { token, profile } = await deps.service.loginWithCredentials({ subdomain, loginId, password }, abort.signal);
      res.json({ token, profile });
    } catch (err) {
      if (err instanceof GreytHrAuthError) {
        diagnostic("auth.greythr_rejected", err.status);
        res.status(err.status).json({ error: err.message });
        return;
      }
      diagnostic("auth.greythr_unavailable", 502);
      res.status(502).json({ error: "greytHR sign-in failed" });
    }
  });

  // POST /greythr/reconnect: the user is ALREADY in the office (valid PixelOffice
  // JWT) but the underlying greytHR ESS session has expired (greytHR's own
  // absolute TTL) or was dropped (server restart wipes the in-memory store).
  // This re-authenticates ONLY the greytHR session and repopulates the shared
  // session store the attendance adapter reads — WITHOUT minting a new office
  // JWT or tearing down the office session. The user stays seated; they re-enter
  // only their greytHR password (the Employee No is taken from their JWT sub, so
  // it is never guessed or client-asserted). This stays Constitution-compliant:
  // identity is server-derived and the action is explicit (user types the
  // password); PixelOffice still stores no password — only the minted JWT and
  // the opaque greytHR session.
  router.post("/greythr/reconnect", async (req: Request, res: Response) => {
    const token = bearerToken(req);
    const session = token ? config.jwt.tryVerify(token) : null;
    if (!session?.sub) {
      res.status(401).json({ error: "Sign in again to reconnect greytHR." });
      return;
    }
    // Only greytHR identities (sub === "greythr:<employeeNo>") can reconnect; the
    // Employee No to log in with is derived from the verified token, never the
    // request body, so a user can only ever reconnect their OWN account.
    const prefix = "greythr:";
    if (!session.sub.startsWith(prefix)) {
      res.status(400).json({ error: "This account does not use greytHR sign-in." });
      return;
    }
    const employeeNo = session.sub.slice(prefix.length);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const password = typeof body.password === "string" ? body.password : "";
    if (!password) {
      res.status(400).json({ error: "password is required" });
      return;
    }
    const subdomain = pinnedTenant(body.subdomain, res);
    if (!subdomain) return;

    try {
      const owner = greytHrOwner(session, subdomain);
      if (!owner) {
        res.status(403).json({ error: "Sign in again to reconnect greytHR." });
        return;
      }
      const abort = new AbortController();
      res.once("close", () => { if (!res.writableFinished) abort.abort(); });
      await deps.service.reconnect(owner, { subdomain, loginId: employeeNo, password }, abort.signal);
      res.json({ ok: true });
    } catch (err) {
      if (err instanceof GreytHrAuthError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(502).json({ error: "greytHR reconnect failed" });
    }
  });

  // POST /greythr/logout: end the caller's greytHR session (identity from the
  // JWT). Idempotent — returns ok even without a valid token.
  router.post("/greythr/logout", async (req: Request, res: Response) => {
    const token = bearerToken(req);
    const session = token ? config.jwt.tryVerify(token) : null;
    const owner = session && tenant ? greytHrOwner(session, tenant) : undefined;
    if (owner) deps.service.logout(owner);
    res.json({ ok: true });
  });
}

/**
 * Mount the Google Calendar incremental-authorization flow:
 *   GET  /google/calendar/connect?sessionId=  -> 302 to Google consent (offline)
 *   GET  /google/calendar/callback            -> exchange code, store refresh token
 *   GET  /google/calendar/status?sessionId=   -> { connected: boolean }
 *   POST /google/calendar/disconnect          -> delete the stored grant
 *
 * Identity is resolved server-side from the LIVE Colyseus sessionId (mirroring
 * the HR routes) and carried SIGNED through OAuth state — never trusted from the
 * client. NPCs are rejected (resolveSessionUserId returns null for them).
 */
function mountGoogleCalendarRoutes(
  router: Router,
  config: AuthConfig,
  gc: GoogleCalendarConnectDeps,
): void {
  const fetchImpl: FetchLike =
    gc.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const redirectUri = `${gc.redirectBase.replace(/\/+$/, "")}/api/auth/google/calendar/callback`;

  function resolveUserId(req: Request): string | null {
    const raw =
      (typeof req.query.sessionId === "string" && req.query.sessionId) ||
      (typeof (req.body as Record<string, unknown> | undefined)?.sessionId === "string"
        ? ((req.body as Record<string, unknown>).sessionId as string)
        : "");
    if (!raw) return null;
    return gc.resolveSessionUserId(raw);
  }

  // GET /api/auth/google/calendar/connect?sessionId= ----------------------
  router.get("/google/calendar/connect", (req: Request, res: Response) => {
    const userId = resolveUserId(req);
    if (!userId) {
      res.status(400).json({ error: "Unknown or missing session" });
      return;
    }
    const state = createState(config.stateSecret, { userId });
    const params = new URLSearchParams({
      client_id: gc.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: CAL_SCOPES.join(" "),
      state,
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
    });
    res.redirect(`${gc.authBase.replace(/\/+$/, "")}/o/oauth2/v2/auth?${params.toString()}`);
  });

  // GET /api/auth/google/calendar/callback --------------------------------
  router.get("/google/calendar/callback", async (req: Request, res: Response) => {
    const error = typeof req.query.error === "string" ? req.query.error : null;
    if (error) {
      res.redirect(`${config.clientAppUrl}/#calendar=error`);
      return;
    }
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const stateRaw = typeof req.query.state === "string" ? req.query.state : "";
    if (!code) {
      res.status(400).json({ error: "Missing authorization code" });
      return;
    }
    const state = verifyState(stateRaw, config.stateSecret);
    if (!state || state.provider !== undefined || !state.userId) {
      res.status(400).json({ error: "Invalid or expired state" });
      return;
    }

    try {
      const tokenRes = await fetchImpl(`${gc.tokenBase.replace(/\/+$/, "")}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: gc.clientId,
          client_secret: gc.clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      });
      if (!tokenRes.ok) throw new Error(`token exchange failed (${tokenRes.status})`);
      const body = (await tokenRes.json()) as {
        refresh_token?: string;
        scope?: string;
      };
      if (!body.refresh_token) {
        // No refresh token (user previously consented without prompt=consent, or
        // revoked). Surface as an error so the client can retry the connect.
        throw new Error("no refresh_token returned");
      }
      await gc.tokens.save(state.userId, {
        refreshToken: body.refresh_token,
        scope: body.scope,
        connectedAtMs: Date.now(),
      });
      res.redirect(`${config.clientAppUrl}/#calendar=connected`);
    } catch {
      res.redirect(`${config.clientAppUrl}/#calendar=error`);
    }
  });

  // GET /api/auth/google/calendar/status?sessionId= -----------------------
  router.get("/google/calendar/status", async (req: Request, res: Response) => {
    const userId = resolveUserId(req);
    if (!userId) {
      res.status(400).json({ error: "Unknown or missing session" });
      return;
    }
    const record = await gc.tokens.get(userId);
    res.json({ connected: Boolean(record) });
  });

  // POST /api/auth/google/calendar/disconnect -----------------------------
  router.post("/google/calendar/disconnect", async (req: Request, res: Response) => {
    const userId = resolveUserId(req);
    if (!userId) {
      res.status(400).json({ error: "Unknown or missing session" });
      return;
    }
    await gc.tokens.delete(userId);
    res.json({ connected: false });
  });
}
