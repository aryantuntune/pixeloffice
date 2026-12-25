// ---------------------------------------------------------------------------
// Server entry point: Express (admin/auth/hr REST + CORS) + Colyseus (the
// office room).
//
// The HTTP server is shared between Express and the Colyseus WebSocket
// transport so both live on one port. Services are constructed once in the
// container and injected into the room and routes.
//
// Everything beyond the original MVP is opt-in: the rate limiter and shutdown
// are dependency-free; the auth/hr routers are no-ops on the dev path (no
// providers, mock HR); static client serving is off unless SERVE_CLIENT=true;
// persistence stays in-memory unless DATABASE_URL/REDIS_URL are set. The
// zero-config `npm install && npm run dev` path is unchanged.
// ---------------------------------------------------------------------------

// Must be first: load .env before the container reads process.env.
import "./load-env";
// Express 4 does not forward a rejected async handler to error middleware —
// it becomes an unhandled promise rejection and kills the whole process (this
// is how a single Redis error in one route took the entire office down). This
// patches Router methods so every async handler's rejection reaches the
// terminal error handler below instead. Must load before any router is built.
import "express-async-errors";
import { createServer } from "node:http";
import express from "express";
import cors from "cors";
import { Server } from "colyseus";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { DEFAULT_SERVER_PORT, ROOM_NAME } from "@pixeloffice/shared";
import { diagnostic, transportLogger } from "./logging/logger";
import { OfficeRoom } from "./rooms/office.room";
import { createAdminRouter } from "./http/admin.routes";
import { createMapsRouter } from "./http/maps.routes";
import { createLocationRouter } from "./http/location.routes";
import { createCompanyRouter } from "./http/company.routes";
import { createAuthRouter } from "./http/auth.routes";
import { createHrRouter, type SessionUser } from "./http/hr.routes";
import { createLiveKitRouter } from "./http/livekit.routes";
import { requestErrorHandler } from "./http/request-error";
import { createOfficeRateLimiter } from "./http/rate-limit";
import { mountStaticClient, shouldServeClient } from "./http/static-client";
import { installShutdown } from "./lifecycle/shutdown";
import { emailForName } from "./integrations/hr/mock-greythr.adapter";
import { container, initContainer } from "./container";
import { createDeploymentReadiness, trustProxyEnabled } from "./deployment/readiness";
import { DatabaseReadinessMonitor } from "./deployment/database-readiness";
import { createAdmissionGate, installAdmissionServerGate } from "./deployment/admission-gate";
import { EnterpriseDatabaseConfigurationError, EnterpriseStorageError } from "./persistence/enterprise-database-config";

const PORT = readPort();

