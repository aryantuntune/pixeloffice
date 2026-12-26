import { isLayoutStoreId } from "@pixeloffice/shared";
import type { Building, BuildingSummary, BuildingUpdatedPayload, MovePayload, PlayerTeleportedPayload } from "@pixeloffice/shared";
import type { Store } from "./ui/state";

/** HTTP gives geometry. The ordered room stream owns the revision, who is
 * here and where we are. Never advance either side from the other. */
export interface ActivePlan {
  building: Building;
  storeId?: string;
  revision?: number;
}

function validRevision(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

/** Matching names, plan IDs and revisions can describe different geometry
 * on two independent boots. Only a new welcome may change the binding. */
function sameStore(expected: string | undefined, received: string | undefined): boolean {
  return expected === received && (expected === undefined || isLayoutStoreId(expected));
}

export function matchesPublication(plan: ActivePlan, expected: BuildingSummary | null): boolean {
  if (!sameStore(expected?.storeId, plan.storeId)) return false;
  if (expected && expected.id !== plan.building.id) return false;
  if (expected?.revision === undefined) return plan.revision === undefined && plan.storeId === undefined;
  return validRevision(expected.revision) && plan.revision === expected.revision;
}

/** Consume the baseline immediately, including while Phaser is starting. A
 * later PLAYER_LEFT, teleport, event or portal must win over this snapshot.
 * Only an explicit FLOOR_CHANGED is allowed to change a person's floor. */
export function receivePublication(store: Store, update: BuildingUpdatedPayload): boolean {
  const { activeBuildingId, building, floor } = update;
  const current = store.get().building;
  const previous = current?.revision;
  const revision = building?.revision;
  const compatible = sameStore(current?.storeId, building?.storeId);
  const consistent = activeBuildingId && (!building || activeBuildingId === building.id) &&
    (!floor || floor.selfFloorId === store.self()?.floorId);

  if (revision !== undefined) {
    if (!validRevision(revision)) return false;
    if (compatible && previous !== undefined && revision <= previous) return false;
    // Another boot has an unrelated counter. Do not import its revision or
    // roster. A later complete baseline from our own room can resume play.
    if (!compatible || !consistent || !floor) {
      store.requireBaseline(compatible ? revision : previous ?? 0);
      return false;
    }
    if (!store.canResumeAt(revision)) return false;
  } else if (!compatible || !consistent || previous !== undefined || store.requiresBaseline) {
    // An unversioned broadcast cannot replace a versioned baseline.
    return false;
  }

  // Old servers sent only the plan ID or a floor list and no roster.
  const summary = building ?? { id: activeBuildingId, name: "", floors: [] };
  if (floor) store.changeFloor(floor, summary);
  else store.invalidateFloor(summary);
  return true;
}

/** A step sent on the old floor can be rejected after our new baseline.
 * Do not rewind a subsequent prediction. Seat changes and corrections to
 * the current view always take effect, even during a pending fetch. */
export function receiveTeleport(store: Store, message: PlayerTeleportedPayload): boolean {
  const { sessionId, x, y, supersededBy } = message;
  if (supersededBy && sessionId === store.get().selfId &&
      store.get().building?.revision === supersededBy.revision &&
      store.self()?.floorId === supersededBy.floorId) return false;
  store.teleportPlayer(sessionId, x, y);
  return true;
}

/** Claim only the accepted frame. A pending frame has no usable geometry. */
export function localStep(store: Store, move: MovePayload): MovePayload | null {
  const { floor, building } = store.get();
  if (!floor || store.self()?.floorId !== floor.id) return null;
  const layoutRevision = building?.revision;
  if (layoutRevision === undefined) return move;
  return { ...move, layoutRevision, floorId: floor.id };
}
