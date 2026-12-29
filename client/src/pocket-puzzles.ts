/** A pocket-sized nonogram. Motifs, moves and clues never leave this client. */
export const SIDE = 5;
export type Cell = "unknown" | "filled" | "empty";
export interface Puzzle {
  readonly name: string;
  readonly pattern: readonly boolean[];
  readonly rows: readonly number[][];
  readonly columns: readonly number[][];
}

export function clues(line: readonly boolean[]): number[] {
  const runs: number[] = [];
  let count = 0;
  for (const filled of line) {
    if (filled) count++;
    else if (count) { runs.push(count); count = 0; }
  }
  if (count) runs.push(count);
  return runs.length ? runs : [0];
}

function motif(name: string, picture: string): Puzzle {
  const rows = picture.split("/").map(row => [...row].map(cell => cell === "#"));
  return {
    name, pattern: rows.flat(), rows: rows.map(clues),
    columns: rows.map((_, column) => clues(rows.map(row => row[column]))),
  };
}

export const PUZZLES: readonly Puzzle[] = [
  motif("Desk lamp", ".###./#####/..#../..#../.###."),
  motif("Window", "#####/#.#.#/#####/#.#.#/#####"),
  motif("Plant", ".#.#./..#../.###./..#../.###."),
  motif("Clock", ".###./#.#.#/#.###/#...#/.###."),
  motif("Chair", ".###./.#.../.###./.#.#./.#.#."),
  motif("Mug", "...../####./#..##/#...#/####."),
];

export interface Page {
  readonly cells: readonly Cell[];
  readonly history: readonly (readonly Cell[])[];
}

export function blankPage(): Page {
  return { cells: Array<Cell>(SIDE * SIDE).fill("unknown"), history: [] };
}

export type Move = { cell: number; tool: Cell } | "undo" | "reset";

/** The most recent 32 edits on each page are reversible, including Reset. */
export function editPage(page: Page, move: Move): Page {
  const { cells, history } = page;
  if (move === "undo") {
    return history.length ? { cells: history[history.length - 1], history: history.slice(0, -1) } : page;
  }
  const next = cells.slice();
  if (move === "reset") {
    if (cells.every(cell => cell === "unknown")) return page;
    next.fill("unknown");
  } else {
    const { cell, tool } = move;
    if (!Number.isInteger(cell) || cell < 0 || cell >= cells.length) return page;
    next[cell] = cells[cell] === tool ? "unknown" : tool;
    if (next[cell] === cells[cell]) return page;
  }
  return { cells: next, history: [...history.slice(-31), cells] };
}

export function solved(puzzle: Puzzle, page: Page): boolean {
  return puzzle.pattern.every((filled, i) => filled === (page.cells[i] === "filled"));
}
