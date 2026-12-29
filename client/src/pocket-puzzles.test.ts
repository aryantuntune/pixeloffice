import { describe, expect, it } from "vitest";
import { blankPage, clues, editPage, PUZZLES, solved, SIDE, type Puzzle } from "./pocket-puzzles";

// Enumerate just 32 lines, then reject any row that breaks a column prefix.
// This proof belongs in tests. The client never needs a solver.
function solutions({ rows, columns }: Puzzle) {
  const lines = Array.from({ length: 1 << SIDE }, (_, bits) =>
    Array.from({ length: SIDE }, (_, column) => !!(bits & (1 << column))));
  const matches = (hint: number[]) => lines.filter(line =>
    line.map(v => v ? "#" : ".").join("").split(".").filter(Boolean).map(run => run.length).join() ===
    (hint[0] === 0 ? "" : hint.join()));
  const possible = columns.map(matches);
  const found: boolean[][] = [];
  function visit(chosen: boolean[][], options: boolean[][][]) {
    if (chosen.length === SIDE) { found.push(chosen.flat()); return; }
    for (const line of matches(rows[chosen.length])) {
      const next = options.map((list, column) => list.filter(candidate => candidate[chosen.length] === line[column]));
      if (next.every(list => list.length)) visit([...chosen, line], next);
    }
  }
  visit([], possible);
  return found;
}

describe("Pocket Puzzle Book", () => {
  it("uses runs separated by at least one space, and 0 for an empty line", () => {
    expect(clues([false, true, true, false, true])).toEqual([2, 1]);
    expect(clues([false, false, false, false, false])).toEqual([0]);
    expect(PUZZLES.find(p => p.name === "Mug")?.rows[0]).toEqual([0]);
  });

  it("includes six distinct pictures", () => {
    expect(new Set(PUZZLES.map(p => p.pattern.join())).size).toBe(6);
  });

  it.each(PUZZLES)("$name has one solution and never requires marking unused squares", puzzle => {
    expect(puzzle.pattern).toHaveLength(SIDE * SIDE);
    expect(solutions(puzzle)).toEqual([puzzle.pattern]);
    let page = blankPage();
    puzzle.pattern.forEach((filled, cell) => {
      if (!filled) return;
      expect(solved(puzzle, page)).toBe(false);
      page = editPage(page, { cell, tool: "filled" });
    });
    expect(solved(puzzle, page)).toBe(true);
    const cell = puzzle.pattern.indexOf(false);
    page = editPage(page, { cell, tool: "empty" });
    expect(solved(puzzle, page)).toBe(true);
    expect(solved(puzzle, editPage(page, { cell, tool: "filled" }))).toBe(false);
  });

  it("can replace, toggle and erase a mark and undo a reset", () => {
    const start = blankPage();
    expect(editPage(start, "undo")).toBe(start);
    expect(editPage(start, "reset")).toBe(start);
    let current = editPage(start, { cell: 24, tool: "empty" });
    expect(start.cells[24]).toBe("unknown");
    expect(current.cells[24]).toBe("empty");
    expect(editPage(current, { cell: 24, tool: "empty" }).cells[24]).toBe("unknown");
    current = editPage(current, { cell: 24, tool: "filled" });
    expect(editPage(current, "undo").cells[24]).toBe("empty");
    expect(editPage(current, { cell: 24, tool: "unknown" }).cells[24]).toBe("unknown");
    const reset = editPage(current, "reset");
    expect(reset.cells).toEqual(start.cells);
    expect(editPage(reset, "undo")).toEqual(current);
  });

  it("bounds history and ignores invalid and redundant operations", () => {
    let page = blankPage();
    for (const cell of [-1, 25, 1.5, NaN]) expect(editPage(page, { cell, tool: "filled" })).toBe(page);
    expect(editPage(page, { cell: 4, tool: "unknown" })).toBe(page);
    for (let i = 0; i < 200; i++) page = editPage(page, { cell: 0, tool: "filled" });
    expect(page.history).toHaveLength(32);
  });
});
