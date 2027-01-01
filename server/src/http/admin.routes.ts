// ---------------------------------------------------------------------------
// Admin REST API (mounted at /api). Plain Express router.
//
// The HTTP layer verifies the session and role. Calendar and recipient rules
// live in the scheduler, shared by the member and administrator interfaces.
// ---------------------------------------------------------------------------

import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import {
  areaAt, presenceForWire,
  floorById,
  type Floor,
  type SocialEventType,
  type ToastPayload,
} from "@pixeloffice/shared";
import { container } from "../container";
import { createDeploymentReadiness, type DeploymentReadiness } from "../deployment/readiness";
import { EventCreationPaused, EventVenueUnavailable, InvalidEventDuration, isSocialEventType } from "../events/event.service";
import { bearerToken, createAdminGuard, requireAuth, sessionOf } from "../auth/middleware";
import { MeetingRequestError } from "../meetings/scheduler";

const MAX_BROADCAST = 500;
const DEFAULT_EVENT_MINUTES = 15;

/** Human-readable default titles per social event type. */
const EVENT_TITLES: Record<SocialEventType, string> = {
  COFFEE_BREAK: "Coffee Break",
  TEA_BREAK: "Tea Break",
  TEAM_GATHERING: "Team Gathering",
  TOWN_HALL: "Town Hall",
};

export function createAdminRouter(
  deployment: DeploymentReadiness = createDeploymentReadiness(process.env, container),
): Router {
  const router = Router();

  // Admin-only gate. NO-OP when AUTH_REQUIRED is unset (dev console stays open);
  // becomes requireRole('admin') (401 then 403) when AUTH_REQUIRED=true. The
  // policy lives in one place — the services below stay auth-agnostic.
  const guard = createAdminGuard(
    container.authConfig.jwt,
    container.authConfig.authRequired,
  );
  const memberGuard = createMeetingGuard();

  // GET /api/health -------------------------------------------------------
  // Always open: container/load-balancer probes must never require a token.
  router.get("/health", (_req: Request, res: Response) => {
    res.set("Cache-Control", "no-store").json({ ok: true, ready: deployment.status().ready });
  });

  // A configured fallback can serve its own temporary office but must not
  // receive traffic intended for a registered, durable office.
  router.get("/ready", (_req: Request, res: Response) => {
    const ready = deployment.status().ready;
    res.set("Cache-Control", "no-store").status(ready ? 200 : 503).json({ ready });
  });

  // GET /api/users — connected players with presence + current area --------
  router.get("/users", guard, (_req: Request, res: Response) => {
    res.set("Cache-Control", "private, no-store");
    const active = container.layouts.active;
    const rows = container.registry.roster(active.revision);
    if (rows === null) {
      res.status(503).json({ error: "Office roster unavailable" });
      return;
    }
    // Resolve each player's area against THEIR OWN floor map — not a single
    // hard-coded floor. A player at (24,19) on the ground floor and one at
    // (24,19) on Floor 2 sit in different rooms; using one map for everyone
    // mislabels every off-floor player and all ground-floor NPCs. The active
    // building owns every floor's geometry (the room joined the same building).
    const building = active.building;
    // The default floor id the room uses when a snapshot omits floorId.
    const defaultFloorId = (building.floors.find(f => f.index === 0) ?? building.floors[0]).id;
    const floorCache = new Map<string, Floor | null>();
    const resolveFloor = (id: string): Floor | null => {
      const cached = floorCache.get(id);
      if (cached !== undefined) return cached;
      const floor = floorById(building, id);
      floorCache.set(id, floor);
      return floor;
    };

    const users = rows.map(({ roomKey, player: p }) => {
      const floorId = p.floorId ?? defaultFloorId;
      const floor = resolveFloor(floorId);
      const area = floor && areaAt(floor, p.x, p.y);
      return {
        // Room-local ambient IDs repeat. Disambiguate only NPC presentation;
        // never feed this display identifier back into any identity resolver.
        sessionId: p.isNpc ? `npc:${roomKey}:${p.sessionId}` : p.sessionId,
        userId: p.userId,
        name: p.name,
        department: p.department,
        avatarId: p.avatarId,
        x: p.x,
        y: p.y,
        ...presenceForWire(p),
        area: area ? area.name : "Hallway",
        // Per-player floor so an admin can disambiguate same-coordinate players
        // on different floors. Additive fields (backward-compatible).
        floorId,
        floor: floor ? floor.name : floorId,
        // Surface ambient NPCs so admin tooling can distinguish them from real
        // users. Omitted (not false) for humans to keep the shape minimal and
        // backward-compatible.
        ...(p.isNpc ? { isNpc: true } : {}),
      };
    });
    res.json({ users });
  });

  // POST /api/events { type, title?, durationMinutes? } --------------------
  router.post("/events", guard, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const type = body.type;
    if (!isSocialEventType(type)) {
      res.status(400).json({ error: "Invalid or missing event type" });
      return;
    }
    const title =
      typeof body.title === "string" && body.title.trim().length > 0
        ? body.title.trim()
        : EVENT_TITLES[type];
    const durationMinutes = positiveNumber(body.durationMinutes, DEFAULT_EVENT_MINUTES);

    // The room's "created" listener handles broadcasting + the toast.
    try {
      const event = container.events.createEvent(type, title, durationMinutes, Date.now());
      res.status(201).json({ event });
    } catch (error) {
      if (error instanceof EventVenueUnavailable || error instanceof InvalidEventDuration) {
        res.status(400).json({ error: error.message });
      } else if (error instanceof EventCreationPaused) {
        res.set("Retry-After", "1").status(503).json({ code: "EVENT_CREATION_PAUSED", error: error.message });
      } else throw error;
    }
  });

  // POST /api/broadcast { message } ---------------------------------------
  router.post("/broadcast", guard, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (message.length === 0) {
      res.status(400).json({ error: "message is required" });
      return;
    }
    // Cap length before fanning out to every client (amplification guard).
    if (message.length > MAX_BROADCAST) {
      res.status(400).json({ error: "message too long" });
      return;
    }
    const toast: ToastPayload = { message, kind: "broadcast", purpose: "announcement" };
    const result = container.registry.enqueueToast(toast);
    if (result.accepted === 0) {
      res.status(503).json({ error: "No active recipient confirmed announcement acceptance" });
      return;
    }
    // No recipients, activities or message contents in acknowledgement.
    res.status(202).json({ ok: true, partial: result.partial });
  });

  router.get("/meetings/rooms", memberGuard, (_req, res) => {
    res.set("Cache-Control", "private, no-store").json({ rooms: container.meetingRooms.list() });
  });

  // An explicit recipientMode is required from the new scheduler UI.
  // Older API callers retain their original absent/empty list convention.
  router.post("/meetings", memberGuard, async (req: Request, res: Response, next: NextFunction) => {
    res.set("Cache-Control", "private, no-store");
    try {
      const result = await container.scheduler.schedule(req.body ?? {}, sessionOf(res), Date.now());
      res.status(201).json(result);
    } catch (error) {
      if (error instanceof MeetingRequestError) res.status(400).json({ error: error.message });
      else next(error);
    }
  });

  return router;
}

function createMeetingGuard(): RequestHandler {
  if (container.authConfig.authRequired) return requireAuth(container.authConfig.jwt);
  return (_req: Request, res: Response, next: NextFunction): void => {
    const token = bearerToken(_req);
    const session = token ? container.authConfig.jwt.tryVerify(token) : null;
    if (session) res.locals.session = session;
    next();
  };
}

function positiveNumber(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
