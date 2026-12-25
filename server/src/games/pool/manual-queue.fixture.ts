import type { Defer } from "./pool-opponent";

/** Advance a deferred search one deterministic wake at a time. */
export function manual() {
  const queued = new Set<() => void>();
  const defer: Defer = run => {
    queued.add(run);
    return { clear: () => queued.delete(run) };
  };
  function pop() {
    const next = queued.values().next().value;
    if (!next) throw new Error("No pending callback");
    queued.delete(next);
    return next;
  }
  function flush() {
    let ticks = 0;
    while (queued.size) {
      if (++ticks > 500) throw new Error("A job kept an idle clock alive");
      pop()();
    }
    return ticks;
  }
  return { queued, defer, pop, flush };
}
