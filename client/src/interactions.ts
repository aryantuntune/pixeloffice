import {
  FloorInteractions, MAIN_OFFICE_FLOOR_ID, type Department, type TilePos,
} from "@pixeloffice/shared";
import type { DisplayFloor } from "./floor-display";
import { boardTables } from "./game/board-tables";
import { GAME_NAMES, tableAction, type GameAction, type TableChoices } from "./station-actions";

/** The same object is the ticket for one arrival and the name of its action. */
export type StationAction = GameAction | TableChoices | Readonly<{ department: Department; label: string }>;
type Show = (text: string | null, gameId?: string, action?: StationAction) => void;
const JOIN_RETRY_MS = 4_000;

export function floorInteractions(floor: DisplayFloor): FloorInteractions {
  return new FloorInteractions({
    ...floor, id: floor.id ?? MAIN_OFFICE_FLOOR_ID,
    name: floor.name ?? "", index: 0, portals: floor.portals ?? [],
  });
}

/** An action or a set of choices belongs to a particular tile on one accepted floor.
 * A portal label is informational and can never retain an earlier action. */
export class InteractionPrompts {
  private readonly index: FloorInteractions;
  private current?: TilePos & { action: StationAction; pending?: { gameId: string; retryAt: number } };

  constructor(floor: DisplayFloor, private readonly show?: Show, private readonly placedGames = false) {
    this.index = floorInteractions(floor);
  }

  /** The scene uses the same effective approaches and capability as the prompts. */
  boardArtwork(floor: DisplayFloor) {
    return boardTables(floor, this.placedGames, this.index);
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
    const action = target && tableAction(target.choices, { x, y }, this.placedGames);
    if (action) {
      this.current = { x, y, action };
      if ("choices" in action) this.show?.(action.label, undefined, action);
      else {
        const station = this.index.get(action.gameId)!;
        this.show?.("Press [E] to play " + GAME_NAMES[station.type], station.id, action);
      }
      return;
    }
    this.show?.(null);
  }

  actionAt({ x, y }: TilePos, selected?: StationAction): StationAction | undefined {
    if (this.current?.x !== x || this.current.y !== y) return;
    const offer = this.current.action;
    if (!selected || selected === offer) return offer;
    if ("choices" in offer && offer.choices.some(action => action === selected)) return selected;
  }

  /** The room can decline or drop a request. Only a fresh press can retry. */
  beginJoin(action: GameAction, now: number): boolean {
    const current = this.current;
    if (!current || this.actionAt(current, action) !== action || now < (current.pending?.retryAt ?? 0)) return false;
    current.pending = { gameId: action.gameId, retryAt: now + JOIN_RETRY_MS };
    return true;
  }

  confirmJoin(gameId: string): void {
    const current = this.current;
    if (current?.pending?.gameId === gameId) current.pending = undefined;
  }
}
