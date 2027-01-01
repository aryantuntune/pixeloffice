import { randomUUID } from "node:crypto";
import { Router, json, type Request, type RequestHandler, type Response } from "express";
import { BuildingParseError, isLayoutId, isLayoutStoreId, LAYOUT_LIMITS, STUDIO_OFFICE_HEADER, type StudioOffice, type LayoutOverview, type StudioActive } from "@pixeloffice/shared";
import type { AuthConfig } from "../auth/auth-config";
import { createAdminGuard, requireAuth } from "../auth/middleware";
import { LayoutCompatibilityError, LayoutConflict, LayoutRequestError } from "../maps/layout-repository";
import { LayoutStorageError } from "../maps/layout-store";
import type { LiveLayouts } from "../maps/live-layout.service";
import { activeGeometry } from "../maps/layout-protocol";
import { canPublish, publishFromStudio, type PublishingOffice } from "./publication";

type DraftAccess = Pick<LiveLayouts, "active" | "drafts" | "draftStoreId">;
type MapAuth = Pick<AuthConfig, "jwt" | "authRequired">;

function planId(value: unknown): string {
  if (!isLayoutId(value)) {
    throw new LayoutRequestError("INVALID_REQUEST");
  }
  return value;
}

function handle(action: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    void action(req, res).catch((error: unknown) => {
      if (error instanceof BuildingParseError) {
        res.status(400).json({ code: "INVALID_LAYOUT", error: "Invalid layout", details: error.errors });
      } else if (error instanceof LayoutConflict) {
        res.status(409).json({
          code: error.code, currentRevision: error.currentRevision,
          error: "The saved revision changed. Keep your work and reload or save a copy.",
        });
      } else if (error instanceof LayoutCompatibilityError) {
        res.status(409).json({
          code: error.code, error: "The stored layout needs a compatible server. Keep your work and contact the office administrator.",
        });
      } else if (error instanceof LayoutRequestError) {
        if (error.code === "UPGRADE_REQUIRED") upgrade(res);
        else if (error.code === "NOT_FOUND") res.status(404).json({ code: error.code, error: "Layout not found" });
        else res.status(400).json({ code: error.code, error: "Invalid layout request" });
      } else if (error instanceof LayoutStorageError) {
        res.set("Retry-After", "2").status(503).json({
          code: "STORAGE_UNAVAILABLE", error: "Cannot confirm the saved layout. Keep your work and refresh before retrying.",
        });
      } else next(error);
    });
  };
}

function upgrade(res: Response) {
  res.status(409).json({
    code: "UPGRADE_REQUIRED", error: "Export your work and refresh Map Studio to use versioned drafts and explicit publication.",
  });
}

/** Default boot exposes the draft API only. No request or environment
 * setting can turn publication on in this rollout stage. */
export function createMapsRouter(layouts: DraftAccess, auth: MapAuth): Router {
  const storeId = layouts.draftStoreId ?? randomUUID();
  if (!isLayoutStoreId(storeId)) throw new Error("Drafts require a valid office identity.");
  return routes(layouts, auth, storeId);
}

/** Opt in at server composition only after all handoff safeguards ship. */
export function createPublishingMapsRouter(
  layouts: PublishingOffice & Pick<LiveLayouts, "publicationStoreId">, auth: MapAuth,
): Router {
  const storeId = layouts.publicationStoreId;
  if (!isLayoutStoreId(storeId)) throw new Error("Publishing requires a valid office identity.");
  return routes(layouts, auth, storeId, layouts);
}

