import type { ActiveGame, WeaveRole, WindowWeaveInput, WindowWeaveState } from "@pixeloffice/shared";

/** The station and both board readouts use the same nine glass colors. */
export const WEAVE_PANES = [
  { color: "#efad55", symbol: "◆", name: "diamond" },
  { color: "#63d2c3", symbol: "●", name: "circle" },
  { color: "#e78387", symbol: "▲", name: "triangle" },
  { color: "#aabaf0", symbol: "✦", name: "star" },
  { color: "#f7d779", symbol: "✚", name: "cross" },
  { color: "#92d2e5", symbol: "■", name: "square" },
  { color: "#c7daa2", symbol: "◒", name: "half circle" },
  { color: "#caa3e4", symbol: "⬟", name: "pentagon" },
  { color: "#efad99", symbol: "✿", name: "flower" },
] as const;

function arrangement(value: unknown): value is number[] {
  return Array.isArray(value) && value.length === 9 && new Set(value).size === 9 &&
    value.every(n => Number.isInteger(n) && n >= 1 && n <= 9);
}

/** The room owns the rules. Validate its picture before showing controls. */
export function weavePicture(game: ActiveGame): WindowWeaveState | null {
  const picture = game.state as WindowWeaveState | null;
  if (game.type !== "window-weave" || !picture || !game.player1 || !game.player2 ||
      game.player1.sessionId === game.player2.sessionId ||
      !arrangement(picture.target) || !arrangement(picture.panes)) return null;
  const complete = picture.target.every((pane, index) => pane === picture.panes[index]);
  const { turn, restartVote } = picture;
  const finished = game.status === "gameover" && complete && turn === null &&
    (restartVote === undefined || restartVote === "rows" || restartVote === "columns");
  const playing = game.status === "playing" && !complete && (turn === "rows" || turn === "columns") &&
    restartVote === undefined;
  return finished || playing ? { ...picture, target: [...picture.target], panes: [...picture.panes] } : null;
}

export interface WeaveDisplay {
  turnId: number;
  role: WeaveRole;
  picture: WindowWeaveState | null;
  message: string;
  canMove: boolean;
  canRestart: boolean;
}

export function readWeave(game: ActiveGame, self: string): WeaveDisplay | null {
  if (game.type !== "window-weave" || typeof game.turnId !== "number" ||
      !Number.isSafeInteger(game.turnId) || game.turnId <= 0 || !self) return null;
  const role = game.player1?.sessionId === self ? "rows" : game.player2?.sessionId === self ? "columns" : undefined;
  if (!role) return null;
  const picture = weavePicture(game);
  const display: WeaveDisplay = {
    turnId: game.turnId, role, picture, canMove: false, canRestart: false,
    message: "Puzzle unavailable. Leave the table and try again.",
  };
  if (game.status === "waiting" && !game.player2 && game.state === null) {
    display.message = "Waiting for a colleague to join.";
  } else if (picture?.turn === null) {
    display.canRestart = picture.restartVote !== role;
    display.message = "Window complete" + (picture.restartVote === role ? " · Waiting for your colleague" :
      picture.restartVote ? " · Your colleague wants a new puzzle" : "");
  } else if (picture) {
    display.canMove = picture.turn === role;
    display.message = display.canMove
      ? (role === "rows" ? "Your turn · Slide a row left or right" : "Your turn · Slide a column up or down")
      : (role === "rows" ? "Your colleague’s turn · Columns" : "Your colleague’s turn · Rows");
  }
  return display;
}

/** A first restart vote can share a generation with the completed puzzle.
 * It may only add consent. A stale snapshot cannot take that consent away. */
export function advancesWeave(previous: WeaveDisplay, next: WeaveDisplay) {
  if (next.turnId !== previous.turnId) return next.turnId > previous.turnId;
  return previous.role === next.role && previous.picture?.turn === null && !previous.picture.restartVote &&
    next.picture?.turn === null && !!next.picture.restartVote &&
    next.picture.target.every((pane, i) => pane === previous.picture!.target[i]);
}

export function weaveControls(role: WeaveRole): { label: string; input: WindowWeaveInput }[] {
  const directions = role === "rows" ? ["left", "right"] as const : ["up", "down"] as const;
  const axis = role === "rows" ? "Row " : "Column ";
  return [1, 2, 3].flatMap(line => directions.map(direction => ({
    label: axis + line + " " + direction,
    input: { action: "rotate", direction, line },
  })));
}
