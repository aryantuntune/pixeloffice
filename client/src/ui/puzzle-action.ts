import type { Area } from "@pixeloffice/shared";
import type { PuzzleBook } from "./puzzle-book";

/** One invitation and book per uninterrupted Lounge visit. Loading the
 * optional chunk cannot open a retired action or steal focus back. */
export function puzzleAction(layer: HTMLElement, lounge: Area, onOpenChange: (open: boolean) => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "puzzle-trigger";
  button.setAttribute("aria-haspopup", "dialog");
  const divider = document.createElement("span");
  divider.className = "puzzle-divider";
  divider.textContent = " · ";
  const kind = document.createElement("span");
  kind.className = "puzzle-kind";
  kind.textContent = "Solo, local";
  const showLabel = () => button.replaceChildren("Puzzle book", divider, kind);
  showLabel();
  let book: PuzzleBook | undefined;
  let retired = false;

  button.onclick = async () => {
    if (retired || !button.isConnected || button.hasAttribute("aria-disabled")) return;
    button.focus({ preventScroll: true });
    if (!book) {
      let cancelled = false;
      const cancel = () => { cancelled = true; };
      button.addEventListener("blur", cancel);
      button.setAttribute("aria-disabled", "true");
      button.textContent = "Opening…";
      try {
        const { createPuzzleBook } = await import("./puzzle-book");
        showLabel();
        if (cancelled || retired || !button.isConnected || document.activeElement !== button) return;
        book = createPuzzleBook(layer, button, onOpenChange);
      } catch {
        button.textContent = "Puzzle unavailable · Retry";
        return;
      } finally {
        button.removeEventListener("blur", cancel);
        button.removeAttribute("aria-disabled");
      }
    }
    book.open();
  };

  return {
    lounge, button,
    destroy() {
      retired = true;
      button.onclick = null;
      // The HUD restores focus before replacing the prompt's children.
      book?.destroy();
    },
  };
}
