import { describe, expect, it } from "vitest";
import type { WeaveRole, WindowWeaveInput, WindowWeaveState } from "@pixeloffice/shared";
import { makePrng } from "./pool/prng";
import { makeWindowPuzzle, playWindowWeave } from "./window-weave";

const target = [1, 2, 3, 4, 5, 6, 7, 8, 9];

describe("Window Weave rules", () => {
  it("rotates only the acting seat's line, including wraparound in both directions", () => {
    const random = makePrng(7);
    const first: WindowWeaveState = { target, panes: [...target], turn: "rows" };
    const across = playWindowWeave(first, "rows", { action: "rotate", line: 2, direction: "left" }, random)!;
    expect(across).toEqual({ target, panes: [1, 2, 3, 5, 6, 4, 7, 8, 9], turn: "columns" });
    const down = playWindowWeave(across, "columns", { action: "rotate", line: 3, direction: "down" }, random)!;
    expect(down.panes).toEqual([1, 2, 9, 5, 6, 3, 7, 8, 4]);
    const skipped = playWindowWeave(down, "rows", { action: "pass" }, random)!;
    expect(skipped).toEqual({ ...down, turn: "columns" });
    const up = playWindowWeave(skipped, "columns", { action: "rotate", line: 3, direction: "up" }, random)!;
    expect(up.panes).toEqual(across.panes);
    const finish = playWindowWeave(up, "rows", { action: "rotate", line: 2, direction: "right" }, random)!;
    expect(finish).toEqual({ target, panes: target, turn: null });
    expect(playWindowWeave(finish, "columns", { action: "pass" }, random)).toBeNull();
    expect(playWindowWeave(finish, "rows", { action: "rotate", line: 1, direction: "left" }, random)).toBeNull();
  });

  it("rejects the wrong seat, wrong direction, invalid lines and a premature restart without consuming randomness", () => {
    const random = () => { throw new Error("No new puzzle"); };
    const { state } = makeWindowPuzzle(makePrng(3));
    const move = { action: "rotate", line: 3, direction: "left" };
    const before = structuredClone(state);
    for (const input of [
      {}, { action: "restart" }, { action: "unknown" }, { ...move, direction: "down" },
      { ...move, direction: "up" }, { ...move, direction: "stop" }, { ...move, line: "1" },
      { ...move, line: 0 }, { ...move, line: 4 }, { ...move, line: 1.5 }, { ...move, line: NaN },
    ]) expect(playWindowWeave(state, "rows", input, random)).toBeNull();
    expect(playWindowWeave(state, "columns", move, random)).toBeNull();
    expect(playWindowWeave(state, "columns", { action: "pass" }, random)).toBeNull();
    expect(state).toEqual(before);
  });

  it("uses a known unsolved fallback when the scramble returns to the target", () => {
    // Three rotations on the first row, then cancel two on the second.
    const stream = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.5, 0, 0.5, 1 - 0.01];
    const { state, rotations } = makeWindowPuzzle(() => stream.shift()!);
    expect(state).toEqual({ target, panes: [1, 2, 3, 6, 4, 5, 7, 8, 9], turn: "rows" });
    expect(rotations).toEqual([{ role: "rows", line: 2, step: 1 }]);
    expect(playWindowWeave(state, "rows", { action: "rotate", line: 2, direction: "left" }, makePrng(0)))
      .toEqual({ target, panes: target, turn: null });
  });

  it("constructively solves each of 1,024 seeded scrambles in either seating order", () => {
    let passes = 0;
    for (let seed = 0; seed < 1024; seed++) {
      const random = makePrng(seed);
      const { state, rotations } = makeWindowPuzzle(random);
      expect(makeWindowPuzzle(makePrng(seed)).state).toEqual(state);
      expect(state.turn).toBe("rows");
      expect(state.panes).not.toEqual(target);
      expect([...state.panes].sort()).toEqual(target);
      if (rotations.length === 1) {
        expect(rotations).toEqual([{ role: "rows", line: 2, step: 1 }]);
      } else {
        expect(rotations).toHaveLength(5);
      }
      expect(rotations.at(-1)?.role).toBe("rows");
      for (const seats of [["a", "b"], ["b", "a"]]) {
        const roleFor = (session: string): WeaveRole => session === seats[0] ? "rows" : "columns";
        let current = state;
        for (const rotation of [...rotations].reverse()) {
          if (current.turn === null) break;
          if (current.turn !== rotation.role) {
            current = playWindowWeave(current, current.turn, { action: "pass" }, random)!;
            passes++;
          }
          const session = seats[rotation.role === "rows" ? 0 : 1];
          const direction = rotation.role === "rows" ? (rotation.step === 1 ? "left" : "right")
            : (rotation.step === 1 ? "up" : "down");
          const input: WindowWeaveInput = { action: "rotate", line: rotation.line, direction };
          current = playWindowWeave(current, roleFor(session), input, random)!;
        }
        expect(current).toEqual({ target, panes: target, turn: null });
      }
    }
    expect(passes).toBeGreaterThan(0);
  });
});
