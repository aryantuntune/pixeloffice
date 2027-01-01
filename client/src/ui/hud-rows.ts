/** Stable home for controls that can share a scrollport. Each component
 * mounts its own controls here once and still owns its own teardown. The
 * host survives reconnects alongside Chat. Menus, dialogs and unrelated
 * overlays keep their own position and focus owners. */
export function hudRows(root: HTMLElement) {
  if (root.id !== "hud-root") return root;
  const mounted = root.querySelector<HTMLElement>(":scope > .hud-rows");
  if (mounted) return mounted;
  const rows = root.ownerDocument.createElement("div");
  rows.className = "hud-rows";
  root.append(rows);
  return rows;
}
