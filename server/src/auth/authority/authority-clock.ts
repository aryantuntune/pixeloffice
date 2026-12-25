import { performance } from "node:perf_hooks";

// A backwards/invalid clock cannot extend a signed authorization deadline or
// make an already expired lease current again. Fail closed for this authority
// instance until the operator fixes the clock and restarts the process.
export function guardedAuthorityClock(clock: () => number = Date.now): () => number {
  let latest = -1, fault = false;
  return () => {
    if (fault) return Infinity;
    let observed: number;
    try { observed = clock(); }
    catch { fault = true; return Infinity; }
    if (!Number.isSafeInteger(observed) || observed < 0 || observed < latest) {
      fault = true;
      return Infinity;
    }
    latest = observed;
    return observed;
  };
}


// Effective UTC can never progress slower than the independent monotonic
// clock while this process is live. This prevents a stalled wall clock from
// repeatedly re-admitting a token that has exhausted its remaining lifetime.
export interface AuthorityTime { readonly wall: number; readonly mono: number }
export function authorityClock(wallClock?: () => number, monotonicClock?: () => number): () => AuthorityTime {
  const wall = guardedAuthorityClock(wallClock);
  const mono = guardedAuthorityClock(monotonicClock ?? (() => Math.floor(performance.now())));
  let previousWall = -1, previousMono = 0, fault = false;
  const invalid = { wall: Infinity, mono: Infinity };
  return () => {
    if (fault) return invalid;
    const utc = wall(), elapsed = mono();
    const effective = previousWall < 0 ? utc : Math.max(utc, previousWall + (elapsed - previousMono));
    if (!Number.isSafeInteger(effective) || !Number.isSafeInteger(elapsed)) {
      fault = true;
      return invalid;
    }
    previousWall = effective;
    previousMono = elapsed;
    return { wall: effective, mono: elapsed };
  };
}
