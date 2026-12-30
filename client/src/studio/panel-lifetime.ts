/** One registration per showing. Placement can reuse its element after aiming.
 * Keep the native close path and the owner's synchronous fallback identical. */
const retirements = new WeakMap<HTMLDialogElement, () => void>();

export function ownPanel(dialog: HTMLDialogElement, ...cleanup: Array<() => void>) {
  function retire() {
    // A queued close can arrive after the panel has been shown again.
    if (dialog.open || retirements.get(dialog) !== retire) return;
    retirements.delete(dialog);
    dialog.removeEventListener("close", retire);
    if (dialog.parentNode) dialog.remove();
    for (const release of cleanup) {
      try { release(); } catch { /* Still retire the other resources and owner. */ }
    }
  }
  retirements.set(dialog, retire);
  dialog.addEventListener("close", retire);
}

export function closePanel(dialog: HTMLDialogElement) {
  const retire = retirements.get(dialog);
  if (!retire) return;
  if (dialog.open) {
    try { dialog.close(); }
    catch {
      if (retirements.get(dialog) !== retire) return;
      // Removing the exact modal releases its top-layer ownership even when
      // the close algorithm never ran. Retire pending work before returning.
      dialog.remove();
      dialog.removeAttribute("open");
    }
  }
  retire();
}
