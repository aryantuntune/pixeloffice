import type { ActiveGame, ConnectFourState, TicTacToeState } from "@pixeloffice/shared";

export function startBoard(game: ActiveGame) {
  const turn = game.player1!.sessionId;
  if (game.type === "tic-tac-toe") game.state = { turn, board: Array<string>(9).fill("") };
  else if (game.type === "connect-four") {
    game.state = { turn, board: Array.from({ length: 6 }, () => Array<string>(7).fill("")) };
  }
}

function hasLine(grid: string[][], row: number, col: number, length: number) {
  const token = grid[row][col];
  for (const [dy, dx] of [[0, 1], [1, 0], [1, 1], [1, -1]]) {
    let count = 1;
    for (const direction of [1, -1]) {
      let y = row + direction * dy;
      let x = col + direction * dx;
      while (grid[y]?.[x] === token) {
        count++;
        y += direction * dy;
        x += direction * dx;
      }
    }
    if (count >= length) return true;
  }
  return false;
}

/** A winning line must include the last move. Both games keep their existing
 * wire shapes, including the flat nine-cell tic-tac-toe board. */
export function playBoard(game: ActiveGame, actor: string, input: Record<string, unknown>): boolean {
  const state = game.state as TicTacToeState | ConnectFourState;
  if (state.turn !== actor) return false;
  const first = actor === game.player1!.sessionId;
  let won: boolean, full: boolean;
  if (game.type === "tic-tac-toe") {
    const board = (state as TicTacToeState).board;
    const index = input.cellIndex;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > 8 || board[index]) return false;
    board[index] = first ? "X" : "O";
    state.lastCell = index;
    const grid = [board.slice(0, 3), board.slice(3, 6), board.slice(6)];
    won = hasLine(grid, Math.floor(index / 3), index % 3, 3);
    full = board.every(Boolean);
  } else if (game.type === "connect-four") {
    const board = (state as ConnectFourState).board;
    const column = input.colIndex;
    if (typeof column !== "number" || !Number.isInteger(column) || column < 0 || column > 6) return false;
    let row = 5;
    while (row >= 0 && board[row][column]) row--;
    if (row < 0) return false;
    board[row][column] = first ? "R" : "Y";
    state.lastCell = row * 7 + column;
    won = hasLine(board, row, column, 4);
    full = board[0].every(Boolean);
  } else return false;
  if (won) {
    game.status = "gameover";
    game.winnerSessionId = actor;
    if (first) game.score1++;
    else game.score2++;
  } else if (full) {
    game.status = "gameover";
    game.winnerSessionId = null;
  } else state.turn = first ? game.player2!.sessionId : game.player1!.sessionId;
  return true;
}
