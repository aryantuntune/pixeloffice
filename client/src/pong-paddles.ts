import type { ActiveGame, PongState } from "@pixeloffice/shared";

// One nominal Pong update. Reach the confirmed position by the first paint
// at or after this deadline, regardless of how many paints ran in between.
const TRAVEL_MS = 32;

class Paddle {
  private from = 0;
  private to = 0;
  private start = 0;

  receive(y: number, now: number, reset: boolean) {
    if (!reset && y === this.to) return;
    // Several receipts may arrive before the next paint. Sample the
    // in-flight path at receipt, never the position of the last paint.
    this.from = reset ? y : this.at(now);
    this.to = y;
    this.start = now;
  }

  at(now: number) {
    const elapsed = now - this.start;
    if (elapsed <= 0) return this.from;
    if (elapsed >= TRAVEL_MS) return this.to;
    return this.from + (this.to - this.from) * (elapsed / TRAVEL_MS);
  }
}

/** Presentation only. Never keep a mutable game object as the court identity. */
export class PongPaddles {
  readonly left = new Paddle();
  readonly right = new Paddle();
  private court?: { id: string; turnId?: number; first: string; second: string };

  receive(game: ActiveGame, now: number): PongState | null {
    const { state, id, turnId, status } = game;
    if ((status !== "playing" && status !== "gameover") || !state || !("paddle1Y" in state) ||
        !Number.isFinite(state.paddle1Y) || !Number.isFinite(state.paddle2Y)) {
      this.court = undefined;
      return null;
    }

    const first = game.player1?.sessionId, second = game.player2?.sessionId;
    const previous = this.court;
    const live = status === "playing" && first && second;
    const reset = !live || !previous || previous.id !== id || previous.turnId !== turnId ||
      previous.first !== first || previous.second !== second;
    if (reset) this.court = live ? { id, turnId, first, second } : undefined;
    this.left.receive(state.paddle1Y, now, reset);
    this.right.receive(state.paddle2Y, now, reset);
    return state;
  }
}
