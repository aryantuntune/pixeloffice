// Runs only in the inert fixture. A quiet frame before the first placement
// still has usable button rectangles, but they are not the click targets yet.
export function observeDock(panel) {
  const root = panel.closest(".call-root");
  const controls = {
    mic: panel.querySelector(".call-btn-mic"),
    camera: panel.querySelector(".call-btn-cam"),
    leave: panel.querySelector(".call-btn-hangup"),
    grip: panel.querySelector(".call-resize-handle"),
  };
  const target = el => Object.keys(controls).find(k => controls[k].contains(el)) ?? "other";
  const delivered = {};
  for (const type of ["pointerdown", "click"]) {
    panel.addEventListener(type, event => { delivered[type] = target(event.target); }, { capture: true, once: true });
  }
  let previous, measured;
  function sample() {
    // Only place() in the scheduled layout pass writes these two coordinates.
    const placed = ["--panel-x", "--panel-y"].every(k => root.style.getPropertyValue(k) !== "");
    const motion = panel.getAnimations({ subtree: true }).filter(a =>
      (a.pending || a.playState === "running") && a.effect?.getTiming().iterations !== Infinity).length;
    const boxes = {};
    for (const [id, el] of Object.entries(controls)) {
      const { x, y, width, height } = el.getBoundingClientRect();
      boxes[id] = [x, y, width, height];
    }
    const b = controls.leave.getBoundingClientRect();
    const hit = target(document.elementFromPoint(b.right - 5, b.bottom - 5));
    return { placed, motion, viewport: [innerWidth, innerHeight], boxes, hit };
  }
  return {
    ready() {
      measured = sample();
      const next = measured.placed && !measured.motion && document.fonts.status === "loaded"
        ? JSON.stringify(measured) : undefined;
      const stable = next !== undefined && previous === next;
      previous = next;
      return stable;
    },
    diagnostic: () => ({ measured, current: sample(), delivered }),
  };
}
