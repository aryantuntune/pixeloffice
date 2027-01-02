import type { ActiveGame, GamePlayer, WindowWeaveInput } from "@pixeloffice/shared";
import { advancesWeave, readWeave, WEAVE_PANES, weaveControls, type WeaveDisplay } from "../window-weave";
import { BOARD_RETRY_MS } from "./board-games";
import { revealFocusedControl } from "./control-visibility";
import type { HudCallbacks } from "./hud";
import type { Store } from "./state";
import "./window-weave.css";

export interface WeaveView {
  id: string;
  type: "window-weave";
  readonly leavePending: boolean;
  update(game: ActiveGame): boolean;
  beginLeave(): boolean;
  destroy(): void;
}

function makeWindow(title: string) {
  const table = document.createElement("table");
  table.createCaption().textContent = title;
  const header = table.createTHead().insertRow();
  header.insertCell();
  function heading(row: HTMLTableRowElement, index: number, scope: "row" | "col") {
    const th = document.createElement("th");
    th.scope = scope;
    th.textContent = String(index + 1);
    row.append(th);
  }
  const body = table.createTBody();
  const cells: HTMLTableCellElement[] = [];
  for (let y = 0; y < 3; y++) {
    heading(header, y, "col");
    const row = body.insertRow();
    heading(row, y, "row");
    for (let x = 0; x < 3; x++) {
      const cell = row.insertCell();
      const symbol = document.createElement("span");
      symbol.setAttribute("aria-hidden", "true");
      cell.append(symbol, document.createElement("b"));
      cells.push(cell);
    }
  }
  return {
    table,
    paint(panes: readonly number[]) {
      panes.forEach((number, index) => {
        const cell = cells[index];
        if (cell.dataset.pane === String(number)) return;
        const pane = WEAVE_PANES[number - 1];
        cell.dataset.pane = String(number);
        cell.style.setProperty("--glass", pane.color);
        cell.setAttribute("aria-label", number + " " + pane.name);
        cell.firstElementChild!.textContent = pane.symbol;
        cell.lastElementChild!.textContent = String(number);
      });
    },
  };
}

/** Keep the buttons and both windows mounted through ordinary turns. The
 * room alone decides which input succeeds, including a shared restart. */
