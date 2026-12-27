/** Model open / close on just the test's dialogs. jsdom has no modal top
 * layer. Verify inertness, pointer targets and real focus in the browser. */
export function stubDialogs(root: ParentNode): void {
  for (const dialog of Array.from(root.querySelectorAll("dialog"))) {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => {
      if (!dialog.open) return;
      dialog.open = false;
      dialog.dispatchEvent(new Event("close"));
    };
  }
}
