import type { ActiveGame } from "@pixeloffice/shared";

type Move = "up" | "down";
type Direction = Move | "stop";
type Press = Pick<KeyboardEvent, "code" | "key" | "repeat" | "isComposing" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;
type Release = Pick<Press, "code" | "key">;

function keyId({ code, key }: Release) {
  return code && code !== "Unidentified" ? code : key.toLowerCase();
}

/** Local keyboard intent, never a prediction of accepted paddle movement.
 * Holds belong to one playing pair, even if the next game has the same ID. */
export class PongControls {
  private pair?: { id: string; turnId?: number; selfId: string; left: string; right: string };
  private readonly held = new Map<string, Move>();
  private direction: Direction = "stop";

  constructor(private readonly send: (id: string, dir: Direction, turnId?: number) => void) {}

  update(game: ActiveGame, selfId: string) {
    const { id, turnId, player1, player2 } = game;
    const left = player1?.sessionId, right = player2?.sessionId;
    if (game.status !== "playing" || game.type !== "ping-pong" || !left || !right || left === right ||
        (left !== selfId && right !== selfId)) {
      this.retire();
      return;
    }
    const pair = this.pair;
    if (pair?.id === id && pair.turnId === turnId && pair.selfId === selfId &&
        pair.left === left && pair.right === right) return;
    this.retire();
    this.pair = { id, turnId, selfId, left, right };
  }

  press(event: Press): boolean {
    if (!this.pair || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false;
    const key = event.key.toLowerCase();
    const dir = key === "arrowup" || key === "w" ? "up" : key === "arrowdown" || key === "s" ? "down" : null;
    if (!dir) return false;
    const id = keyId(event);
    if (!event.repeat && !this.held.has(id)) {
      this.held.set(id, dir);
      this.change(dir);
    }
    return true;
  }

  release(event: Release) {
    if (!this.held.delete(keyId(event))) return;
    // Map insertion order keeps the most recently pressed remaining key.
    let next: Direction = "stop";
    for (const dir of this.held.values()) next = dir;
    this.change(next);
  }

  interrupt() {
    this.held.clear();
    this.change("stop");
  }

  retire() {
    this.pair = undefined;
    this.held.clear();
    this.direction = "stop";
  }

  private change(next: Direction) {
    if (!this.pair || this.direction === next) return;
    this.direction = next;
    this.send(this.pair.id, next, this.pair.turnId);
  }
}
