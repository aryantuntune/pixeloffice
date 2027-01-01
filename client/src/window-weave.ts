import type { ActiveGame, WeaveRole, WindowWeaveState } from "@pixeloffice/shared";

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
      game.player1.sessionId === game.player2.sessionId || !Number.isSafeInteger(game.turnId) ||
      !arrangement(picture.target) || !arrangement(picture.panes)) return null;
  const complete = picture.target.every((pane, index) => pane === picture.panes[index]);
  const { turn, restartVote } = picture;
  if (game.status === "gameover" && complete && turn === null &&
      (restartVote === undefined || restartVote === "rows" || restartVote === "columns")) {
    return { ...picture, target: [...picture.target], panes: [...picture.panes] };
  }
  if (game.status === "playing" && !complete && (turn === "rows" || turn === "columns") && !restartVote) {
    return { ...picture, target: [...picture.target], panes: [...picture.panes] };
  }
  return null;
}

export function weaveSeat(game: ActiveGame, self: string): WeaveRole | undefined {
  if (game.player1?.sessionId === self) return "rows";
  if (game.player2?.sessionId === self) return "columns";
}