export function mountWeaveView(
  panel: HTMLElement, store: Store, callbacks: HudCallbacks, id: string, leave: () => void,
  onLeaveRetry: () => void,
): WeaveView {
  const modal = panel.closest("dialog")!;
  panel.dataset.weave = "";
  const header = document.createElement("div");
  header.className = "game-header";
  const title = document.createElement("h2");
  title.className = "game-title";
  title.id = "game-dialog-title";
  title.textContent = "Window Weave";
  const leaveButton = document.createElement("button");
  leaveButton.className = "game-leave-btn";
  leaveButton.type = "button";
  leaveButton.textContent = "Leave game";
  leaveButton.onclick = leave;
  header.append(title, leaveButton);

  const seats = document.createElement("div");
  seats.className = "weave-seats";
  const rows = document.createElement("div"), columns = document.createElement("div");
  seats.append(rows, columns);
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.setAttribute("aria-atomic", "true");
  status.tabIndex = -1;
  const previous = document.createElement("p");
  previous.className = "weave-previous";
  previous.textContent = "Previous puzzle · Window complete";
  const hint = document.createElement("p");
  hint.className = "weave-hint";
  hint.textContent = "Take turns sliding three panes. Match all nine numbers to the target.";

  const target = makeWindow("Target"), current = makeWindow("Our window");
  const windows = document.createElement("div");
  windows.className = "weave-windows";
  windows.append(target.table, current.table);
  const controls = document.createElement("div");
  controls.className = "weave-controls";
  const moves = document.createElement("div");
  moves.className = "weave-moves";
  const button = (label: string, input: WindowWeaveInput) => {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = label;
    control.onclick = () => { if (control.isConnected) send(input); };
    return control;
  };
  const pass = button("Pass turn", { action: "pass" });
  const restart = button("New puzzle", { action: "restart" });
  controls.append(moves, pass, restart);
  panel.append(header, seats, status, previous, hint, windows, controls);

  let view: WeaveDisplay | null = null;
  let destroyed = false;
  let previousComplete = false;
  let pending: "move" | "restart" | "leave" | undefined;
  let retry: number | undefined;
  let notice = "";

  function cancelPending() {
    if (retry !== undefined) window.clearTimeout(retry);
    retry = undefined;
    pending = undefined;
    notice = "";
  }

  function refresh() {
    const picture = view?.picture;
    const moving = !!picture && picture.turn !== null;
    const finished = picture?.turn === null;
    const focus = document.activeElement;
    const text = pending === "leave" ? "Leaving game…" : pending ? "Waiting for the table…" :
      notice || view?.message || "Puzzle unavailable. Leave the table and try again.";
    if (status.textContent !== text) status.textContent = text;
    status.classList.toggle("weave-complete", finished && !pending);
    previous.hidden = !previousComplete;
    hint.hidden = finished;
    windows.hidden = !picture;
    controls.hidden = !picture;
    moves.hidden = pass.hidden = !moving;
    restart.hidden = !finished;
    moves.querySelectorAll("button").forEach(item => { item.disabled = !view?.canMove || !!pending; });
    pass.disabled = !view?.canMove || !!pending;
    restart.disabled = !view?.canRestart || !!pending;
    leaveButton.setAttribute("aria-disabled", String(pending === "leave"));
    if (focus instanceof HTMLButtonElement && controls.contains(focus) && (focus.disabled || focus.closest("[hidden]"))) {
      status.focus({ preventScroll: true });
      revealFocusedControl(modal, undefined, panel);
    }
  }

  function begin(action: "move" | "restart" | "leave") {
    cancelPending();
    pending = action;
    refresh();
    if (destroyed || pending !== action) return false;
    // Explicit recovery from a lost reply. Never resend a move or a vote.
    retry = window.setTimeout(() => {
      if (destroyed || pending !== action) return;
      cancelPending();
      notice = action === "leave" ? "Leave not confirmed. Try again." : "No update yet. Check the board and try again.";
      refresh();
      if (action === "leave" && !destroyed) onLeaveRetry();
    }, BOARD_RETRY_MS);
    return true;
  }

  function send(input: WindowWeaveInput) {
    const owner = view;
    if (destroyed || !modal.open || pending || !owner || store.get().selfId !== self ||
        !(input.action === "restart" ? owner.canRestart : owner.canMove)) return;
    const action = input.action === "restart" ? "restart" : "move";
    if (begin(action) && view === owner && modal.open) callbacks.onGameInput(id, input, owner.turnId);
  }

  const self = store.get().selfId;
  function seat(element: HTMLElement, name: string, player: GamePlayer | null, mine: boolean) {
    const text = name + " · " + (player?.name ?? "Open seat") + (mine ? " · You" : "");
    if (text !== element.textContent) element.textContent = text;
    element.classList.toggle("self", mine);
  }

  return {
    id, type: "window-weave",
    update(game) {
      if (destroyed || game.id !== id || game.type !== "window-weave") return false;
      const next = readWeave(game, self);
      if (view && (!next || !advancesWeave(view, next))) return false;
      if (pending !== "leave" && (next?.turnId !== view?.turnId || !next?.canRestart)) cancelPending();
      previousComplete = game.status === "waiting" && view?.picture?.turn === null;
      if (next && next.role !== view?.role) {
        moves.replaceChildren(...weaveControls(next.role).map(({ label, input }) => button(label, input)));
      }
      view = next;
      seat(rows, "Rows", game.player1, next?.role === "rows");
      seat(columns, "Columns", game.player2, next?.role === "columns");
      if (next?.picture) {
        target.paint(next.picture.target);
        current.paint(next.picture.panes);
      }
      refresh();
      return !!next;
    },
    get leavePending() { return pending === "leave"; },
    beginLeave() {
      return !destroyed && pending !== "leave" && begin("leave");
    },
    destroy() {
      destroyed = true;
      cancelPending();
      view = null;
      delete panel.dataset.weave;
      leaveButton.onclick = null;
      controls.querySelectorAll("button").forEach(control => { control.onclick = null; });
    },
  };
}
