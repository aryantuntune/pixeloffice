import { floorById, parseBuilding, type Building, type Floor, type PlayerSnapshot } from "@pixeloffice/shared";
import type { Store } from "./ui/state";

export interface FloorFrame {
  floor: Floor;
  self: PlayerSnapshot;
  others: PlayerSnapshot[];
}

export interface FloorRenderer {
  setFloorPending(pending: boolean): void;
  /** Read the frame at the actual swap, which can be after a camera fade. */
  setActiveFloor(read: () => FloorFrame | null): void;
}

export async function fetchLayout(base: string, token: string | null, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`${base}/api/maps/active`, {
    signal,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Map unavailable");
  return (await response.json()).building;
}

export async function fetchBuilding(base: string, token: string | null, signal: AbortSignal): Promise<Building> {
  return parseBuilding(await fetchLayout(base, token, signal));
}

interface FloorViewOptions {
  store: Store;
  game: FloorRenderer;
  /** Recheck connection and session handles even before teardown has run. */
  isActive(): boolean;
  load(signal: AbortSignal): Promise<Building>;
  onSwap(floor: Floor): void;
  onUnavailable(unavailable: boolean): void;
}

/** One per WELCOME. A floor change can reuse geometry, a publication cannot. */
export class FloorView {
  private request?: { controller: AbortController; result: Promise<Building> };
  private transition = 0;
  private disposed = false;

  constructor(private readonly options: FloorViewOptions) {}

  private invalidate(): void {
    this.request?.controller.abort();
    this.request = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.transition++;
    this.invalidate();
  }

  async show(reason: "welcome" | "floor" | "publication" | "retry"): Promise<void> {
    const { store, game, isActive, load, onSwap, onUnavailable } = this.options;
    if (this.disposed || !isActive()) return;
    const transition = ++this.transition;
    const floorId = store.selfFloorId();
    const current = () => !this.disposed && isActive() && transition === this.transition && store.selfFloorId() === floorId;
    game.setFloorPending(true);
    onUnavailable(false);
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
    const building = await request.result.catch(() => null);
    if (!current() || request !== this.request) return;
    const floor = building && floorById(building, floorId);
    if (!floor) {
      this.invalidate();
      onUnavailable(true);
      return;
    }

    game.setActiveFloor(() => {
      if (!current()) return null;
      const self = store.self();
      if (!self) return null;
      const frame = { floor, self, others: store.otherPlayers() };
      onSwap(floor);
      game.setFloorPending(false);
      return frame;
    });
  }
}
