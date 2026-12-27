import type {
  Department, WhiteboardAckS2C, WhiteboardReadyS2C, WhiteboardClearS2C, WhiteboardRejectedS2C, WhiteboardStateChunkS2C, WhiteboardUpdateS2C,
} from "@pixeloffice/shared";
import { WhiteboardSession, type BoardProblem, type BoardTransport, type BoardView } from "../whiteboard-session";
import { revealFocusedControl } from "./control-visibility";

export interface WhiteboardDeps extends BoardTransport {
  onOpenChange(open: boolean): void;
}

export interface WhiteboardHandle {
  open(board: Department): void;
  handleReady(payload: WhiteboardReadyS2C): void;
  handleAck(payload: WhiteboardAckS2C): void;
  handleStateChunk(payload: WhiteboardStateChunkS2C): void;
  handleUpdate(payload: WhiteboardUpdateS2C): void;
  handleClear(payload: WhiteboardClearS2C): void;
  handleRejected(payload: WhiteboardRejectedS2C): void;
  destroy(): void;
}

const messages: Record<BoardProblem, string> = {
  busy: "The office layout is updating. Try again in a moment.",
  rate: "Too many requests. Wait a few seconds before retrying.",
  delivery: "The connection couldn’t keep up with the drawing. Check your connection and retry.",
  closed: "You’re no longer connected to this whiteboard.",
  invalid: "The drawing contains data that can’t be shared.",
  size: "This drawing is too large to share in one change. Try smaller strokes or selections.",
  capacity: "The whiteboard is full. Keep a copy before clearing it with your team.",
  load: "The drawing editor couldn’t load. Check your connection and retry.",
  timeout: "The whiteboard didn’t respond in time.",
  cleared: "Someone cleared this board while your changes were waiting for confirmation.",
  resync: "The shared drawing changed. Reload it to get the latest version.",
  upgrade: "This server can’t confirm drawing changes. Ask your administrator to update the office.",
};

function button(label: string, onClick: () => void) {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "wb-tool";
  el.textContent = label;
  // Retrying can transfer focus to Close while Enter is still held.
  el.addEventListener("keydown", event => {
    if (event.repeat && !event.isComposing && (event.key === "Enter" || event.key === " "))
      event.preventDefault();
  });
  el.addEventListener("click", onClick);
  return el;
}

/** The overlay owns only presentation, focus and the lazy React island. */
export function mountWhiteboard(parent: HTMLElement, deps: WhiteboardDeps): WhiteboardHandle {
  let active: WhiteboardSession | undefined;
  let saved = false;
  let attemptId = 0;
  let nextBoard: Department | undefined;
  const dialog = document.createElement("dialog");
  dialog.className = "wb-overlay";
  dialog.setAttribute("aria-labelledby", "wb-title");
  const header = document.createElement("header");
  header.className = "wb-header";
  const title = document.createElement("strong");
  title.id = "wb-title";
  const clear = button("Clear board", () => {
    if (confirm("Clear this whiteboard for everyone on the team?")) active?.requestClear();
  });
  clear.classList.add("wb-clear");
  const done = button("Close (done)", () => close());
  done.classList.add("wb-done");
  header.append(title, clear, done);
  const panel = document.createElement("section");
  panel.className = "wb-notice";
  const status = document.createElement("strong");
  status.setAttribute("role", "status");
  const explanation = document.createElement("p");
  const download = button("Download copy", save);
  const retry = button("Retry", () => {
    const board = active?.board;
    if (board && close()) open(board);
  });
  panel.append(status, explanation, download, retry);

  // Retry reopens the same dialog synchronously. Retire observation with
  // the view, never from a delayed close event for an earlier attempt.
  const revealRecovery = () => {
    if (dialog.open && active?.failed && !panel.hidden)
      revealFocusedControl(dialog, undefined, panel);
  };
  // The first delivery after observe() can follow a deliberate scroll.
  // Focus already revealed this button. Only react to a new panel size.
  let width = 0, height = 0;
  const resize = window.ResizeObserver ? new ResizeObserver(() => {
    if (panel.clientWidth === width && panel.clientHeight === height) return;
    width = panel.clientWidth;
    height = panel.clientHeight;
    revealRecovery();
  }) : undefined;
  panel.addEventListener("focusin", revealRecovery);
  const canvas = document.createElement("div");
  canvas.className = "wb-surface";
  dialog.append(header, panel, canvas);
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    close();
  });
  parent.append(dialog);

  function save() {
    if (!active) return;
    try {
      const file = new Blob([active.exportScene()], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = active.board + ".excalidraw";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
      saved = true;
    } catch {
      status.textContent = "Couldn’t create a copy. Keep this window open.";
    }
  }

  const view: BoardView = {
    async load() {
      const { createBoardIsland } = await import("./whiteboard-excalidraw");
      return (initialElements, onChange) => {
        const host = document.createElement("div");
        canvas.replaceChildren(host);
        return createBoardIsland(host, { initialElements, onChange });
      };
    },
    show(phase, problem) {
      resize?.disconnect();
      if (phase === "closed") {
        dialog.close();
        canvas.replaceChildren();
        deps.onOpenChange(false);
        active = undefined;
        const next = nextBoard;
        nextBoard = undefined;
        if (next) open(next);
        return;
      }
      const editing = phase === "editing";
      clear.disabled = !editing;
      canvas.inert = !editing;
      panel.hidden = editing;
      if (editing) return;
      if (problem) nextBoard = undefined;
      const copy = Boolean(problem && active?.hasLocalEdits);
      status.textContent = problem ? (copy ? "Your latest changes may be unsaved" : "Whiteboard unavailable")
        : phase === "closing" ? "Waiting for the team board to confirm your changes…"
        : phase === "clearing" ? "Waiting for the team board to clear…" : "Opening whiteboard…";
      explanation.textContent = problem ? messages[problem] : "";
      explanation.hidden = !problem;
      download.hidden = !copy;
      retry.hidden = !problem;
      retry.textContent = copy ? "Reload shared board" : "Retry";
      if (problem) {
        // The notice owns this initial reveal, including the focus ring.
        (copy ? download : retry).focus({ preventScroll: true });
        width = panel.clientWidth;
        height = panel.clientHeight;
        resize?.observe(panel);
      }
    },
  };

  function close(force = false) {
    if (!active) return true;
    if (active.hasLocalEdits && !saved) {
      if (force) {
        if (confirm("The office disconnected. Download a copy of your whiteboard before leaving?")) save();
      } else if (active.failed && !confirm("Discard this local copy and any unsaved changes?")) return false;
    }
    if (force) nextBoard = undefined;
    return active.close(force);
  }

  function open(board: Department) {
    if (active?.board === board) return;
    if (!close()) {
      if (!active?.failed) nextBoard = board;
      return;
    }
    saved = false;
    title.textContent = board + " Whiteboard";
    active = new WhiteboardSession(board, deps, view, ++attemptId);
    deps.onOpenChange(true);
    dialog.showModal();
    done.focus();
    active.start();
  }

  return {
    open,
    handleReady: p => active?.ready(p),
    handleAck: p => active?.acknowledged(p),
    handleStateChunk: p => active?.snapshot(p),
    handleUpdate: p => active?.update(p),
    handleClear: p => active?.cleared(p),
    handleRejected: p => active?.rejected(p),
    destroy: () => { close(true); dialog.remove(); },
  };
}
