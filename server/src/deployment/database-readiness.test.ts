import { describe, expect, it, vi } from "vitest";
import { DatabaseReadinessMonitor, DATABASE_READINESS_INTERVAL_MS as INTERVAL, DATABASE_READINESS_MAX_AGE_MS as TTL } from "./database-readiness";

function deferred() {
  let resolve!: (ok: boolean) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<boolean>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
// Drain the bounded promise continuations without wall-clock sleeps.
async function settle() { for (let i=0;i<10;i++) await Promise.resolve(); }
function fixture() {
  let now = 0;
  let throwClock = false;
  const pending: ReturnType<typeof deferred>[] = [];
  const timers: Array<{ run: () => void; delay: number; cancel: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> }> = [];
  const probe = vi.fn(() => { const next=deferred(); pending.push(next); return next.promise; });
  const report = vi.fn();
  const schedule = vi.fn((run: () => void, delay: number) => {
    const timer = { run, delay, cancel: vi.fn(), unref: vi.fn() };
    timers.push(timer); return timer;
  });
  const monitor = new DatabaseReadinessMonitor(probe, {
    now: () => { if (throwClock) throw Error("synthetic clock fault"); return now; }, schedule, unavailable: report,
  });
  return { monitor, probe, pending, timers, schedule, report, set: (value: number) => { now=value; }, fault: (value: boolean) => { throwClock=value; } };
}

describe("enterprise PostgreSQL connectivity freshness", () => {
  it("starts unverified, has exactly one probe and unref'd renewal, and checks exact monotonic dispatch age without per-read I/O", async () => {
    const f=fixture();
    expect(f.monitor.fresh).toBe(false);
    f.monitor.start(); f.monitor.start();
    for(let i=0;i<200;i++) expect(f.monitor.fresh).toBe(false);
    await settle(); expect(f.probe).toHaveBeenCalledTimes(1); expect(f.timers).toHaveLength(0);
    f.set(1000); f.pending[0].resolve(true); await settle();
    expect(f.monitor.fresh).toBe(true);
    expect(f.timers).toHaveLength(1); expect(f.timers[0].delay).toBe(INTERVAL);
    expect(f.timers[0].unref).toHaveBeenCalledOnce();
    f.set(TTL-1);
    for(let i=0;i<200;i++) expect(f.monitor.fresh).toBe(true);
    f.set(TTL); expect(f.monitor.fresh).toBe(false);
    for(let i=0;i<200;i++) expect(f.monitor.fresh).toBe(false);
    expect(f.probe).toHaveBeenCalledTimes(1); expect(f.report).toHaveBeenCalledOnce();
    f.monitor.stop(); expect(f.timers[0].cancel).toHaveBeenCalledOnce();
  });

  it("clears connectivity on false/rejection and recovers only with a subsequent fresh result, reporting once per outage", async () => {
    const f=fixture();f.monitor.start();await settle();
    f.pending[0].resolve(true);await settle();expect(f.monitor.fresh).toBe(true);
    f.set(INTERVAL);f.timers[0].run();await settle();expect(f.monitor.fresh).toBe(true);
    f.pending[1].resolve(false);await settle();expect(f.monitor.fresh).toBe(false);
    expect(f.report).toHaveBeenCalledOnce();
    f.set(INTERVAL*2);f.timers[1].run();await settle();
    f.pending[2].reject(Error("fixture secret driver detail"));await settle();
    expect(f.monitor.fresh).toBe(false);expect(f.report).toHaveBeenCalledOnce();
    f.set(INTERVAL*3);f.timers[2].run();await settle();
    f.pending[3].resolve(true);await settle();expect(f.monitor.fresh).toBe(true);
    f.set(INTERVAL*4);f.timers[3].run();await settle();
    f.pending[4].resolve(false);await settle();expect(f.monitor.fresh).toBe(false);
    expect(f.report).toHaveBeenCalledTimes(2);expect(f.report.mock.calls).toEqual([[],[]]);
    f.monitor.stop();
  });

  it("never overlaps a stalled probe even after expiry and ignores a success arriving exactly at its deadline", async () => {
    const f=fixture();f.monitor.start();await settle();
    f.pending[0].resolve(true);await settle();
    f.set(INTERVAL);f.timers[0].run();await settle();
    expect(f.probe).toHaveBeenCalledTimes(2);
    f.set(TTL); expect(f.monitor.fresh).toBe(false);
    f.set(INTERVAL+TTL);
    for(let i=0;i<200;i++) expect(f.monitor.fresh).toBe(false);
    expect(f.timers).toHaveLength(1);expect(f.probe).toHaveBeenCalledTimes(2);
    f.pending[1].resolve(true);await settle();expect(f.monitor.fresh).toBe(false);
    expect(f.timers).toHaveLength(2);
    f.set(INTERVAL+TTL+INTERVAL);f.timers[1].run();await settle();
    expect(f.probe).toHaveBeenCalledTimes(3);f.pending[2].resolve(true);await settle();
    expect(f.monitor.fresh).toBe(true);f.monitor.stop();
  });

  it("does not dispatch again from an already consumed timer callback", async () => {
    const f=fixture();f.monitor.start();await settle();f.pending[0].resolve(true);await settle();
    f.set(INTERVAL);f.timers[0].run();await settle();f.pending[1].resolve(true);await settle();
    expect(f.timers).toHaveLength(2);
    f.timers[0].run();await settle();expect(f.probe).toHaveBeenCalledTimes(2);
    f.set(INTERVAL*2);f.timers[1].run();await settle();expect(f.probe).toHaveBeenCalledTimes(3);
    f.monitor.stop();f.pending[2].resolve(true);await settle();expect(f.monitor.fresh).toBe(false);
  });

  it("initial hung probe stays unverified, reports boundedly, creates no overlapping timer", async () => {
    const f=fixture();f.monitor.start();await settle();
    f.set(TTL*20);
    for(let i=0;i<200;i++) expect(f.monitor.fresh).toBe(false);
    expect(f.report).toHaveBeenCalledOnce();expect(f.probe).toHaveBeenCalledOnce();
    expect(f.schedule).not.toHaveBeenCalled();
    f.monitor.stop();f.pending[0].resolve(true);await settle();
    expect(f.monitor.fresh).toBe(false);expect(f.schedule).not.toHaveBeenCalled();
  });

  it.each([NaN, Infinity, -1, 4999])("fails closed on invalid/regressed clock %s, rejecting in-flight successes across the fault", async faulty => {
    const f=fixture();f.monitor.start();await settle();f.pending[0].resolve(true);await settle();
    f.set(INTERVAL);f.timers[0].run();await settle();expect(f.monitor.fresh).toBe(true);
    f.set(faulty);expect(f.monitor.fresh).toBe(false);
    f.set(INTERVAL+1);f.pending[1].resolve(true);await settle();expect(f.monitor.fresh).toBe(false);
    expect(f.report).toHaveBeenCalledOnce();
    f.set(INTERVAL*2+1);f.timers[1].run();await settle();f.pending[2].resolve(true);await settle();
    expect(f.monitor.fresh).toBe(true);f.monitor.stop();
  });

  it("a thrown or invalid initial clock never dispatches; a later valid clock can start a fresh probe", async () => {
    const f=fixture();f.fault(true);f.monitor.start();await settle();
    expect(f.monitor.fresh).toBe(false);expect(f.probe).not.toHaveBeenCalled();
    expect(f.report).toHaveBeenCalledOnce();expect(f.timers[0].unref).toHaveBeenCalledOnce();
    f.fault(false);f.set(INTERVAL);f.timers[0].run();await settle();
    f.pending[0].resolve(true);await settle();expect(f.monitor.fresh).toBe(true);
    f.fault(true);expect(f.monitor.fresh).toBe(false);f.fault(false);f.set(INTERVAL+1);
    expect(f.monitor.fresh).toBe(false);f.monitor.stop();
  });

  it("terminal stop cancels future timer and does not dispatch a queued start or resurrect a late response", async () => {
    const queued=fixture();queued.monitor.start();queued.monitor.stop();await settle();
    expect(queued.probe).not.toHaveBeenCalled();expect(queued.monitor.fresh).toBe(false);
    queued.monitor.start();await settle();expect(queued.probe).not.toHaveBeenCalled();
    const active=fixture();active.monitor.start();await settle();active.monitor.stop();
    active.pending[0].resolve(true);await settle();expect(active.monitor.fresh).toBe(false);
    expect(active.timers).toHaveLength(0);
    const scheduled=fixture();scheduled.monitor.start();await settle();scheduled.pending[0].resolve(true);await settle();
    expect(scheduled.monitor.fresh).toBe(true);scheduled.monitor.stop();
    expect(scheduled.timers[0].cancel).toHaveBeenCalledOnce();
    scheduled.timers[0].run();await settle();expect(scheduled.probe).toHaveBeenCalledOnce();
    expect(scheduled.monitor.fresh).toBe(false);
  });

  it("handles a synchronous throw and scheduler/report failure without green readiness or raw errors", async () => {
    const report=vi.fn(()=>{throw Error("fixture diagnostic sink");});
    const probe=vi.fn(()=>{throw Error("fixture driver failure");});
    const monitor=new DatabaseReadinessMonitor(probe,{
      now:()=>0,schedule:()=>{throw Error("fixture scheduler");},unavailable:report,
    });
    monitor.start();await settle();expect(monitor.fresh).toBe(false);
    expect(report).toHaveBeenCalledOnce();expect(probe).toHaveBeenCalledOnce();monitor.stop();
    const timerFailure=new DatabaseReadinessMonitor(async()=>true,{
      now:()=>0,schedule:()=>{throw Error("fixture scheduler");},unavailable:report,
    });
    timerFailure.start();await settle();expect(timerFailure.fresh).toBe(false);timerFailure.stop();
  });
});