async function main(): Promise<void> {
  let databaseMonitor: DatabaseReadinessMonitor | undefined;
  const deployment = createDeploymentReadiness(process.env, container, () => databaseMonitor?.fresh === true);
  if (deployment.preflightErrors.length) {
    for (const message of deployment.preflightErrors) console.error("[PixelOffice] " + message);
    process.exitCode = 1;
    return;
  }
  // Resolve env-driven persistence (Postgres/Redis) before serving. With no env
  // vars this is a no-op (in-memory) in demo/legacy. Enterprise requires the
  // durable database and refuses startup on connection/schema/layout failure.
  await initContainer();
  if (process.env.OFFICE_DEPLOYMENT_PROFILE === "enterprise") {
    const database = container.database;
    if (!database) throw new EnterpriseStorageError("connection");
    databaseMonitor = new DatabaseReadinessMonitor(() => database.health(false), {
      unavailable: () => diagnostic("postgres.readiness_unverified"),
    });
  }
  const admission = createAdmissionGate(process.env, () => deployment.status().ready);
  container.admissionAllowed = admission;
  if (!deployment.status().admissionReady) {
    console.warn("[PixelOffice] No configured sign-in method is available. Check the office admission settings and identity storage.");
  }

  const app = express();

  // CORS: don't use wildcard `*` (so a logged-in user's other tabs/sites cannot
  // cross-origin read the API — roster PII, session claims). CONTRACT.md: "CORS
  // enabled for the Vite origin". When CORS_ORIGINS/CLIENT_APP_URL is set we honor
  // that exact allowlist (production). Otherwise we reflect any localhost/LAN
  // origin on the Vite dev (5173) or preview (4173) port — this keeps the
  // ship-tested flows working: dev, `vite preview`, and a teammate joining over
  // the LAN by IP (a real feature) — without ever opening the API to the wider web.
  const explicitOrigins = (process.env.CORS_ORIGINS ?? process.env.CLIENT_APP_URL ?? "")
    .split(",")
    .map((o) => o.trim())
    .map((o) => {
      try {
        return new URL(o).origin;
      } catch {
        return o;
      }
    })
    .filter(Boolean);
  const VITE_PORTS = new Set(["5173", "4173"]);
  const corsOrigin: cors.CorsOptions["origin"] = explicitOrigins.length
    ? explicitOrigins
    : (origin, cb) => {
        if (!origin) return cb(null, true); // same-origin / curl / server-to-server
        try {
          const u = new URL(origin);
          const localish =
            u.hostname === "localhost" ||
            u.hostname === "127.0.0.1" ||
            /^(10|127)\./.test(u.hostname) ||
            /^192\.168\./.test(u.hostname) ||
            /^172\.(1[6-9]|2\d|3[01])\./.test(u.hostname);
          return cb(null, localish && VITE_PORTS.has(u.port));
        } catch {
          return cb(null, false);
        }
      };
  app.use(cors({ origin: corsOrigin }));

  // Behind a vetted reverse proxy (the single-container prod deploy), trust the
  // forwarded chain so the rate limiter keys off the real client IP rather than
  // collapsing every user into the proxy's single bucket. Off by default.
  const trustProxy = trustProxyEnabled(process.env);
  if (trustProxy) app.set("trust proxy", true);

  // Bound ordinary source traffic, verified members and sign-in handoffs
  // independently; keep health and readiness probes exempt.
  app.use(
    "/api",
    createOfficeRateLimiter({
      verifySubject: token => container.authConfig.jwt.tryVerify(token)?.sub ?? null,
      capacity: Number(process.env.API_RATE_LIMIT ?? 60),
      windowMs: Number(process.env.API_RATE_WINDOW_MS ?? 60_000),
      trustProxy,
    }),
  );

  // Rate-limit before parsing. Layouts guard their larger JSON parser
  // separately so unrelated endpoints keep Express's normal body limit.
  app.use("/api/maps", createMapsRouter(container.layouts, container.authConfig));
  if (container.companySignIn) {
    app.use("/api/auth/company", createCompanyRouter(container.companySignIn));
  }
  app.use(express.json());

  // Admin REST (events / meetings / broadcast / users / health). The router
  // guards protected writes itself when AUTH_REQUIRED=true (open in dev).
  app.use("/api", createAdminRouter(deployment));

  app.use("/api/location", createLocationRouter({
    trustProxy,
    auth: container.authConfig,
    sync: container.floorSync,
    networks: container.floorLocation,
    secret: process.env.FLOOR_SYNC_SECRET?.trim(),
  }));

  // OAuth + session routes. With no providers configured the login/callback
  // routes 404 and /config reports an empty provider list (dev path unaffected).
  app.use(
    "/api/auth",
    createAuthRouter({
      config: container.authConfig,
      users: container.users,
      companySignIn: container.companySignIn,
      // greytHR login routes — present only when greytHR login is enabled.
      ...(container.greytHrAuth && container.greytHrLoginConfig
        ? {
            greytHrLogin: {
              service: container.greytHrAuth,
              subdomain: container.greytHrLoginConfig.subdomain,
            },
          }
        : {}),
      // Google Calendar connect flow — present only when Google OAuth creds are
      // set (else the calendar routes 404). Endpoint bases are env-overridable
      // so a local stub can stand in for Google.
      ...(container.googleCalConfigured
        ? {
            googleCalendar: {
              clientId: process.env.GOOGLE_CLIENT_ID!.trim(),
              clientSecret: process.env.GOOGLE_CLIENT_SECRET!.trim(),
              redirectBase: (process.env.OAUTH_REDIRECT_BASE ?? `http://localhost:${PORT}`).trim(),
              authBase: process.env.GOOGLE_AUTH_BASE ?? "https://accounts.google.com",
              tokenBase: process.env.GOOGLE_TOKEN_BASE ?? "https://oauth2.googleapis.com",
              tokens: container.googleTokenStore,
              resolveSessionUserId(sessionId: string): string | null {
                const room = container.registry.room;
                if (!room) return null;
                const p = room.listPlayers().find((pl) => pl.sessionId === sessionId);
                if (!p || p.isNpc) return null; // NPCs never connect a calendar
                return p.userId;
              },
            },
          }
        : {}),
    }),
  );

  // HR / GreytHR routes. Resolves a live sessionId -> the user behind it so the
  // client can never act for someone else. ONLY mounted when greytHR is actually
  // configured (GREYTHR_LOGIN_ENABLED). In zero-config dev there is no HR backend
  // (no mock adapter exists), so leaving /api/hr unmounted makes GET /api/hr/status
  // fall through to the /api 404 catch-all — which is exactly the signal the client
  // attendance widget self-hides on (404/!ok), instead of showing a check-in
  // button that 502s on every press.
  if (container.hrConfigured)
    app.use(
    "/api/hr",
    createHrRouter({
      attendance: container.attendance,
      hr: container.hr,
      portalUrl: container.hrPortalUrl,
      greytHrTenant: container.greytHrLoginConfig!.subdomain,
      // greytHR derives the employee from the session, so never resolve by email.
      resolveEmployeeByEmail: false,
      // Wire the auth gate so AUTH_REQUIRED actually enforces JWT identity on the
      // attendance routes in production (without this, the IDOR-closing guard is
      // never installed and identity falls back to the client-supplied sessionId).
      auth: {
        jwt: container.authConfig.jwt,
        required: container.authConfig.authRequired,
      },
      resolveSession(sessionId): SessionUser | null {
        const room = container.registry.room;
        if (!room) return null;
        const p = room.listPlayers().find((pl) => pl.sessionId === sessionId);
        if (!p) return null;
        // Ambient NPCs are not real users and must never touch HR (plan rule):
        // refuse to resolve an NPC sessionId to an attendance identity.
        if (p.isNpc) return null;
        // No real OAuth email on the dev path -> derive one so the mock yields
        // hits. When OAuth provides a real email, surface it here instead.
        return { userId: p.userId, name: p.name, email: emailForName(p.name) };
      },
    }),
  );

  // LiveKit SFU integration (audio/video for 10-12 concurrent participants).
  app.use(
    "/api/livekit",
    createLiveKitRouter({
      url: process.env.LIVEKIT_URL,
      apiKey: process.env.LIVEKIT_API_KEY,
      apiSecret: process.env.LIVEKIT_API_SECRET,
    }),
  );

  // Uniform JSON 404 for unmatched /api routes (every real handler returns
  // {error}). Registered AFTER the API routers but BEFORE the SPA fallback so an
  // unknown /api path is never served index.html nor the Express HTML 404 page.
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  // Static client (single-container production image). Registered LAST so the
  // SPA fallback never swallows /api routes. Off unless SERVE_CLIENT=true.
  if (shouldServeClient()) {
    mountStaticClient(app);
  }

  app.use(requestErrorHandler);

  const httpServer = createServer(app);

  const gameServer = new Server({
    logger: transportLogger,
    transport: new WebSocketTransport({
      server: httpServer,
      maxPayload: 5 * 1024 * 1024, // 5 MB (Ample headroom for signaling 12+ peers & board states)
    }),
    // Our lifecycle module owns SIGINT/SIGTERM; Colyseus's built-in handler
    // would race it and log "already_shutting_down" (seen in live logs).
    gracefullyShutdown: false,
  });

  if (process.env.OFFICE_ADMISSION_GATE_FILE !== undefined) {
    installAdmissionServerGate(httpServer, admission);
  }
  gameServer.define(ROOM_NAME, OfficeRoom);

  // Do not extend the already bounded startup with another awaited query.
  // The listener is initially live but unready (and a configured marker gate
  // remains closed) until an actual fresh durable connectivity observation.
  databaseMonitor?.start();
  // Keep the binding visible without disclosing host addresses.
  httpServer.listen(PORT, () => {
    console.log(`[PixelOffice] listening on all interfaces, port ${PORT} (ws room "${ROOM_NAME}", REST under /api)`);
  });

  // Graceful shutdown: broadcast a restart toast, drain Colyseus, close HTTP,
  // and end any datastore connections (best-effort), with an 8s hard-exit
  // failsafe (Reliability: recover from service restarts).
  // Colyseus 0.15 may resolve gracefullyShutdown even on an internal error.
  // The final callback runs only after rooms and transport have shut down.
  let drained = false;
  gameServer.onShutdown(() => { drained = true; });
  installShutdown({
    layouts: {
      beginDrain: () => {
        databaseMonitor?.stop();
        return container.layouts.beginDrain();
      },
      transportDrained: () => drained,
      releaseAfterDrain: () => container.layouts.releaseAfterDrain(),
    },
    gameServer,
    httpServer,
    getRoom: () => container.registry.room,
    closables: container.shutdownResources,
  });
}

void main().catch(error => {
  const message = error instanceof EnterpriseDatabaseConfigurationError || error instanceof EnterpriseStorageError
    ? error.message : "Server startup failed; check the local deployment configuration.";
  console.error("[PixelOffice] " + message);
  process.exitCode = 1;
});

function readPort(): number {
  const raw = process.env.PORT;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SERVER_PORT;
}
