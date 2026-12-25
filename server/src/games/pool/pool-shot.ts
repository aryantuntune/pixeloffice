import { POOL_TABLE_H, POOL_TABLE_W, type ActiveGame, type PoolShotInput, type PoolState } from "@pixeloffice/shared";
import { applyShot } from "./pool-physics";
import { resolveShot } from "./pool-rules";

export function parsePoolShot(input: unknown): PoolShotInput | null {
  if (!input || typeof input !== "object") return null;
  const i = input as Record<string, unknown>;
  const angleRad = i.angleRad;
  const power = i.power;
  if (typeof angleRad !== "number" || !Number.isFinite(angleRad)) return null;
  if (typeof power !== "number" || !Number.isFinite(power)) return null;
  const shot: PoolShotInput = {
    angleRad,
    power: Math.max(0, Math.min(1, power)),
  };
  if (typeof i.cueX === "number" && Number.isFinite(i.cueX)) shot.cueX = i.cueX;
  if (typeof i.cueY === "number" && Number.isFinite(i.cueY)) shot.cueY = i.cueY;
  return shot;
}

/** Resolve one accepted shot for either a player or the bot. */
export function playPoolShot(game: ActiveGame, shooter: string, shot: PoolShotInput) {
  const state = game.state as PoolState;
  const p1 = game.player1!.sessionId;
  const p2 = game.player2!.sessionId;
  const opponent = shooter === p1 ? p2 : p1;

  // Legacy ball-in-hand behavior, shared by players and the bot.
  const balls = state.balls.map((b) => ({ ...b }));
  if (state.ballInHand && typeof shot.cueX === "number" && typeof shot.cueY === "number") {
    const cue = balls.find((b) => b.id === 0);
    if (cue) {
      cue.pocketed = false;
      cue.x = shot.cueX;
      cue.y = shot.cueY;
      cue.vx = 0;
      cue.vy = 0;
    }
  } else if (state.ballInHand) {
    // Ball-in-hand but no placement given: re-spot a pocketed cue to the head spot.
    const cue = balls.find((b) => b.id === 0);
    if (cue && cue.pocketed) {
      cue.pocketed = false;
      cue.x = POOL_TABLE_W * 0.25;
      cue.y = POOL_TABLE_H / 2;
      cue.vx = 0;
      cue.vy = 0;
    }
  }

  const sim = applyShot(balls, shot.angleRad, shot.power);
  const result = resolveShot({ ...state, balls }, shooter, opponent, sim);
  game.state = result.state;
  if (result.winnerSessionId !== undefined) {
    game.winnerSessionId = result.winnerSessionId;
    game.status = "gameover";
  }
  return sim.trajectory;
}
