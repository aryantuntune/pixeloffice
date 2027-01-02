import type { ActiveGame, ConnectFourState, GamePlayer, TicTacToeState } from "@pixeloffice/shared";
import type { Store } from "./state";
import type { HudCallbacks } from "./hud";
import { measureControlReveal, revealFocusedControl } from "./control-visibility";

export const BOARD_RETRY_MS = 4_000;
type BoardType = "tic-tac-toe" | "connect-four";
type Picture = { cells: string[]; turn: string; lastCell?: number };
export interface BoardView {
  id: string;
  type: BoardType;
  readonly leavePending: boolean;
  update(game: ActiveGame): boolean;
  beginLeave(): boolean;
  destroy(): void;
}

export function isBoardGame(type: ActiveGame["type"]): type is BoardType {
  return type === "tic-tac-toe" || type === "connect-four";
}

/** Ignore an inconsistent marker while keeping the ordinary board usable.
 * An unversioned snapshot cannot safely change the local input fence. */
function confirmedCell(game: ActiveGame, turn: string, cells: string[], index?: number): number | undefined {
  if (index === undefined || !Number.isInteger(index) || index < 0 || index >= cells.length || !cells[index]) return;
  if (!Number.isSafeInteger(game.turnId)) return;
  const first = game.player1?.sessionId, second = game.player2?.sessionId;
  if (!first || !second || first === second || (turn !== first && turn !== second)) return;
  const finished = game.status === "gameover";
  if (finished) {
    // The rules keep the final mover's turn on a win or a full-board draw.
    if (game.winnerSessionId === null ? cells.includes("") : game.winnerSessionId !== turn) return;
  } else if (game.status !== "playing" || game.winnerSessionId !== null) return;
  const firstMoved = finished ? turn === first : turn === second;
  const tic = game.type === "tic-tac-toe";
  const firstPiece = tic ? "X" : "R";
  const secondPiece = tic ? "O" : "Y";
  if (cells[index] !== (firstMoved ? firstPiece : secondPiece)) return;
  const firstCount = cells.filter(mark => mark === firstPiece).length;
  const secondCount = cells.filter(mark => mark === secondPiece).length;
  if (firstCount - secondCount !== (firstMoved ? 1 : 0)) return;
  // A dropped disc must be the highest in a continuous stack.
  if (!tic) {
    for (let at = index % 7; at < cells.length; at += 7) {
      if (Boolean(cells[at]) !== (at >= index)) return;
    }
  }
  return index;
}

function picture(game: ActiveGame, type: BoardType): Picture | null {
  const raw = game.state as TicTacToeState | ConnectFourState | null;
  if (!raw || typeof raw.turn !== "string" || !Array.isArray(raw.board)) return null;
  const cells = type === "tic-tac-toe" ? raw.board :
    raw.board.length === 6 && raw.board.every(row => Array.isArray(row) && row.length === 7)
      ? (raw.board as string[][]).flat() : [];
  const marks = type === "tic-tac-toe" ? ["", "X", "O"] : ["", "R", "Y"];
  if (cells.length !== (type === "tic-tac-toe" ? 9 : 42) ||
      !cells.every(mark => typeof mark === "string" && marks.includes(mark))) return null;
  const copy = [...cells] as string[];
  return { cells: copy, turn: raw.turn, lastCell: confirmedCell(game, raw.turn, copy, raw.lastCell) };
}

function readable(mark: string): string {
  return mark === "R" ? "Red" : mark === "Y" ? "Yellow" : mark || "Empty";
}

/** Persistent native controls keyed by table and coordinate. All click/keyboard
 * handlers read the last accepted server snapshot, not their creation turn. */