function routes(layouts: DraftAccess, auth: MapAuth, storeId: string, publisher?: PublishingOffice): Router {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });

  // One immutable read. A draft write can never change this response.
  if (auth.authRequired) router.get("/active", requireAuth(auth.jwt));
  router.get("/active", (req, res) => {
    const { building, revision } = layouts.active;
    res.json({ building: activeGeometry(building, req.query.windowWeave === "1"), revision, ...(publisher && { storeId }) });
  });

  router.use(createAdminGuard(auth.jwt, auth.authRequired));
  // Only authenticated editors (or zero-config dev) reach the large parser.
  // The shared codec also caps the normalized document itself at 4 MiB.
  const document = json({ limit: LAYOUT_LIMITS.bytes + 1024 });
  const { drafts } = layouts;

  function matches(value: unknown, res: Response): boolean {
    // Earlier documented clients send only expectedDraftRevision.
    if (value === undefined || value === storeId) return true;
    if (!isLayoutStoreId(value)) {
      res.status(400).json({ code: "INVALID_REQUEST", error: "Invalid layout store ID." });
    } else {
      res.status(409).json({
        code: "STORE_CHANGED", error: "Draft storage changed. Keep your edits and reopen the draft or save a new copy.",
      });
    }
    return false;
  }

  const office: StudioOffice = publisher ? "publishing" : "draft";
  router.use((req, res, next) => {
    if (!matches(req.query.storeId, res)) return;
    // Standalone managers and earlier clients retain their own HTTP access.
    // Room clients must name the right composition *before* any repository
    // work. Only an older draft-only admission can discover its ID on a read.
    const mode = req.query.office;
    if (mode !== undefined) {
      if (mode !== "draft" && mode !== "publishing") {
        res.status(400).json({ code: "INVALID_REQUEST", error: "Invalid office type." });
        return;
      }
      const discover = mode === "draft" && req.method === "GET" &&
        (req.path === "/" || req.path === "/studio/active");
      if (mode !== office || (!discover && req.query.storeId === undefined)) {
        res.status(409).json({ code: "STORE_CHANGED", error: "The office changed. Export your edits and reopen the office." });
        return;
      }
      res.set(STUDIO_OFFICE_HEADER, office);
      res.append("Access-Control-Expose-Headers", STUDIO_OFFICE_HEADER);
    }
    next();
  });

  router.get("/studio/active", (_req, res) => {
    // Capture the plan, geometry and both revisions from one immutable read.
    const active = layouts.active;
    const snapshot: StudioActive = { ...active, storeId, storageMode: drafts.mode };
    res.json(snapshot);
  });

  router.get("/", handle(async (_req, res) => {
    const plans = await drafts.plans();
    const active = layouts.active;
    const result: LayoutOverview = {
      maps: plans.map(plan => ({ ...plan, active: active.id === plan.id })),
      activeId: active.id, activeRevision: active.revision, activeDraftRevision: active.draftRevision, storeId,
      storageMode: drafts.mode, publicationEnabled: !!publisher && canPublish(publisher),
    };
    res.json(result);
  }));

  // Query parameters preserve opaque IDs including slashes, dots and "active".
  async function readDraft(value: unknown, res: Response) {
    const draft = await drafts.draft(planId(value));
    if (!draft) throw new LayoutRequestError("NOT_FOUND");
    res.json({ ...draft, storeId });
  }
  router.get("/draft", handle((req, res) => readDraft(req.query.id, res)));
  router.get("/history", handle(async (req, res) => {
    const id = planId(req.query.id);
    res.json({ id, storeId, history: await drafts.history(id) });
  }));
  router.put("/draft", document, handle(async (req, res) => {
    if (!matches(req.body?.storeId, res)) return;
    const draft = await drafts.save(req.body?.building, req.body?.expectedDraftRevision);
    res.status(draft.draftRevision === 1 ? 201 : 200).json({ ...draft, storeId });
  }));
  router.post("/restore", json({ limit: 4096 }), handle(async (req, res) => {
    if (!matches(req.body?.storeId, res)) return;
    const draft = await drafts.restore(planId(req.body?.id), req.body.revision, req.body.expectedDraftRevision);
    res.json({ ...draft, storeId });
  }));

  if (publisher) {
    router.post("/publish", json({ limit: 4096 }), handle((req, res) =>
      publishFromStudio(publisher, storeId, req.body, res)));
  }

  // Compatibility for old Studio clients. A raw POST may create a new
  // draft, never overwrite an existing one or change the live layout.
  router.get("/:id", handle((req, res) => readDraft(req.params.id, res)));
  router.post("/", document, handle(async (req, res) => {
    let rawDocument: unknown = req.body;
    // Only the already supported, validated transport field may be removed
    // from this raw legacy document. Do not unwrap or project other keys.
    if (req.body && typeof req.body === "object" && !Array.isArray(req.body) && Object.hasOwn(req.body, "storeId")) {
      if (!matches(req.body.storeId, res)) return;
      const { storeId: _observed, ...raw } = req.body;
      rawDocument = raw;
    }
    let saved;
    try {
      saved = await drafts.save(rawDocument, 0);
    } catch (error) {
      if (error instanceof LayoutConflict) return upgrade(res);
      throw error;
    }
    const { building, draftRevision } = saved;
    res.status(201).json({
      id: building.id, name: building.name, draftRevision, storeId,
      floors: building.floors.map(({ id, name, index }) => ({ id, name, index })),
    });
  }));
  router.post("/:id/activate", (_req, res) => upgrade(res));
  router.use((_req, res) => { res.status(404).json({ error: "Layout route not found" }); });
  return router;
}
