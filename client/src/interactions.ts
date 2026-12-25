import {
  FloorInteractions, MAIN_OFFICE_FLOOR_ID, type Department, type GameType, type TilePos,
} from "@pixeloffice/shared";
import type { DisplayFloor } from "./floor-display";

const names: Record<GameType, string> = {
  pool: "Pool", "ping-pong": "Table Tennis", "tic-tac-toe": "Tic-Tac-Toe", "connect-four": "Connect Four",
};

type Action = { gameId: string } | { department: Department };
type Show = (text: string | null, gameId?: string) => void;

/** A single action belongs to a particular tile on one accepted floor.
 * A portal label is informational and can never retain an earlier action. */
export class InteractionPrompts {
  private readonly index: FloorInteractions;
  private current?: TilePos & { action: Action };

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
      this.current = { x, y, action: { department: target.department } };
      this.show?.("Press [E] to open the " + target.department + " Whiteboard");
      return;
    }
    // Only these four tables are playable on the original game protocol.
    const station = target?.choices.find(s => s.starter);
    if (station) {
      this.current = { x, y, action: { gameId: station.id } };
      this.show?.("Press [E] to play " + names[station.type], station.id);
      return;
    }
    this.show?.(null);
  }

  actionAt({ x, y }: TilePos): Action | undefined {
    return this.current?.x === x && this.current.y === y ? this.current.action : undefined;
  }
}
