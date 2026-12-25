import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSmoke, type SmokeSteps } from "./smoke-runner";

const fixture = fileURLToPath(new URL("./fixtures/smoke-runner-child.ts", import.meta.url));
const run = (mode: string) => {
  const child = spawnSync(process.execPath, ["--require", "tsx/cjs", fixture, mode], {
    encoding: "utf8", timeout: 6000, stdio: ["ignore", "pipe", "pipe"],
  });
  expect(child.error).toBeUndefined();
  expect(child.signal).toBeNull();
  expect(child.stderr).not.toContain("fixture-private-value");
  expect(child.stdout).not.toContain("fixture-private-value");
  const summary = child.stdout.match(/^(?:ALL SMOKE STEPS PASSED|\d+ step\(s\) FAILED)$/gm);
  expect(summary).toHaveLength(1);
  expect(child.stdout.trimEnd().endsWith(summary![0])).toBe(true);
  return { output: child.stdout, status: child.status };
};

describe("protocol smoke subprocess exit contract", () => {
  it("flushes a single green verdict only after every normal leave", () => {
    const { output, status } = run("ok");
    expect(status).toBe(0);
    expect(output).toMatch(/release A\nrelease B\n\nALL SMOKE STEPS PASSED/);
  });
  it.each([
    ["step", ["FAIL  meeting", "PASS  elevator", "1 step(s) FAILED"]],
    ["hung-cleanup", ["release A", "release B", "room cleanup timed out", "1 step(s) FAILED"]],
    ["hung-work", ["release A", "protocol smoke deadline exceeded", "1 step(s) FAILED"]],
    ["abort", ["protocol smoke aborted", "release A", "release B", "room leave failed", "2 step(s) FAILED"]],
    ["early-close", ["room disconnected before cleanup", "release B", "1 step(s) FAILED"]],
    ["bad-close", ["release B", "room cleanup disconnected abnormally", "1 step(s) FAILED"]],
  ] as const)("%s exits nonzero even without a remaining event-loop handle", (mode, lines) => {
    const { output, status } = run(mode);
    expect(status).toBe(1);
    for (const line of lines) expect(output).toContain(line);
    if (mode === "early-close") expect(output).not.toContain("release A");
  });
});

describe("deadline races", () => {
  afterEach(() => vi.useRealTimers());
  it("cannot publish successful steps after timeout; a late acquisition is still released", async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    let done!: () => void;
    let steps!: SmokeSteps;
    const result = runSmoke(current => {
      steps = current;
      return new Promise<void>(resolve => { done = resolve; });
    }, { totalMs: 50, cleanupMs: 5 }, line => lines.push(line));
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toBe(1);
    const leave = vi.fn().mockResolvedValue(4000);
    steps.track({ onLeave() {}, leave });
    steps.pass("late success");
    done();
    await vi.runAllTimersAsync();
    expect(leave).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(["FAIL  protocol smoke deadline exceeded"]);
  });
});
