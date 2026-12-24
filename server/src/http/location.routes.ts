import { timingSafeEqual } from "node:crypto";
import { TLSSocket } from "node:tls";
import { Router, type Request, type RequestHandler } from "express";
import { bearerToken, requireAuth, sessionOf } from "../auth/middleware";
import type { JwtService } from "../auth/jwt.service";
import type { FloorLocationAdapter } from "../location/floor-location.adapter";
import type { FloorSyncService } from "../location/floor-sync.service";
import { clientIp, createRateLimiter } from "./rate-limit";

export interface LocationRouterOptions {
  trustProxy: boolean;
  auth: { authRequired: boolean; jwt: JwtService };
  sync: FloorSyncService;
  networks: FloorLocationAdapter;
  secret?: string;
}

function isLoopback(peer: string): boolean {
  return peer === "::1" || peer === "127.0.0.1" || peer === "::ffff:127.0.0.1";
}

function secure(req: Request, trustProxy: boolean): boolean {
  if (req.socket instanceof TLSSocket && req.socket.encrypted) return true;
  if (trustProxy) return req.secure;
  // Only direct local development may use plain HTTP. A reverse proxy running
  // on this machine does not make a remote peer a loopback client.
  return isLoopback(req.socket.remoteAddress ?? "") && isLoopback(clientIp(req, trustProxy)) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname?.toLowerCase());
}

function matchesSecret(expected: string | undefined, supplied: unknown): boolean {
  if (!expected) return true;
  if (typeof supplied !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createLocationRouter(options: LocationRouterOptions): Router {
  const { auth, trustProxy, sync, networks } = options;
  const router = Router();
  const authenticate = requireAuth(auth.jwt);
  const browserAuth: RequestHandler = (req, res, next) => {
    if (auth.authRequired || req.headers.authorization) return authenticate(req, res, next);
    next();
  };

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!secure(req, trustProxy)) {
      res.status(403).json({ error: "HTTPS required" });
      return;
    }
    next();
  });

  router.post("/network", browserAuth, (req, res) => {
    const ticket = req.body?.ticket;
    const finish = typeof ticket === "string" && ticket.length === 43
      ? sync.claim(ticket, sessionOf(res)?.sub) : null;
    if (!finish) {
      res.status(409).json({ error: "Request a new network check" });
      return;
    }
    // The peer is consumed here, only after consent and identity validation.
    // A trusted proxy that omits the forwarding header is not the visitor.
    const peer = trustProxy && !req.ips.length ? undefined : clientIp(req, trustProxy);
    const place = networks.classify(peer);
    const accepted = finish(place === "OFFICE"
      ? { place, floorId: networks.detectFloorId(peer) ?? undefined }
      : place === "REMOTE" ? { place } : null);
    res.status(accepted ? 200 : 409).json({ ok: accepted });
  });

  // The short exchange is more tightly limited than normal authenticated polls.
  const exchangeLimit = createRateLimiter({ capacity: 10, windowMs: 60_000, trustProxy });
  router.post("/pair", exchangeLimit, (req, res) => {
    const body = req.body;
    if (!matchesSecret(options.secret, body?.secret)) {
      res.status(403).json({ error: "Deployment authorization required" });
      return;
    }
    const token = typeof body?.code === "string" && body.code.length <= 32 ? sync.exchange(body.code) : null;
    if (!token) {
      res.status(401).json({ error: "Pairing required" });
      return;
    }
    res.json({ token });
  });

  router.post("/floor-report", (req, res) => {
    const body = req.body;
    if (!matchesSecret(options.secret, body?.secret)) {
      res.status(403).json({ error: "Deployment authorization required" });
      return;
    }
    const token = bearerToken(req);
    if (!token || token.length !== 43) {
      res.status(401).json({ error: "Pairing required" });
      return;
    }
    const sequence = body?.sequence;
    const unknown = body?.unavailable === true && body?.ssid === undefined;
    const observed = body?.unavailable === undefined && typeof body?.ssid === "string" &&
      body.ssid.length <= 128 && body.ssid.trim().length > 0;
    if (!Number.isSafeInteger(sequence) || sequence < 1 || (!unknown && !observed)) {
      res.status(400).json({ error: "Invalid observation" });
      return;
    }
    if (!sync.report(token, sequence, unknown ? null : body.ssid)) {
      res.status(401).json({ error: "Pairing required" });
      return;
    }
    res.json({ ok: true });
  });
  return router;
}
