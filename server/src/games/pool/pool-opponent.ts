import { POOL_AI_SESSION_ID, type PoolShotInput, type PoolState } from "@pixeloffice/shared";
import { searchShots, type PoolDifficulty } from "./pool-ai";
import { makePrng } from "./prng";

export interface PendingTurn { clear(): void }

/** Always schedules a future callback. The room supplies its think timer.
 * The composition root supplies a process-wide yield to the next I/O turn. */
export type Defer = (callback: () => void) => PendingTurn;

export interface PoolOpponent {
  plan(state: PoolState, seed: number, wait: Defer, play: (shot: PoolShotInput) => void): PendingTurn;
}

export function poolDifficulty(setting: string | undefined): PoolDifficulty {
  const value = setting?.toLowerCase();
  return value === "easy" || value === "hard" ? value : "medium";
}

/** One decision per occupied solo table. Each wake advances one candidate
 * across ALL rooms, then puts the unfinished job at the back. No idle tick. */
export class FairPoolOpponent implements PoolOpponent {
  private readonly jobs = new Set<() => void>();
  private pending?: PendingTurn;

  constructor(private readonly defer: Defer, private readonly difficulty: PoolDifficulty) {}

  plan(state: PoolState, seed: number, wait: Defer, play: (shot: PoolShotInput) => void): PendingTurn {
    const search = searchShots(state, POOL_AI_SESSION_ID, this.difficulty, makePrng(seed));
    let closed = false;
    let elapsed = false;
    let decision: PoolShotInput | undefined;
    const finish = () => {
      if (closed || !elapsed || !decision) return;
      closed = true;
      play(decision);
    };

    // Think during the animation delay. Neither the last simulation nor
    // the clock callback can apply the shot before the other has finished.
    const timer = wait(() => {
      if (closed || elapsed) return;
      elapsed = true;
      // Several rooms can cross their delay threshold in the same tick.
      // Also serialize the final shot simulations through the work queue.
      if (decision) {
        this.jobs.add(finish);
        this.requestWake();
      }
    });
    const advance = () => {
      const step = search.next();
      if (!step.done) this.jobs.add(advance);
      else {
        decision = step.value;
        finish();
      }
    };
    this.jobs.add(advance);
    this.requestWake();
    return {
      clear: () => {
        if (closed) return;
        closed = true;
        this.jobs.delete(advance);
        this.jobs.delete(finish);
        timer.clear();
        if (!this.jobs.size && this.pending) {
          const wake = this.pending;
          this.pending = undefined;
          wake.clear();
        }
      },
    };
  }

  private requestWake() {
    if (this.pending || !this.jobs.size) return;
    const wake = this.defer(() => {
      if (this.pending !== wake) return;
      this.pending = undefined;
      const job = this.jobs.values().next().value;
      if (!job) return;
      this.jobs.delete(job);
      try { job(); } finally { this.requestWake(); }
    });
    this.pending = wake;
  }
}
