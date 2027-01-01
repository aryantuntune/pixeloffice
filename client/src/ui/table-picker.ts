import type { GameAction, TableChoices } from "../station-actions";
import { revealFocusedControl, watchControlVisibility } from "./control-visibility";
import "./table-picker.css";

/** One dialog belongs to one arrival. Closing it never chooses a seat. */
export function openTablePicker(parent: HTMLElement, offer: TableChoices, complete: (choice?: GameAction) => void) {
  const dialog = document.createElement("dialog");
  dialog.className = "table-picker";
  dialog.setAttribute("aria-labelledby", "table-picker-title");
  const header = document.createElement("header");
  const title = document.createElement("h2");
  title.id = "table-picker-title";
  title.textContent = offer.label;
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "Close";
  header.append(title, close);
  const list = document.createElement("div");
  list.className = "table-picker-list";
  dialog.append(header, list);

  let retired = false;
  const stopWatching = watchControlVisibility(dialog, undefined, list);
  function retire() {
    if (retired) return;
    retired = true;
    stopWatching();
    if (dialog.open) dialog.close();
    dialog.remove();
  }
  function finish(choice?: GameAction) {
    if (retired || !dialog.isConnected || !dialog.open) return;
    retire();
    complete(choice);
  }
  for (const choice of offer.choices) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = choice.label;
    button.onclick = () => {
      if (button.isConnected && !button.closest("[hidden], [inert]")) finish(choice);
    };
    list.append(button);
  }
  close.onclick = () => finish();
  dialog.oncancel = event => {
    event.preventDefault();
    finish();
  };
  dialog.onclose = () => {
    if (retired) return;
    retire();
    complete();
  };
  dialog.onkeydown = event => {
    if (event.repeat && (event.key === "Escape" || event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
    }
  };
  list.addEventListener("focusin", () => revealFocusedControl(dialog, undefined, list));
  parent.append(dialog);
  dialog.showModal();
  list.querySelector("button")?.focus({ preventScroll: true });
  return retire;
}
