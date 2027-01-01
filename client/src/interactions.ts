import {
  FloorInteractions, MAIN_OFFICE_FLOOR_ID, type Department, type GameType, type TilePos,
} from "@pixeloffice/shared";
import type { DisplayFloor } from "./floor-display";

const names: Record<GameType, string> = {
  pool: "Pool", "ping-pong": "Table Tennis", "tic-tac-toe": "Tic-Tac-Toe", "connect-four": "Connect Four",
  "window-weave": "Window Weave",
};

/** The same object is the ticket for one arrival and the name of its action. */
export type StationAction = Readonly<{ label: string } & ({ gameId: string } | { department: Department })>;
type Show = (text: string | null, gameId?: string, action?: StationAction) => void;
const JOIN_RETRY_MS = 4_000;

/** A single action belongs to a particular tile on one accepted floor.
 * A portal label is informational and can never retain an earlier action. */
export class InteractionPrompts {
  private readonly index: FloorInteractions;
  private current?: TilePos & { action: StationAction; retryAt?: number };

  constructor(floor: DisplayFloor, private readonly show?: Show) {
    this.index = new FloorInteractions({
      ...floor, id: floor.id ?? MAIN_OFFICE_FLOOR_ID,
      name: floor.name ?? "", index: 0, portals: floor.portals ?? [],
    });
  }

  clear() {
    this.current = undefined;
    this.show?.(null);
  }

  arrive({ x, y }: TilePos) {
    this.current = undefined;
    const target = this.index.at(x, y);
    if (target?.kind === "portal") {
      const p = target.portal;
      const label = p.label ?? (p.kind === "stairs" ? "Stairs" : "Elevator");
      this.show?.(p.x === x && p.y === y ? label : label + " ↪ walk in");
      return;
    }
    if (target?.kind === "board") {
      const board = target.department + " Whiteboard";
      const action = { department: target.department, label: "Open " + board };
      this.current = { x, y, action };
      this.show?.("Press [E] to open the " + board, undefined, action);
      return;
    }
    const station = target?.choices.find(s => s.starter || s.type === "window-weave");
    if (station) {
      const name = names[station.type];
      const action = { gameId: station.id, label: "Play " + name };
      this.current = { x, y, action };
      this.show?.("Press [E] to play " + name, station.id, action);
      return;
    }
    this.show?.(null);
  }

  actionAt({ x, y }: TilePos): StationAction | undefined {
    return this.current?.x === x && this.current.y === y ? this.current.action : undefined;
  }

  /** The room can decline or drop a request. Only a fresh press can retry. */
  beginJoin(action: StationAction, now: number): boolean {
    const current = this.current;
    if (!current || current.action !== action || !("gameId" in action) || now < (current.retryAt ?? 0)) return false;
    current.retryAt = now + JOIN_RETRY_MS;
    return true;
  }

  confirmJoin(gameId: string): void {
    const current = this.current;
    if (current?.retryAt !== undefined && "gameId" in current.action && current.action.gameId === gameId) {
      current.retryAt = undefined;
    }
  }
}
