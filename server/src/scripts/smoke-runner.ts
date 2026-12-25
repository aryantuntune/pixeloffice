// The protocol smoke command is a release gate: an incomplete run is never green.
// Keep this boundary independent of Colyseus so process-liveness cases are testable.
interface SmokeRoom {
  onLeave(listener: (code: number) => void): unknown;
  leave(): Promise<number>;
}
export interface SmokeSteps {
  track<T extends SmokeRoom>(room: T): T;
  pass(step: string): void;
  fail(step: string, detail?: string): void;
}
type Work = (steps: SmokeSteps) => Promise<void>;
interface Limits { totalMs: number; cleanupMs: number }

export function runSmoke(work: Work, limits: Limits, log: (line: string) => void): Promise<number> {
  return new Promise((resolve) => {
    let failures = 0;
    let finished = false;
    let cleaning = false;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    const releases: (() => Promise<void>)[] = [];
    const fail = (step: string, detail?: string) => {
      if (finished) return;
      ++failures;
      log(`FAIL  ${step}${detail ? ` — ${detail}` : ""}`);
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      clearTimeout(cleanupTimer);
      resolve(failures);
    };
    const releaseAll = () => {
      cleaning = true;
      return Promise.all(releases.splice(0).map(release => release()));
    };
    // Deliberately referenced: pending promises alone do not keep Node alive.
    const deadline = setTimeout(() => {
      fail("protocol smoke deadline exceeded");
      void releaseAll(); // Best effort; the hard deadline must not wait for a socket.
      finish();
    }, limits.totalMs);
    const track = <T extends SmokeRoom>(room: T): T => {
      let closed = false;
      let leaving = false;
      room.onLeave(() => {
        if (!leaving && !closed) fail("room disconnected before cleanup");
        closed = true;
      });
      const release = async () => {
        if (closed || leaving) return;
        leaving = true;
        try {
          const code = await room.leave();
          // Colyseus uses 4000 for a consented leave and 1000 for a normal close.
          if (code !== 4000 && code !== 1000) fail("room cleanup disconnected abnormally");
        } catch {
          fail("room leave failed");
        }
      };
      if (cleaning) void release(); // A pending join may settle after the deadline.
      else releases.push(release);
      return room;
    };
    void (async () => {
      try {
        await work({ track, fail, pass: step => { if (!finished) log(`PASS  ${step}`); } });
      } catch {
        fail("protocol smoke aborted");
      }
      if (finished) return;
      cleanupTimer = setTimeout(() => {
        fail("room cleanup timed out");
        finish();
      }, limits.cleanupMs);
      await releaseAll();
      finish();
    })();
  });
}

export function runSmokeCli(work: Work, limits: Limits = { totalMs: 30_000, cleanupMs: 2_000 }): void {
  // Default before the first await; only a complete run with flushed output succeeds.
  process.exitCode = 1;
  void runSmoke(work, limits, line => console.log(line)).then(failures => {
    const summary = failures ? `${failures} step(s) FAILED` : "ALL SMOKE STEPS PASSED";
    // The write callback flushes the summary and preceding step lines even for piped output.
    // Fail closed rather than hang forever if a consumer stops draining the pipe.
    const stop = setTimeout(() => process.exit(1), 500);
    process.stdout.write(`\n${summary}\n`, error => {
      clearTimeout(stop);
      process.exit(error || failures ? 1 : 0);
    });
  });
}