export function mountBoardView(
  dialog: HTMLElement, store: Store, callbacks: HudCallbacks, id: string, type: BoardType, leave: () => void,
  onLeaveRetry: () => void,
): BoardView {
  const modal = dialog.closest("dialog")!;
  const ttt = type === "tic-tac-toe";
  const label = ttt ? "Tic-Tac-Toe" : "Connect Four";
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent?: HTMLElement) => {
    const element = document.createElement(tag);
    element.className = className;
    parent?.append(element);
    return element;
  };
  const text = (element: HTMLElement, value: string, beforeChange?: () => void) => {
    if (element.textContent === value) return;
    beforeChange?.();
    element.textContent = value;
  };
  const attr = (element: HTMLElement, key: string, value: string) => {
    if (element.getAttribute(key) !== value) element.setAttribute(key, value);
  };
  const header = node("div", "game-header", dialog);
  const title = node("h2", "game-title", header);
  title.id = "game-dialog-title";
  title.textContent = label;
  const leaveButton = node("button", "game-leave-btn", header);
  leaveButton.type = "button";
  leaveButton.textContent = "✕";
  leaveButton.title = "Leave Game";
  leaveButton.setAttribute("aria-label", "Leave game");
  leaveButton.onclick = leave;
  leaveButton.onkeydown = preventRepeatedActivation;

  const scores = node("div", "game-scoreboard board-scoreboard", dialog);
  function badge(first: boolean, mark: string) {
    const root = node("div", "game-player-badge " + (first ? "p1" : "p2"), scores);
    const name = node("span", "game-avatar-icon dept-chip");
    name.dataset.dept = first ? "Engineering" : "Design";
    const points = node("span", "game-score");
    root.append(...(first ? [name, points] : [points, name]));
    const placeholder = first ? "Empty" : "Waiting...";
    return (player: GamePlayer | null, score: number, self: string, beforeChange: () => void) => {
      const mine = !!self && player?.sessionId === self;
      text(name, (player?.name ?? placeholder) + " (" + mark + ")" + (mine ? " ·\u00a0You" : ""), beforeChange);
      text(points, String(score), beforeChange);
      root.classList.toggle("self", mine);
    };
  }
  const updateFirst = badge(true, ttt ? "X" : "Red");
  node("span", "game-vs", scores).textContent = "VS";
  const updateSecond = badge(false, ttt ? "O" : "Yellow");

  const content = node("div", "game-content board-content", dialog);
  const status = node("div", "game-turn-info", content);
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.setAttribute("aria-atomic", "true");
  status.tabIndex = -1;
  const waiting = node("div", "game-lobby", content);
  const spinner = node("div", "lobby-spinner", waiting);
  spinner.setAttribute("aria-hidden", "true");

  const board = node("div", ttt ? "ttt-grid" : "c4-container", content);
  board.setAttribute("role", "group");
  board.setAttribute("aria-label", label + " controls");
  const controlParent = ttt ? board : node("div", "c4-header-row", board);
  const controls: HTMLButtonElement[] = [];
  const slots: HTMLElement[] = [];
  const cellsForReaders: HTMLTableCellElement[] = [];
  // Only add a Tab stop when an independently scrolling region needs it.
  // The content can change even if the outer region keeps its dimensions.
  const scrollRegions = new Map([[scores, "Scroll scores and player names"]]);
  let scrollFrame: number | undefined;
  const syncScrollRegions = () => {
    scrollFrame = undefined;
    for (const [region, label] of scrollRegions) {
      const overflow = region.clientHeight > 0 && region.scrollHeight > region.clientHeight &&
        getComputedStyle(region).overflowY === "auto";
      if (overflow === region.hasAttribute("data-scroll")) continue;
      region.toggleAttribute("data-scroll", overflow);
      if (overflow) {
        region.tabIndex = 0;
        region.setAttribute("role", "region");
        region.setAttribute("aria-label", label);
      } else {
        // Moving to a wider viewport can remove the focused scroll stop.
        // Transfer focus before removing tabindex so the next Tab stays
        // in the game. Never move focus from a different control.
        if (document.activeElement === region && !destroyed) {
          const playable = controls.filter(button => !button.disabled);
          const next = region === scores ? playable[0] : playable.at(-1);
          (next ?? (over.hidden ? leaveButton : returnButton)).focus({ preventScroll: true });
        }
        region.removeAttribute("tabindex");
        region.removeAttribute("role");
        region.removeAttribute("aria-label");
      }
    }
  };
  // A cue can change the track height. Apply the measured state outside
  // ResizeObserver delivery and coalesce notifications from both regions.
  const scrollObserver = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
    if (scrollFrame === undefined) scrollFrame = window.requestAnimationFrame(syncScrollRegions);
  });
  scrollObserver?.observe(scores);
  for (const player of Array.from(scores.children)) scrollObserver?.observe(player);
  for (let index = 0; index < (ttt ? 9 : 7); index++) {
    const button = node("button", ttt ? "ttt-cell" : "c4-col-btn", controlParent);
    button.type = "button";
    button.textContent = ttt ? "" : "▼";
    button.onclick = () => move(index);
    button.onkeydown = event => arrow(event, index);
    controls.push(button);
  }
  if (!ttt) {
    // The colored circles are decorative here. A separate semantic table
    // supplies real row and column relationships for nonvisual exploration.
    const scroll = node("div", "c4-scroll", board);
    const grid = node("div", "c4-grid", scroll);
    grid.setAttribute("aria-hidden", "true");
    scrollRegions.set(scroll, "Scroll Connect Four board");
    scrollObserver?.observe(scroll);
    scrollObserver?.observe(grid);
    for (let index = 0; index < 42; index++) {
      const slot = node("div", "c4-slot", grid);
      Object.assign(slot.style, { display: "grid", placeItems: "center", color: "#0a0d12", fontWeight: "700" });
      slots.push(slot);
    }
    // Clip a wrapper: the table's min-content width can exceed the dialog
    // even when the table itself is styled as a visually hidden 1px box.
    const table = node("table", "", node("div", "c4-readout", board));
    table.setAttribute("aria-label", "Connect Four board, rows from top to bottom");
    const headings = table.createTHead().insertRow();
    const corner = document.createElement("th");
    corner.scope = "col";
    corner.textContent = "Row";
    headings.append(corner);
    for (let column = 0; column < 7; column++) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = "Column " + (column + 1);
      headings.append(th);
    }
    const body = table.createTBody();
    for (let row = 0; row < 6; row++) {
      const tr = body.insertRow();
      const th = document.createElement("th");
      th.scope = "row";
      th.textContent = "Row " + (row + 1);
      tr.append(th);
      for (let column = 0; column < 7; column++) cellsForReaders.push(tr.insertCell());
    }
  }

  const over = node("div", "game-over-banner", content);
  const resultTitle = node("h3", "game-over-title", over);
  const finalScore = node("div", "game-over-stats", over);
  const returnButton = node("button", "game-over-btn", over);
  returnButton.type = "button";
  returnButton.textContent = "Return to Office";
  returnButton.onclick = leave;
  returnButton.onkeydown = preventRepeatedActivation;
  // Native Tab can stop with the result action partly below the short
  // game track. Measure once after native focus scrolling has settled.
  let resultFrame: number | undefined;
  returnButton.onfocus = () => {
    if (resultFrame !== undefined) window.cancelAnimationFrame(resultFrame);
    resultFrame = window.requestAnimationFrame(() => {
      resultFrame = undefined;
      if (document.activeElement === returnButton) revealFocusedControl(modal, undefined, dialog);
    });
  };
  const reconnectButton = node("button", "game-over-btn", content);
  reconnectButton.type = "button";
  reconnectButton.textContent = "Reload office to reconnect";
  reconnectButton.onclick = () => { if (!destroyed) location.reload(); };
  reconnectButton.onkeydown = preventRepeatedActivation;
  // Existing styles specify display on these containers. Set display as well
  // as hidden so CSS cannot accidentally leave inactive controls visible.
  const visible = (element: HTMLElement, show: boolean, display = "") => {
    if (element.hidden === show) element.hidden = !show;
    const nextDisplay = show ? display : "none";
    if (element.style.display !== nextDisplay) element.style.display = nextDisplay;
  };

  let game: ActiveGame | undefined;
  let current: Picture | null = null;
  let revisionKey = "";
  let snapshotKey = "";
  let pending: string | undefined;
  let moveTimer: number | undefined;
  let retryMove = false;
  let moveIndex = -1;
  let legacyUnconfirmed = false;
  let leaving: false | "pending" | "retry" = false;
  let leaveTimer: number | undefined;
  let destroyed = false;
  let preferred = -1;

  function owner(next: ActiveGame): boolean {
    const self = store.get().selfId;
    return next.player1?.sessionId === self || next.player2?.sessionId === self;
  }
  function canMove(index: number): boolean {
    if (destroyed || leaving || !game || !current || game.status !== "playing" ||
        !owner(game) || current.turn !== store.get().selfId || pending === revisionKey ||
        (retryMove && index !== moveIndex)) return false;
    return current.cells[index] === "";
  }
  function cancelMove() {
    if (moveTimer !== undefined) window.clearTimeout(moveTimer);
    moveTimer = undefined;
    pending = undefined;
    retryMove = legacyUnconfirmed = false;
    moveIndex = -1;
  }
  function cancelLeave() {
    if (leaveTimer !== undefined) window.clearTimeout(leaveTimer);
    leaveTimer = undefined;
    leaving = false;
  }
  function preventRepeatedActivation(event: KeyboardEvent) {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  }
  function move(index: number): void {
    if (!canMove(index) || !game) return;
    const owned = revisionKey;
    pending = owned;
    moveIndex = index;
    retryMove = false;
    refresh();
    // Focus repair can synchronously dispatch a listener that supersedes
    // this turn or even destroys the view. Never send from a retired action.
    if (destroyed || leaving || !game || !current || revisionKey !== owned || pending !== owned ||
        game.status !== "playing" || !owner(game) || current.turn !== store.get().selfId ||
        current.cells[index] !== "") return;
    moveTimer = window.setTimeout(() => {
      moveTimer = undefined;
      if (destroyed || !game || !owner(game) || revisionKey !== owned || pending !== owned) return;
      if (game.turnId === undefined) {
        // A legacy request has no wire generation, so an ambiguous move
        // cannot safely be repeated. Leaving remains available.
        legacyUnconfirmed = true;
      } else {
        pending = undefined;
        retryMove = true;
      }
      // A retry needs a new deliberate action, not a held Enter key.
      preferred = -1;
      refresh();
    }, BOARD_RETRY_MS);
    callbacks.onGameInput(game.id, ttt ? { cellIndex: index } : { colIndex: index }, game.turnId);
  }
  function arrow(event: KeyboardEvent, index: number) {
    preventRepeatedActivation(event);
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const enabled = controls.map((button, i) => button.disabled ? -1 : i).filter(i => i >= 0);
    if (!enabled.length) return;
    if (event.key === "Home" || event.key === "End") {
      controls[event.key === "Home" ? enabled[0] : enabled[enabled.length - 1]].focus();
      return;
    }
    const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 :
      event.key === "ArrowUp" ? (ttt ? -3 : -1) : (ttt ? 3 : 1);
    for (let target = index + delta; target >= 0 && target < controls.length; target += delta) {
      if (ttt && Math.abs(delta) === 1 && Math.floor(target / 3) !== Math.floor(index / 3)) return;
      if (!controls[target].disabled) { controls[target].focus(); return; }
    }
  }

  function outcome(next: ActiveGame) {
    const self = store.get().selfId;
    if (next.winnerSessionId === null) return { title: "DRAW GAME", detail: "Draw game.", style: "#e6ecf2" };
    if (next.winnerSessionId === self && owner(next)) return { title: "VICTORY!", detail: "You won!", style: "#3ecf6e" };
    if (owner(next)) return { title: "DEFEAT", detail: "You lost.", style: "#ef6258" };
    const winner = [next.player1, next.player2].find(player => player?.sessionId === next.winnerSessionId);
    return { title: "GAME OVER", detail: (winner?.name || "The winning player") + " won.", style: "#e6ecf2" };
  }
  function refresh() {
    if (!game || destroyed) return;
    const focused = document.activeElement;
    const index = controls.indexOf(focused as HTMLButtonElement);
    const fromBoard = index >= 0 || (focused === status && preferred >= 0);
    const wanted = index >= 0 ? index : preferred;
    const next = game;
    const seated = owner(next);
    const self = store.get().selfId;
    const isMyTurn = seated && current?.turn === self && next.status === "playing";
    // A name can wrap without resizing the dialog. Measure once, just
    // before the first visible change, and respect an existing scroll.
    let measured = false;
    let visibleAt: number | undefined;
    function beforeScoreChange() {
      if (measured) return;
      measured = true;
      if (focused?.matches("button:enabled:focus-visible") && document.hasFocus() &&
          dialog.contains(focused) && focused.closest("dialog") === modal && !focused.closest('[aria-disabled="true"]') &&
          measureControlReveal(dialog, focused)?.visible) visibleAt = dialog.scrollTop;
    }
    updateFirst(next.player1, next.score1, self, beforeScoreChange);
    updateSecond(next.player2, next.score2, self, beforeScoreChange);

    const playing = next.status === "playing";
    const ended = next.status === "gameover";
    visible(waiting, next.status === "waiting" || next.status === "idle");
    visible(board, !!current && (playing || ended));
    visible(over, ended);
    const recovery = leaving === "retry" || (!leaving && (retryMove || legacyUnconfirmed));
    visible(reconnectButton, recovery);
    let message: string;
    if (leaving === "pending") message = "Leaving game…";
    else if (leaving === "retry") message = "Leave not confirmed. Try Leave again, or reload to reconnect if it stays unconfirmed.";
    else if (ended) {
      const result = outcome(next);
      text(resultTitle, result.title);
      resultTitle.style.color = result.style;
      resultTitle.className = result.title === "VICTORY!" ? "banner-victory animate-victory" : "game-over-title";
      const score = "Final score: " + next.score1 + " – " + next.score2;
      text(finalScore, score);
      message = result.detail + " " + score;
    } else if (!playing) message = (seated ? "" : "Spectating. ") + "Waiting for an opponent to join…";
    else if (!current) message = "Board unavailable. Leave and rejoin.";
    else if (legacyUnconfirmed) message = "Move not confirmed. Leave and rejoin or reload to reconnect before playing again.";
    else if (pending === revisionKey) message = "Move sent. Waiting for turn update…";
    else if (retryMove) message = "Move not confirmed. Retry the same move, or reload to reconnect if it stays unconfirmed.";
    else if (isMyTurn) message = "Your turn!";
    else {
      const turn = [next.player1, next.player2].find(player => player?.sessionId === current!.turn);
      message = (seated ? "" : "Spectating. ") + (turn?.name ?? "Opponent") + "’s turn…";
    }
    text(status, message);
    status.classList.toggle("active", !!isMyTurn && !leaving && pending !== revisionKey);
    attr(leaveButton, "aria-disabled", String(leaving === "pending"));
    attr(returnButton, "aria-disabled", String(leaving === "pending"));
    controls.forEach((button, i) => {
      const mark = current?.cells[i] ?? "";
      const disabled = !canMove(i);
      if (button.disabled !== disabled) button.disabled = disabled;
      if (ttt) {
        text(button, mark);
        button.style.color = mark === "X" ? "#ef6258" : mark === "O" ? "#2e6fd8" : "";
        const last = current?.lastCell === i;
        button.toggleAttribute("data-last-move", last);
        const position = "Row " + (Math.floor(i / 3) + 1) + ", column " + (i % 3 + 1);
        attr(button, "aria-label", position + ": " + readable(mark) + (last ? ", Last move" : ""));
      } else {
        const filled = current?.cells.filter((mark, at) => at % 7 === i && !!mark).length ?? 0;
        attr(button, "aria-label", "Column " + (i + 1) + ": " + filled + " of 6 filled" + (filled === 6 ? ", full" : ""));
      }
    });
    if (!ttt) slots.forEach((slot, i) => {
      const mark = current?.cells[i] ?? "";
      slot.classList.toggle("red", mark === "R");
      slot.classList.toggle("yellow", mark === "Y");
      const last = current?.lastCell === i;
      slot.toggleAttribute("data-last-move", last);
      text(slot, mark);
      text(cellsForReaders[i], readable(mark) + (last ? " · Last move" : ""));
    });

    // Never refocus the board merely because the turn changed. Only repair
    // actual focus from a board control (or the status it fell back to).
    // Let the dialog scroll to reveal each target on short screens.
    if (!document.hasFocus()) return;
    if (fromBoard) {
      if (ended && !leaving) {
        preferred = wanted;
        returnButton.focus();
      } else if (controls[wanted] && !controls[wanted].disabled) {
        preferred = -1;
        if (focused !== controls[wanted]) controls[wanted].focus();
      } else {
        const available = controls.map((button, i) => ({ button, i }))
          .filter(({ button }) => !button.disabled)
          .sort((a, b) => Math.abs(a.i - wanted) - Math.abs(b.i - wanted) || a.i - b.i)[0];
        if (available) {
          preferred = -1;
          available.button.focus();
        } else {
          preferred = wanted;
          if (focused !== status) status.focus();
        }
      }
    } else if (focused === returnButton && !ended || focused === reconnectButton && !recovery) {
      preferred = -1;
      status.focus();
    } else preferred = -1;

    if (visibleAt !== undefined && !destroyed && document.activeElement === focused && dialog.scrollTop === visibleAt) {
      revealFocusedControl(modal, undefined, dialog);
    }
  }
  return {
    id, type,
    update(next) {
      if (destroyed || next.id !== id || next.type !== type) return false;
      if (game?.turnId !== undefined && (next.turnId === undefined || next.turnId < game.turnId)) return false;
      const data = picture(next, type);
      const snapshot = JSON.stringify([next.status, next.player1?.sessionId, next.player2?.sessionId,
        next.winnerSessionId, next.score1, next.score2, data]);
      // The same opaque server token cannot express two different boards.
      if (game?.turnId !== undefined && next.turnId === game.turnId && snapshot !== snapshotKey) return false;
      // Legacy servers may omit a token; the actual board/turn/seat snapshot
      // then serves as a local double-submit fence.
      const key = next.turnId === undefined ? snapshot : String(next.turnId);
      if (key !== revisionKey) cancelMove();
      if (!owner(next)) cancelLeave();
      revisionKey = key;
      snapshotKey = snapshot;
      game = { ...next, player1: next.player1 && { ...next.player1 }, player2: next.player2 && { ...next.player2 } };
      current = data;
      refresh();
      return true;
    },
    get leavePending() { return leaving === "pending"; },
    beginLeave() {
      if (destroyed || leaving === "pending") return false;
      cancelMove();
      leaving = "pending";
      refresh();
      if (!destroyed && leaving === "pending") leaveTimer = window.setTimeout(() => {
        leaveTimer = undefined;
        if (destroyed || leaving !== "pending") return;
        // Explicit retry only. The server still checks current table ownership.
        leaving = "retry";
        refresh();
        if (!destroyed) onLeaveRetry();
      }, BOARD_RETRY_MS);
      return true;
    },
    destroy() {
      destroyed = true;
      scrollObserver?.disconnect();
      if (scrollFrame !== undefined) window.cancelAnimationFrame(scrollFrame);
      if (resultFrame !== undefined) window.cancelAnimationFrame(resultFrame);
      returnButton.onfocus = null;
      cancelMove();
      cancelLeave();
      game = undefined;
      current = null;
      controls.forEach(button => { button.onclick = null; button.onkeydown = null; });
      leaveButton.onclick = returnButton.onclick = reconnectButton.onclick = null;
      leaveButton.onkeydown = returnButton.onkeydown = reconnectButton.onkeydown = null;
    },
  };
}
