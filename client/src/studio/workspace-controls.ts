import { closePanel, ownPanel } from "./panel-lifetime";

/** File and View are native disclosures, so keyboard users keep the platform's
 * Tab order and summary semantics. Escape dismisses a disclosure first. */
export function workspaceMenus(shell: HTMLElement, files: HTMLDetailsElement, guides: HTMLDetailsElement) {
  const menus = [files, guides];
  function close(restore = false, except?: EventTarget | null) {
    let closed = false;
    for (const menu of menus) {
      if (!menu.open || (except instanceof Node && menu.contains(except))) continue;
      menu.open = false;
      if (restore) menu.querySelector("summary")?.focus();
      closed = true;
    }
    return closed;
  }
  shell.addEventListener("pointerdown", event => close(false, event.target));
  shell.addEventListener("focusin", event => {
    // WebKit briefly focuses the dialog when a checkbox or button is pressed.
    // Closing here would remove the click target before the press completes.
    if (event.target !== shell) close(false, event.target);
  });
  for (const menu of menus) {
    menu.addEventListener("toggle", () => { if (menu.open) close(false, menu); });
  }
  return close;
}

/** Keep this list alongside the existing canvas bindings. No implicit writes. */
export function showShortcuts(shell: HTMLDialogElement) {
  const dialog = document.createElement("dialog");
  dialog.className = "ms-floors ms-shortcuts";
  dialog.setAttribute("aria-labelledby", "ms-shortcut-title");
  dialog.innerHTML = `
    <div class="ms-floor-row"><h2 id="ms-shortcut-title">Keyboard shortcuts</h2><button type="button">Close</button></div>
    <h3>On the plan</h3>
    <dl>
      <dt>Move cursor or walk in preview</dt><dd><kbd>Arrows</kbd></dd>
      <dt>Select or place</dt><dd><kbd>Enter</kbd></dd>
      <dt>Move selected object</dt><dd><kbd>M</kbd></dd>
      <dt>Zoom in or out</dt><dd><kbd>+</kbd> <kbd>−</kbd></dd>
      <dt>Fit floor</dt><dd><kbd>0</kbd></dd>
    </dl>
    <h3>While editing</h3>
    <dl>
      <dt>Open drafts</dt><dd><kbd>Ctrl</kbd> <kbd>S</kbd></dd>
      <dt>Undo</dt><dd><kbd>Ctrl</kbd> <kbd>Z</kbd></dd>
      <dt>Redo</dt><dd><kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>Z</kbd></dd>
      <dt>Delete selection</dt><dd><kbd>Delete</kbd></dd>
      <dt>Cancel or close</dt><dd><kbd>Esc</kbd></dd>
    </dl>
    <p>On a Mac, use Command in place of Ctrl. Save a draft explicitly in the Drafts window.</p>`;
  dialog.querySelector("button")!.onclick = () => closePanel(dialog);
  dialog.onkeydown = event => {
    event.stopPropagation();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") event.preventDefault();
  };
  dialog.oncancel = event => event.stopPropagation();
  ownPanel(dialog);
  shell.append(dialog);
  dialog.showModal();
  return dialog;
}
