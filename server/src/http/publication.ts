import type { Response } from "express";
import { BuildingParseError, isStudioPublish, type StudioPublication } from "@pixeloffice/shared";
import { LayoutConflict, LayoutRequestError } from "../maps/layout-repository";
import { LayoutStorageError } from "../maps/layout-store";
import { LiveLayoutConflict } from "../maps/live-dependencies";
import { LayoutAlreadyActive, PublicationBusy, type LiveLayouts } from "../maps/live-layout.service";

/** Deliberately requires the process admission guard in addition to publish. */
export interface PublishingOffice extends Pick<LiveLayouts, "active" | "drafts" | "publish"> {
  readonly admitting: boolean;
}

export function canPublish(office: PublishingOffice): boolean {
  return office.admitting && office.drafts.mode !== "degraded";
}

const occupied: Record<LiveLayoutConflict["reason"], string> = {
  POSITION: "Keep the occupied floor and a usable route to its entrance.",
  HOME: "Keep reserved desks and their return paths available.",
  ROOM: "Keep the room boundaries around occupied tiles.",
  MEETING: "Keep the reserved meeting space and its seating.",
  EVENT: "Keep the space for an ongoing event.",
  GAME: "Keep the occupied table and a clear approach to it.",
  BOARD: "Keep the open whiteboard and its access.",
  CALL: "Keep the room while a call is in progress.",
};

function blocked(res: Response, reason: LiveLayoutConflict["reason"], floorId?: string) {
  // Never serialize a dependency, tile, name, area or original exception.
  res.status(409).json({ code: "LAYOUT_IN_USE", reason, floorId, error: occupied[reason] });
}

function unavailable(res: Response) {
  res.status(503).json({
    code: "PUBLICATION_DISABLED", error: "Publishing is unavailable. Keep your draft and check office storage.",
  });
}

/** The request contains a saved version, never the local document. The
 * coordinator owns validation, receipt replay, preflight and live adoption. */
export async function publishFromStudio(office: PublishingOffice, storeId: string, input: unknown, res: Response) {
  if (!isStudioPublish(input)) throw new LayoutRequestError("INVALID_REQUEST");
  if (input.storeId !== storeId) {
    res.status(409).json({ code: "STORE_CHANGED", error: "Storage changed. Reopen the saved draft and review it again." });
    return;
  }
  if (!canPublish(office)) return unavailable(res);

  const { id, expectedDraftRevision, expectedActiveRevision, operationId } = input;
  try {
    const { applied, receipt } = await office.publish({ id, expectedDraftRevision, expectedActiveRevision, operationId });
    const result: StudioPublication = { storeId, applied, receipt };
    res.json(result);
  } catch (error) {
    if (error instanceof LiveLayoutConflict) return blocked(res, error.reason, error.floorId);
    if (error instanceof LayoutRequestError) {
      if (error.code === "OCCUPIED") return blocked(res, "POSITION", error.floorId);
      if (error.code === "PUBLICATION_DISABLED") return unavailable(res);
      if (error.code === "MULTIPLE_PROCESSES") {
        res.status(409).json({ code: error.code, error: "More than one office process is registered. Contact the operator." });
        return;
      }
    }
    if (error instanceof LayoutAlreadyActive) {
      res.status(409).json({ code: "ALREADY_ACTIVE", currentRevision: error.revision, error: "This layout is already live." });
    } else if (error instanceof LayoutConflict) {
      const message = {
        ACTIVE_CONFLICT: "The live office changed. Review the new version first.",
        DRAFT_CONFLICT: "The saved draft changed. Reopen it before publishing.",
        OPERATION_CONFLICT: "This publish request already belongs to another version. Review the live office.",
      }[error.code];
      res.status(409).json({ code: error.code, currentRevision: error.currentRevision, error: message });
    } else if (error instanceof BuildingParseError) {
      res.status(422).json({ code: "INVALID_LAYOUT", error: "Fix the layout checks, then save and review the draft again." });
    } else if (error instanceof PublicationBusy || error instanceof LayoutStorageError) {
      const code = error instanceof PublicationBusy ? "PUBLICATION_BUSY" :
        error.uncertain ? "PUBLICATION_UNCONFIRMED" : "STORAGE_UNAVAILABLE";
      res.set("Retry-After", "2").status(503).json({
        code, error: "Publication has not been confirmed. Retry the same request to check the result.",
      });
    } else throw error;
  }
}
