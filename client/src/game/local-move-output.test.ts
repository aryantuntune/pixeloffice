import { describe, expect, it } from "vitest";
import type { Direction } from "@pixeloffice/shared";
import { LocalMoveOutput } from "./local-move-output";

describe("bounded local movement output", () => {
  for (const fps of [30, 60, 120, 144]) {
    it("emits one blocked turn for a continuous hold at " + fps + " Hz", () => {
      const output = new LocalMoveOutput();
      let turns = 0;
      for (let frame = 0; frame < fps * 5; frame++) {
        output.observe("down");
        if (output.turnBlocked(4, 8, "down")) turns++;
      }
      expect(turns).toBe(1);
      expect(output.settle()).toBe(false);
      output.commitStep("right");
      expect(output.settle()).toBe(true);
      expect(output.settle()).toBe(false);
    });
  }

  it("distinguishes a changed tile, fresh press, turn and walking-to-idle", () => {
    const output = new LocalMoveOutput();
    expect(output.turnBlocked(4, 8, "down")).toBe(true);
    expect(output.turnBlocked(4, 8, "down")).toBe(false);
    expect(output.turnBlocked(4, 8, "left")).toBe(true);
    expect(output.turnBlocked(4, 8, "down")).toBe(true);
    output.observe(null);
    output.observe("down");
    expect(output.turnBlocked(4, 8, "down")).toBe(true);
    expect(output.turnBlocked(4, 9, "down")).toBe(true);
    output.commitStep("down");
    expect(output.turnBlocked(4, 9, "down")).toBe(true);
    expect(output.turnBlocked(4, 9, "down")).toBe(false);
    expect(output.settle()).toBe(false);
  });

  it("does not carry a terminal stop or held input into a replacement frame", () => {
    const output = new LocalMoveOutput();
    for (const dir of ["up", "down", "left", "right"] as Direction[]) {
      output.commitStep(dir);
      output.reset();
      expect(output.settle()).toBe(false);
      expect(output.turnBlocked(0, 0, dir)).toBe(true);
      output.reset();
      expect(output.turnBlocked(0, 0, dir)).toBe(true);
      expect(output.turnBlocked(0, 0, dir)).toBe(false);
    }
  });
});
