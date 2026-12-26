import {
  cuePlacementIssue, defaultCuePosition, type ActiveGame, type PoolShotInput, type PoolState,
} from "@pixeloffice/shared";
import { applyShot } from "./pool-physics";
import { resolveShot } from "./pool-rules";

export function parsePoolShot(input: unknown): PoolShotInput | null {
  if (!input || typeof input !== "object") return null;
  const i = input as Record<string, unknown>;
  const angleRad = i.angleRad;
  const power = i.power;
  if (typeof angleRad !== "number" || !Number.isFinite(angleRad)) return null;
  if (typeof power !== "number" || !Number.isFinite(power)) return null;
  return { angleRad, power: Math.max(0, Math.min(1, power)) };
}

/** Inspect the raw pair before malformed fields can look like legacy omission.
 * This rack is private to the shot. The published cue stays sunk until play. */
export function preparePoolState(state: PoolState, input: { cueX?: unknown; cueY?: unknown } = {}): PoolState | null {
  if (!state.ballInHand) return state;
  const { balls } = state;
  const cue = balls.find(b => b.id === 0);
  if (!cue) return null;
  let center;
  if ("cueX" in input || "cueY" in input) {
    const { cueX: x, cueY: y } = input;
    if (typeof x !== "number" || typeof y !== "number" || cuePlacementIssue({ x, y }, balls)) return null;
    center = { x, y };
  } else {
    center = defaultCuePosition(balls);
    if (!center) return null;
  }
  const placed = { ...cue, ...center, pocketed: false, vx: 0, vy: 0 };
  return { ...state, balls: balls.map(b => b === cue ? placed : b) };
}

/** Resolve one accepted shot for either a player or the bot. */
export function playPoolShot(game: ActiveGame, shooter: string, shot: PoolShotInput, prepared: PoolState) {
  const p1 = game.player1!.sessionId;
  const p2 = game.player2!.sessionId;
  const opponent = shooter === p1 ? p2 : p1;

  const sim = applyShot(prepared.balls, shot.angleRad, shot.power);
  const result = resolveShot(prepared, shooter, opponent, sim);
  game.state = result.state;
  if (result.winnerSessionId !== undefined) {
    game.winnerSessionId = result.winnerSessionId;
    game.status = "gameover";
  }
  return sim.trajectory;
}
