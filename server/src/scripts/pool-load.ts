/** Local synthetic load, deliberately separate from CI timing assertions.
 * Run with npm run bench:pool -w server. No network or office sessions. */
import { deepStrictEqual } from "node:assert";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { POOL_AI_SESSION_ID, type PoolShotInput } from "@pixeloffice/shared";
import { applyShot, freshPoolState, makePrng, pickShot, resolveShot } from "../games/pool";
import { FairPoolOpponent, type Defer } from "../games/pool/pool-opponent";

const first = freshPoolState("first");
const handoff = applyShot(first.balls, Math.PI / 2, .04);
const sample = resolveShot(first, "first", POOL_AI_SESSION_ID, handoff).state;
const defer: Defer = run => {
  const task = setImmediate(run);
  return { clear: () => clearImmediate(task) };
};
const opponent = new FairPoolOpponent(defer, "medium");

function scheduled(seed: number) {
  // Exercise actual computation without adding the in-game 1400 ms wait.
  return new Promise<PoolShotInput>(resolve => opponent.plan(sample, seed, defer, resolve));
}

async function measure(count: number, queued: boolean) {
  const seeds = Array.from({ length: count }, (_, i) => 77 + i);
  const gaps: number[] = [];
  let previous = performance.now();
  const heartbeat = setInterval(() => {
    const now = performance.now();
    gaps.push(now - previous);
    previous = now;
  }, 5);
  try {
    await sleep(12);
    const start = performance.now();
    const shots = queued ? await Promise.all(seeds.map(scheduled)) :
      seeds.map(seed => pickShot(sample, POOL_AI_SESSION_ID, "medium", makePrng(seed)));
    const elapsedMs = performance.now() - start;
    await sleep(18);
    console.log({
      count, queued, elapsedMs: Math.round(elapsedMs), heartbeats: gaps.length,
      longestGapMs: Number(Math.max(...gaps).toFixed(2)),
    });
    return shots;
  } finally {
    clearInterval(heartbeat);
  }
}

async function main() {
  for (let i = 0; i < 5; i++) await scheduled(i);
  for (const count of [1, 12, 32]) {
    const reference = await measure(count, false);
    deepStrictEqual(await measure(count, true), reference);
  }
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
