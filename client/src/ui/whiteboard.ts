import type {
  Department, WhiteboardAckS2C, WhiteboardReadyS2C, WhiteboardClearS2C, WhiteboardRejectedS2C, WhiteboardStateChunkS2C, WhiteboardUpdateS2C,
} from "@pixeloffice/shared";
import { WhiteboardSession, type BoardNotice, type BoardProblem, type BoardTransport, type BoardView } from "../whiteboard-session";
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

const notices: Record<BoardNotice, string> = {
  image: "Change skipped. Images can’t be shared.",
  import: "Use an Excalidraw drawing or library, or paste shapes and text.",
  size: "This file is too large. Open a smaller drawing or library.",
  changed: "The drawing changed while opening the file. Try again.",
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

type CopyResult = "requested" | "preparation-failed" | "activation-uncertain";

function requestCopy(session: WhiteboardSession): CopyResult {
  let url: string | undefined;
  let activating = false;
  try {
    const link = document.createElement("a");
    url = URL.createObjectURL(new Blob([session.exportScene()], { type: "application/json" }));
    link.href = url;
    link.download = session.board + (session.hasImages ? "-shapes-and-text" : "") + ".excalidraw";
    activating = true;
    link.click();
    return "requested";
  } catch {
    return activating ? "activation-uncertain" : "preparation-failed";
  } finally {
    // Activation can throw after the browser has accepted the request.
    const allocated = url;
    if (allocated !== undefined) setTimeout(() => URL.revokeObjectURL(allocated), 1_000);
  }
}

function offerClosingCopy(session: WhiteboardSession) {
  try {
    const offer = session.hasImages ? "Image data is unavailable. Download shapes and text only?" :
      "Download a copy of your whiteboard before leaving?";
    if (!confirm("The office disconnected. " + offer)) return;
    const result = requestCopy(session);
    if (result === "preparation-failed") {
      alert("Couldn’t prepare a whiteboard copy. The board will close and unsaved changes may be lost.");
    } else if (result === "activation-uncertain") {
      alert("Couldn’t confirm the download. Check your downloads. The whiteboard will close.");
    }
  } catch {
    // An unavailable browser prompt must not prevent teardown.
  }
}

/** The overlay owns only presentation, focus and the lazy React island. */
export function mountWhiteboard(parent: HTMLElement, deps: WhiteboardDeps): WhiteboardHandle {
  let active: WhiteboardSession | undefined;
  let recovered: WhiteboardSession | undefined;
  let editableCopy: HTMLButtonElement | undefined;
  let attemptId = 0;
  let nextBoard: Department | undefined;
  const dialog = document.createElement("dialog");
  dialog.className = "wb-overlay";
  dialog.setAttribute("aria-labelledby", "wb-title");
  dialog.setAttribute("aria-describedby", "wb-scope");
  const header = document.createElement("header");
  header.className = "wb-header";
  const title = document.createElement("strong");
  title.id = "wb-title";
  const heading = document.createElement("div");
  heading.className = "wb-heading";
  const layerNote = document.createElement("span");
  layerNote.className = "wb-layer-note";
  layerNote.setAttribute("role", "status");
  layerNote.setAttribute("aria-atomic", "true");
  const receipt = document.createElement("div");
  receipt.id = "wb-export-status";
  receipt.setAttribute("aria-live", "polite");
  receipt.setAttribute("aria-atomic", "true");
  const scope = document.createElement("div");
  scope.id = "wb-scope";
  scope.setAttribute("aria-live", "polite");
  scope.setAttribute("aria-atomic", "true");
  heading.append(title, scope, layerNote, receipt);
  function sharing(notice?: BoardNotice) {
    const missing = active?.hasImages;
    const message = notice ? notices[notice] : "";
    const hint = missing ? "Image data unavailable. Copies include shapes and text only." : "Shapes and text only.";
    const paste = dialog.open && !canvas.inert ? " Paste with Ctrl+V or ⌘V." : "";
    const next = (message && missing ? message + " " + hint : message || hint) + paste;
    if (scope.textContent === next) return;
    scope.classList.toggle("wb-warning", Boolean(notice || missing));
    scope.textContent = next;
  }
  const clear = button("Clear board", () => {
    if (confirm("Clear this whiteboard for everyone on the team?")) active?.requestClear();
  });
  clear.classList.add("wb-clear");
  const done = button("Close (done)", () => close());
  done.classList.add("wb-done");
  header.append(heading, clear, done);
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
  // Restoring the scene can generate more editor callbacks. Retire the
  // feedback on the next editor gesture, never on a passive repaint.
  function clearLayerNote() {
    if (layerNote.textContent) layerNote.textContent = "";
  }
  canvas.addEventListener("click", clearLayerNote, true);
  canvas.addEventListener("keydown", event => {
    if (!event.repeat && !event.isComposing &&
        !["Tab", "Control", "Alt", "Meta", "Shift"].includes(event.key)) clearLayerNote();
  }, true);
  // SDK 0.18 still opens a hidden image dialog with this shortcut when
  // saveAsImage is off. Leave text, file saving and other controls alone.
  const command = /Mac|iPod|iPhone|iPad/.test(navigator.platform) ? "metaKey" : "ctrlKey";
  canvas.addEventListener("keydown", event => {
    if (!editableCopy || !dialog.open || canvas.inert || event.defaultPrevented || event.isComposing ||
        event.altKey || !event.shiftKey || !event[command] || event.key.toLowerCase() !== "e" ||
        !(event.target instanceof HTMLElement) || event.target.isContentEditable ||
        event.target.closest("input, textarea, select, [role=textbox]") ||
        event.target.closest("dialog, [role=dialog]") !== dialog) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) receipt.textContent = "Image export unavailable. Use Download editable copy.";
  }, true);
  dialog.append(header, panel, canvas);
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    close();
  });
  parent.append(dialog);

  // Each editing view gets its own action, even when Clear replaces the
  // drawing inside one session. A normal copy never settles later recovery.
  function showExport(session?: WhiteboardSession) {
    editableCopy?.remove();
    editableCopy = undefined;
    receipt.hidden = !session;
    receipt.textContent = session ? "Local .excalidraw file. May include unconfirmed edits." : "";
    if (!session) return;
    const control = button("Download editable copy", () => {
      if (editableCopy !== control || !control.isConnected || !dialog.open || canvas.inert) return;
      control.focus({ preventScroll: true });
      if (editableCopy !== control) return;
      const pending = session.hasLocalEdits;
      const result = requestCopy(session);
      if (editableCopy !== control) return;
      receipt.textContent = result === "preparation-failed" ? "Couldn’t prepare a copy. Try again."
        : result === "activation-uncertain" ? "Download uncertain. Check your downloads."
        : pending ? "Download requested with unconfirmed edits."
        : "Download requested. Check your downloads.";
    });
    control.classList.add("wb-export");
    control.setAttribute("aria-describedby", receipt.id);
    clear.before(control);
    editableCopy = control;
  }

  function save() {
    const session = active;
    if (!session?.failed || !session.hasLocalEdits || !dialog.open || panel.hidden || download.hidden) return;
    const result = requestCopy(session);
    if (active !== session) return;
    // Keep the live result next to its button on short screens. Move the
    // explanation, leaving the focused button and live region in place.
    if (status.nextElementSibling === explanation) status.before(explanation);
    if (result === "requested") {
      recovered = session;
      status.textContent = "Download requested. Check your downloads.";
    } else if (result === "activation-uncertain") {
      status.textContent = "Download uncertain. Check your downloads.";
    } else {
      status.textContent = "Couldn’t prepare a copy. Keep this open.";
    }
    // Scroll only this notice and only on the explicit copy action. Leave
    // room for the button's focus outline when both fit.
    const bounds = panel.getBoundingClientRect();
    const top = status.getBoundingClientRect().top;
    const bottom = download.getBoundingClientRect().bottom + 4;
    if (bottom - top <= panel.clientHeight) {
      if (top < bounds.top) panel.scrollTop += Math.floor(top - bounds.top);
      else if (bottom > bounds.bottom) panel.scrollTop += Math.ceil(bottom - bounds.bottom);
    }
  }

  const view: BoardView = {
    sharing,
    async load() {
      const { createBoardIsland } = await import("./whiteboard-excalidraw");
      return (initialElements, onChange, refuse) => {
        const host = document.createElement("div");
        canvas.replaceChildren(host);
        return createBoardIsland(host, { initialElements, onChange, refuse });
      };
    },
    layerBlocked(multiple) {
      if (!dialog.open || canvas.inert) return;
      const text = multiple ? "Layer order unchanged. Try fewer shapes." : "Layer order unchanged.";
      if (layerNote.textContent !== text) layerNote.textContent = text;
    },
    show(phase, problem) {
      clearLayerNote();
      resize?.disconnect();
      showExport(phase === "editing" ? active : undefined);
      if (phase === "closed") {
        recovered = undefined;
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
      sharing();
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
      download.textContent = active?.hasImages ? "Download shapes and text" : "Download copy";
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
    if (active.hasLocalEdits && recovered !== active) {
      if (force) {
        offerClosingCopy(active);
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
    if (status.previousElementSibling === explanation) status.after(explanation);
    title.textContent = board + " Whiteboard";
    active = new WhiteboardSession(board, deps, view, ++attemptId);
    sharing();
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
