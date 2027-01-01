import { describe, expect, it } from "vitest";
import { TokenBucket } from "../http/rate-limit";
// Test-only cross-workspace import: exercise exactly the browser's bounded
// output decision against the unchanged real server token bucket.
import { LocalMoveOutput } from "../../../client/src/game/local-move-output";

describe("the existing 20/1000ms room movement budget", () => {
  for (const fps of [30, 60, 120, 144]) {
    it("first two legal steps survive a " + fps + " Hz blocked hold", () => {
      const bucket = new TokenBucket(20, 1000, 0);
      const output = new LocalMoveOutput();
      let turns = 0;
      for (let i = 0; i < Math.round(fps * 1.32); i++) {
        output.observe("down");
        if (output.turnBlocked(4, 8, "down")) {
          turns++;
          expect(bucket.tryRemove(Math.round(i * 1000 / fps))).toBe(true);
        }
      }
      expect(turns).toBe(1);
      output.commitStep("right");
      expect(bucket.tryRemove(1320)).toBe(true);
      output.commitStep("right");
      expect(bucket.tryRemove(1470)).toBe(true);
      expect(output.settle()).toBe(true);
      expect(bucket.tryRemove(1620)).toBe(true);
    });
  }
  it("reproduces the discarded first move with the legacy 120Hz repeated sends", () => {
    const bucket = new TokenBucket(20, 1000, 0);
    let accepted = 0;
    for (let i = 0; i < Math.round(120 * 1.32); i++) {
      if (bucket.tryRemove(Math.round(i * 1000 / 120))) accepted++;
    }
    expect(accepted).toBe(46);
    expect(bucket.tryRemove(1320)).toBe(false);
  });
});
