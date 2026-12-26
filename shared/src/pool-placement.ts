import {
  POOL_BALL_R, POOL_POCKET_R, POOL_POCKETS, POOL_TABLE_H, POOL_TABLE_W, type PoolBall,
} from "./types";

export type CueCenter = Pick<PoolBall, "x" | "y">;
export type CuePlacementIssue = "rail" | "pocket" | "ball";

/** Test the resting rack, ignoring the old cue. Pocket capture includes the
 * boundary, while object balls can touch. Allow only roundoff at tangency. */
export function cuePlacementIssue({ x, y }: CueCenter, balls: readonly PoolBall[]): CuePlacementIssue | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) ||
      x < POOL_BALL_R || x > POOL_TABLE_W - POOL_BALL_R ||
      y < POOL_BALL_R || y > POOL_TABLE_H - POOL_BALL_R) return "rail";
  for (const pocket of POOL_POCKETS) {
    if ((x - pocket.x) ** 2 + (y - pocket.y) ** 2 <= POOL_POCKET_R ** 2) return "pocket";
  }
  const minimum = POOL_BALL_R * 2 - 1e-9;
  for (const ball of balls) {
    if (ball.id !== 0 && !ball.pocketed && (x - ball.x) ** 2 + (y - ball.y) ** 2 < minimum ** 2) return "ball";
  }
  return null;
}

// Nearest first, starting at the head spot. At two diameters apart each
// object ball can obstruct at most one of these 25 interior centers.
const fallback = Array.from({ length: 25 }, (_, i) => ({ x: i % 5 - 2, y: Math.floor(i / 5) - 2 }))
  .sort((a, b) => a.x ** 2 + a.y ** 2 - b.x ** 2 - b.y ** 2)
  .map(({ x, y }) => ({ x: POOL_TABLE_W / 4 + x * 4 * POOL_BALL_R, y: POOL_TABLE_H / 2 + y * 4 * POOL_BALL_R }));

/** Older clients may omit both coordinates. The bot uses the same choice. */
export function defaultCuePosition(balls: readonly PoolBall[]): CueCenter | null {
  const cue = balls.find(b => b.id === 0);
  if (cue && !cue.pocketed && !cuePlacementIssue(cue, balls)) return { x: cue.x, y: cue.y };
  const spot = fallback.find(p => !cuePlacementIssue(p, balls));
  return spot ? { ...spot } : null;
}
