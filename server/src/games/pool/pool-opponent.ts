import { POOL_AI_SESSION_ID, type PoolShotInput, type PoolState } from "@pixeloffice/shared";
import { pickShot, type PoolDifficulty } from "./pool-ai";
import { makePrng } from "./prng";

export interface PendingTurn { clear(): void }

/** Schedules a future callback through the owning room's clock. */
export type Defer = (callback: () => void) => PendingTurn;

export interface PoolOpponent {
  plan(state: PoolState, seed: number, wait: Defer, play: (shot: PoolShotInput) => void): PendingTurn;
}

export function poolDifficulty(setting: string | undefined): PoolDifficulty {
  const value = setting?.toLowerCase();
  return value === "easy" || value === "hard" ? value : "medium";
}

/** Keep the existing solver behind a cancelable turn boundary. */
export class TimedPoolOpponent implements PoolOpponent {
  constructor(private readonly difficulty: PoolDifficulty) {}

  plan(state: PoolState, seed: number, wait: Defer, play: (shot: PoolShotInput) => void): PendingTurn {
    let closed = false;
    const timer = wait(() => {
      if (closed) return;
      closed = true;
      play(pickShot(state, POOL_AI_SESSION_ID, this.difficulty, makePrng(seed)));
    });
    return {
      clear() {
        if (closed) return;
        closed = true;
        timer.clear();
      },
    };
  }
}
