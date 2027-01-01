import { floorById, parseBuilding, type Floor, type PlayerSnapshot, type TilePos } from "@pixeloffice/shared";
import { arrivalTiles, displayFloor, onFloor } from "./floor-display";
import type { Store } from "./ui/state";
import { matchesPublication, type ActivePlan } from "./live-floor";

export interface FloorFrame {
  floor: Floor;
  arrivals: readonly TilePos[];
  self: PlayerSnapshot;
  others: PlayerSnapshot[];
}

export interface FloorRenderer {
  setFloorPending(pending: boolean): void;
  /** Read the frame at the actual swap, which can be after a camera fade. */
  setActiveFloor(read: () => FloorFrame | null, done: (built: boolean) => void): void;
}

async function fetchActive(base: string, token: string | null, signal: AbortSignal):
  Promise<{ building: unknown; revision?: number; storeId?: string }> {
  const response = await fetch(`${base}/api/maps/active?windowWeave=1`, {
    signal,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Map unavailable");
  return response.json();
}

export async function fetchBuilding(base: string, token: string | null, signal: AbortSignal): Promise<ActivePlan> {
  const { building, revision, storeId } = await fetchActive(base, token, signal);
  return { building: parseBuilding(building), revision, storeId };
}

export type FloorPhase =
  | { phase: "pending"; floorName?: string }
  | { phase: "unavailable"; retry: boolean }
  | { phase: "accepted" };

interface FloorViewOptions {
  store: Store;
  /** Recheck connection and session handles even before teardown has run. */
  isActive(): boolean;
  load(signal: AbortSignal): Promise<ActivePlan>;
  onPhase(state: FloorPhase): void;
}

/** Only the room's current summary can name a floor before it is built. */
function pendingFloor(store: Store): FloorPhase {
  const { building } = store.get();
  const id = store.self()?.floorId;
  if (!id || !Array.isArray(building?.floors)) return { phase: "pending" };
  const matches = building.floors.filter(f => f?.id === id);
  const name = matches.length === 1 ? matches[0].name : undefined;
  return typeof name === "string" && name.trim()
    ? { phase: "pending", floorName: name.trim() }
    : { phase: "pending" };
}

/** One per WELCOME. A floor change can reuse geometry, a publication cannot. */
export class FloorView {
  private game?: FloorRenderer;
  private request?: { controller: AbortController; result: Promise<ActivePlan> };
  private transition = 0;
  private disposed = false;

  constructor(private readonly options: FloorViewOptions) {}

  /** The legacy map is built by the scene itself. Its ready signal is the
   * acceptance boundary. A modern welcome still needs the active plan. */
  attach(game: FloorRenderer): void {
    if (this.disposed || this.game || !this.options.isActive()) return;
    this.game = game;
    const { store, onPhase } = this.options;
    if (store.get().floor && !store.requiresBaseline) {
      onPhase({ phase: "accepted" });
    }
  }

  private invalidate(): void {
    this.request?.controller.abort();
    this.request = undefined;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.transition++;
    this.invalidate();
    this.game?.setFloorPending(true);
    this.options.store.invalidateFloor();
  }

  async show(reason: "welcome" | "floor" | "publication" | "retry"): Promise<void> {
    const { store, isActive, load, onPhase } = this.options;
    if (this.disposed || !isActive()) return;
    const game = this.game;
    const transition = ++this.transition;
    const floorId = store.self()?.floorId;
    const expected = store.get().building;
    const owns = () => !this.disposed && isActive() && game === this.game &&
      transition === this.transition && store.self()?.floorId === floorId && store.get().building === expected;
    const current = () => owns() && !store.requiresBaseline;

    // A floor or publication can arrive during engine startup. Update the
    // destination immediately and let the ready renderer load the latest one.
    if (game) {
      game.setFloorPending(true);
      if (!owns()) return;
      store.invalidateFloor();
      if (!owns()) return;
    }
    if (store.requiresBaseline || (game && floorId === undefined)) {
      this.invalidate();
      if (owns()) onPhase({ phase: "unavailable", retry: !store.requiresBaseline });
      return;
    }
    onPhase(pendingFloor(store));
    if (!game || floorId === undefined || !current()) return;
    if (reason === "publication" || reason === "retry") this.invalidate();

    // The promise is the cache. A late older request cannot overwrite the
    // newer result or clear its pending promise, even if fetch ignores abort.
    if (!this.request) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);
      const result = load(controller.signal).finally(() => clearTimeout(timeout));
      this.request = { controller, result };
    }
    const request = this.request;
    const plan = await request.result.catch(() => null);
    if (!current() || request !== this.request) return;
    const failed = () => {
      this.invalidate();
      if (current()) onPhase({ phase: "unavailable", retry: true });
    };
    // Even a newer HTTP result is unsafe until its room snapshot arrives.
    // A newer broadcast will start its own fetch, or the user can retry.
    if (!plan || !matchesPublication(plan, expected)) return failed();
    const { building } = plan;
    const selected = floorById(building, floorId);
    if (!selected) return failed();
    if (expected?.storeId && (!Array.isArray(expected.floors) || !expected.floors.some(f => f?.id === floorId))) {
      return failed();
    }

    const floor = displayFloor(building, selected);
    let complete = false;
    const done = (built: boolean) => {
      if (complete || !current()) return;
      complete = true;
      if (!built) return failed();
      store.acceptFloor(floor);
      if (!current() || store.get().floor !== floor) return;
      game.setFloorPending(false);
      if (current() && store.get().floor === floor) onPhase({ phase: "accepted" });
    };
    try {
      game.setActiveFloor(() => {
        const self = store.self();
        if (!current() || complete || !self || !onFloor(floor, self)) return null;
        return { floor, arrivals: arrivalTiles(building, floor.id), self,
          others: store.otherPlayers().filter(p => onFloor(floor, p)) };
      }, done);
    } catch {
      done(false);
    }
  }
}
