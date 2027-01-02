import { POOL_AI_SESSION_ID, type ActiveGame, type GameType } from "@pixeloffice/shared";

export interface WaitingSeat {
  readonly id: string;
  readonly type: GameType;
  readonly turnId: number;
  readonly selfId: string;
  readonly seat: "player1" | "player2";
}

/** Only a current, confirmed lone human seat can offer a partner invitation. */
export function waitingSeat(game: ActiveGame, selfId: string): WaitingSeat | undefined {
  const { id, type, turnId, player1, player2 } = game;
  if (game.status !== "waiting" || game.vsAi || !selfId || selfId === POOL_AI_SESSION_ID ||
      typeof turnId !== "number" || !Number.isSafeInteger(turnId) || turnId < 1) return;
  if (player1?.sessionId === selfId && player2 === null) return { id, type, turnId, selfId, seat: "player1" };
  if (player2?.sessionId === selfId && player1 === null) return { id, type, turnId, selfId, seat: "player2" };
}

export function sameWait(a: WaitingSeat, b: WaitingSeat): boolean {
  return a.id === b.id && a.type === b.type && a.turnId === b.turnId && a.selfId === b.selfId && a.seat === b.seat;
}

/** Pool and the paired tables have separate room-wide counters. Keep only
 * their latest numbers and the current wait, even after a dialog closes.
 * Pong motion and Weave votes can share a turn, but a new wait cannot. */
export class GameSeatOrder {
  private readonly turns = { pool: 0, paired: 0 };
  private wait?: WaitingSeat;

  accept(game: ActiveGame, selfId: string): boolean {
    const { turnId } = game;
    if (turnId === undefined) return true; // Earlier servers omit generations.
    const family = game.type === "pool" ? "pool" : "paired";
    const previous = this.turns[family];
    if (turnId < previous) return false;
    const next = waitingSeat(game, selfId);
    if (game.status === "waiting" && turnId === previous &&
        (!next || !this.wait || !sameWait(this.wait, next))) return false;
    this.turns[family] = turnId;
    this.wait = next;
    return true;
  }
}
