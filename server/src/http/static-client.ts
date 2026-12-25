// ---------------------------------------------------------------------------
// Static client serving (opt-in via SERVE_CLIENT=true, off by default).
//
// In dev the Vite server (:5173) serves the client and the zero-config path is
// untouched. In a single-container production image we build the client to
// client/dist and let Express serve those files from the same origin/port as
// the API + ws transport. This is a SPA so unknown non-/api GET routes fall
// back to index.html.
//
// The integrator mounts this in index.ts only when SERVE_CLIENT is enabled, so
// `npm run dev` with no env vars never touches the filesystem here.
// ---------------------------------------------------------------------------

import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Express, type NextFunction, type Request, type Response } from "express";

export interface StaticClientOptions {
  /** Absolute path to the built client (client/dist). Auto-detected if omitted. */
  distDir?: string;
  /** Enterprise startup requires an actually readable, nonempty regular entry. */
  requireReadableEntry?: boolean;
  /** Logger for startup status and warnings. Default: console. */
  logger?: Pick<Console, "log" | "warn">;
}

/** Read SERVE_CLIENT as a boolean (truthy: "true"/"1"/"yes"). */
export function shouldServeClient(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.SERVE_CLIENT ?? "").trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}

/** Resolve the default client/dist location relative to this compiled module. */
export function defaultDistDir(): string {
  // server/src/http/static-client.ts -> repo root is three levels up from src/http.
  const here = path.dirname(fileURLToPath(import.meta.url));
  // here = .../server/src/http  ->  ../../.. = repo root
  return path.resolve(here, "../../../client/dist");
}

/** The same opt-in predicate used by standalone and actual runtime startup. */
export function requiresEnterpriseStaticClient(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OFFICE_DEPLOYMENT_PROFILE === "enterprise" && shouldServeClient(env);
}

export const ENTERPRISE_STATIC_CLIENT_ERROR =
  "Enterprise mode requires a readable, nonempty regular client/dist/index.html when SERVE_CLIENT is enabled. Verify the requested client build or explicitly select API-only deployment.";

/** Verify the exact opened file, not merely a path or permission bit. Do not
 * block opening a FIFO, read a nonregular entry, or read an unbounded file. */
function readableEntry(indexHtml: string): boolean {
  try {
    const fd = openSync(indexHtml, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      return fstatSync(fd).isFile() && readSync(fd, Buffer.alloc(1), 0, 1, 0) === 1;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** No filesystem check for demo/legacy or deliberately API-only enterprise. */
export function enterpriseStaticClientError(
  env: NodeJS.ProcessEnv = process.env, distDir = defaultDistDir(),
): string | undefined {
  if (requiresEnterpriseStaticClient(env) && !readableEntry(path.join(distDir, "index.html"))) {
    return ENTERPRISE_STATIC_CLIENT_ERROR;
  }
}

/**
 * Mount static client serving on the given Express app. Call AFTER the /api
 * router so API routes always win. Returns true if mounted, false if the dist
 * entry was unavailable. Legacy/demo retains its warning and fallback;
 * enterprise must treat a failed requested mount as a startup failure.
 *
 * IMPORTANT: register this last — the SPA fallback matches all remaining GETs.
 */
export function mountStaticClient(app: Express, options: StaticClientOptions = {}): boolean {
  try {
    const log = options.logger ?? console;
    const distDir = options.distDir ?? defaultDistDir();
    const indexHtml = path.join(distDir, "index.html");

    if (options.requireReadableEntry) {
      // Recheck after asynchronous storage initialization. A previous preflight
      // receipt is not proof that the same entry remains available at startup.
      if (!readableEntry(indexHtml)) return false;
    } else if (!existsSync(indexHtml)) {
      log.warn("[static-client] build missing. Run npm run build -w client before serving.");
      return false;
    }

    // Serve hashed assets with normal static caching; index.html is handled by
    // the fallback (no cache there so new deploys are picked up).
    app.use(express.static(distDir, { index: false }));

    // SPA fallback: any GET that isn't an /api route serves index.html so client
    // routing works on refresh. Non-GET and /api requests are left untouched.
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== "GET") return next();
      if (req.path.startsWith("/api")) return next();
      res.sendFile(indexHtml);
    });

    log.log("[static-client] serving client build");
    return true;
  } catch (error) {
    // A strict requested mount may also fail while constructing/registering
    // middleware. Treat even partial registration as failure; the integrator
    // will never bind this app and will drain the actual durable registration.
    if (options.requireReadableEntry) return false;
    throw error;
  }
}
