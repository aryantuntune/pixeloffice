import type { ActiveGame } from "@pixeloffice/shared";
import { ClipboardCopy } from "../clipboard-copy";
import { invitationText } from "../game-invitation";
import { sameWait, waitingSeat, type WaitingSeat } from "../game-seats";
import { BOARD_RETRY_MS } from "./board-games";
import { revealFocusedControl } from "./control-visibility";
import { showManualCopy } from "./manual-copy";
import type { Store, UiState } from "./state";
import "./game-invitation.css";

/** The waiting row belongs to the accepted seat and the installed floor.
 * It stays outside the Pool chooser and the board's rebuilt contents. */
export function mountGameInvitation(panel: HTMLElement, store: Store, placedGames: boolean) {
  const modal = panel.closest("dialog")!;
  let wait: WaitingSeat | undefined;
  let suspended = false;
  let retry: number | undefined;
  let destroyed = false;
  let current: ReturnType<typeof createRow> | undefined;

  function restoreFocus(row: HTMLElement) {
    if (!modal.open || !row.contains(document.activeElement)) return;
    const leave = panel.querySelector<HTMLButtonElement>(".game-leave-btn");
    if (leave?.isConnected && !leave.closest("[hidden], [inert], :disabled")) {
      leave.focus({ preventScroll: true });
      revealFocusedControl(modal, undefined, panel);
    }
  }

  function retire() {
    const owner = current;
    if (!owner) return;
    current = undefined;
    owner.dispose();
    restoreFocus(owner.row);
    owner.row.remove();
  }

  function createRow(seat: WaitingSeat, { floor, building, selfId }: UiState) {
    const value = invitationText(seat, { floor, building, selfId }, placedGames);
    const row = document.createElement("div");
    row.className = "game-invitation";
    row.innerHTML = `
      <p class="game-invitation-text"></p>
      <button type="button">Copy invitation</button>
      <p class="game-invitation-feedback" role="status"></p>
      <label hidden>Invitation text<textarea readonly rows="3"></textarea></label>`;
    const text = row.querySelector<HTMLElement>(".game-invitation-text")!;
    const button = row.querySelector("button")!;
    const feedback = row.querySelector<HTMLElement>(".game-invitation-feedback")!;
    const manual = row.querySelector("label")!;
    const field = row.querySelector("textarea")!;
    const copy = new ClipboardCopy();
    text.textContent = value;

    function ownsRow() {
      const view = store.get();
      return !destroyed && wait === seat && !suspended && current?.row === row && modal.open &&
        row.isConnected && !row.closest("[hidden], [inert]") && view.selfId === selfId &&
        view.floor === floor && view.building === building;
    }

    // Only the optional row yields to the game controls. Measure the actual
    // scrollport, including the space taken by any concurrent call controls.
    function fit() {
      if (current?.row !== row || !modal.open || !panel.clientWidth) return;
      row.hidden = false;
      // Once a copy has started, the requested result must stay reachable
      // through the game's own scrollport even if the available room changes.
      if (feedback.textContent || (panel.scrollHeight <= panel.clientHeight + 1 &&
          panel.scrollWidth <= panel.clientWidth + 1 && row.scrollWidth <= row.clientWidth + 1)) return;
      restoreFocus(row);
      row.hidden = true;
    }
    // Revealing the row can resize its own scrollport. Defer the measurement
    // until after delivery, and coalesce notifications from the two boxes.
    let frame: number | undefined;
    const size = window.ResizeObserver ? new ResizeObserver(() => {
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        fit();
      });
    }) : undefined;
    size?.observe(panel);
    size?.observe(row);
    button.onclick = async () => {
      if (!ownsRow() || button.hasAttribute("aria-disabled")) return;
      manual.hidden = true;
      text.hidden = false;
      feedback.textContent = "Copying…";
      button.setAttribute("aria-disabled", "true");
      const result = await copy.copy(value, message => navigator.clipboard.writeText(message));
      if (!result || !ownsRow()) return;
      button.removeAttribute("aria-disabled");
      if (result === "copied") feedback.textContent = "Invitation copied.";
      else {
        text.hidden = true;
        feedback.textContent = "Copy unavailable. Select and copy the invitation.";
        showManualCopy(button, field, value);
      }
      fit();
      revealFocusedControl(modal, undefined, panel);
    };
    panel.append(row);
    return {
      row, floor, building, seat, fit,
      dispose() {
        size?.disconnect();
        if (frame !== undefined) window.cancelAnimationFrame(frame);
        copy.clear();
        button.onclick = null;
      },
    };
  }

  function refresh() {
    const view = store.get();
    if (current && current.seat === wait && !suspended && current.floor === view.floor &&
        current.building === view.building && view.selfId === wait.selfId && panel.contains(current.row)) return;
    retire();
    const self = store.self();
    if (destroyed || current || suspended || !wait || view.selfId !== wait.selfId || !view.floor ||
        !self || view.floor.id !== self.floorId) return;
    current = createRow(wait, view);
    current.fit();
  }
  const unsubscribe = store.subscribe(refresh);
  function cancelRetry() {
    if (retry !== undefined) window.clearTimeout(retry);
    retry = undefined;
  }

  function resume() {
    if (!suspended || destroyed) return;
    suspended = false;
    refresh();
  }

  return {
    update(game: ActiveGame, leavePending = false) {
      const next = waitingSeat(game, store.get().selfId);
      if (!wait && !next) return;
      if (wait && next && sameWait(wait, next)) return;
      cancelRetry();
      wait = next;
      suspended = leavePending;
      refresh();
    },
    suspend(onRetry?: () => void) {
      if (!wait) return;
      suspended = true;
      cancelRetry();
      // Pool and Pong have no board leave timer. Restore only the still
      // confirmed wait after a lost reply, without resending the request.
      if (onRetry) retry = window.setTimeout(() => {
        retry = undefined;
        onRetry();
        resume();
      }, BOARD_RETRY_MS);
      retire();
    },
    resume,
    fit() { current?.fit(); },
    destroy() {
      destroyed = true;
      cancelRetry();
      unsubscribe();
      retire();
    },
  };
}
