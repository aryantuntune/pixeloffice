import type { WeaveRole, WindowWeaveState } from "@pixeloffice/shared";
import type { Prng } from "./pool/prng";

interface Rotation {
  role: WeaveRole;
  line: number;
  step: -1 | 1;
}

function rotate(panes: readonly number[], { role, line, step }: Rotation) {
  const start = role === "rows" ? 3 * (line - 1) : line - 1;
  const stride = role === "rows" ? 1 : 3;
  const next = [...panes];
  for (let i = 0; i < 3; i++) {
    next[start + ((i + step + 3) % 3) * stride] = panes[start + i * stride];
  }
  return next;
}

function solved(panes: readonly number[], target: readonly number[]) {
  return panes.every((pane, i) => pane === target[i]);
}

/** Generate only reachable boards. The last rotation is always a row, so
 * Rows can start undoing it. A pass can hand back a repeated axis. Only the
 * initial state enters the match. Tests can replay the inverse rotations. */
export function makeWindowPuzzle(random: Prng) {
  const target = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const rotations: Rotation[] = [];
  let panes = target;
  for (let i = 0; i < 5; i++) {
    const move: Rotation = {
      role: i === 4 || random() < 0.5 ? "rows" : "columns",
      line: 1 + Math.floor(random() * 3),
      step: random() < 0.5 ? -1 : 1,
    };
    panes = rotate(panes, move);
    rotations.push(move);
  }
  if (solved(panes, target)) {
    const fallback: Rotation = { role: "rows", line: 2, step: 1 };
    panes = rotate(target, fallback);
    rotations.splice(0, rotations.length, fallback);
  }
  const state: WindowWeaveState = { target, panes, turn: "rows" };
  return { state, rotations };
}

/** Return a new snapshot only for an accepted action by this seat. */
export function playWindowWeave(
  state: WindowWeaveState, role: WeaveRole, input: Record<string, unknown>, random: Prng,
): WindowWeaveState | null {
  if (state.turn === null) {
    if (input.action !== "restart" || state.restartVote === role) return null;
    return state.restartVote ? makeWindowPuzzle(random).state : { ...state, restartVote: role };
  }
  if (state.turn !== role) return null;
  const next = role === "rows" ? "columns" : "rows";
  if (input.action === "pass") return { ...state, turn: next };
  const { line, direction } = input;
  if (input.action !== "rotate" || typeof line !== "number" || !Number.isInteger(line) || line < 1 || line > 3) return null;
  const positive = role === "rows" ? "right" : "down";
  const negative = role === "rows" ? "left" : "up";
  if (direction !== positive && direction !== negative) return null;
  const panes = rotate(state.panes, { role, line, step: direction === positive ? 1 : -1 });
  return { ...state, panes, turn: solved(panes, state.target) ? null : next };
}
