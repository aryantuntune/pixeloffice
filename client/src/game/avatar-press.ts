// Native clicks run after the document's outside-dismiss capture. A press
// belongs to one rendered object, even if another later occupies its tile.
interface Press<T> {
  target: T;
  pointer: number;
  pointerType: string;
  x: number;
  y: number;
  bounds: DOMRect;
  activate: () => void;
  released: boolean;
}

export function bindAvatarPress<T>(
  canvas: HTMLCanvasElement,
  pick: (x: number, y: number) => T | undefined,
  prepare: (target: T) => (() => void) | undefined,
) {
  const lifetime = new AbortController();
  let press: Press<T> | undefined;
  let tracking: AbortController | undefined;

  function cancel(target?: T) {
    if (target && press?.target !== target) return;
    tracking?.abort();
    tracking = undefined;
    press = undefined;
  }

  function within(event: MouseEvent, start: Press<T>): boolean {
    return Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 6;
  }

  function hit(event: MouseEvent, bounds: DOMRect): T | undefined {
    if (!event.isTrusted || event.button !== 0 || event.target !== canvas ||
        event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
        !canvas.isConnected || canvas.closest("[hidden], [inert]")) return;
    if (document.elementFromPoint(event.clientX, event.clientY) !== canvas) return;
    return pick(event.clientX - bounds.left, event.clientY - bounds.top);
  }

  function matches(event: MouseEvent, start: Press<T>): boolean {
    const bounds = canvas.getBoundingClientRect();
    return within(event, start) && bounds.left === start.bounds.left && bounds.top === start.bounds.top &&
      bounds.width === start.bounds.width && bounds.height === start.bounds.height &&
      hit(event, bounds) === start.target;
  }

  function down(event: PointerEvent) {
    cancel();
    if (!event.isPrimary || event.buttons !== 1) return;
    const bounds = canvas.getBoundingClientRect();
    const target = hit(event, bounds);
    if (!target) return;
    const activate = prepare(target);
    if (!activate) return;
    press = {
      target, activate, pointer: event.pointerId, pointerType: event.pointerType,
      x: event.clientX, y: event.clientY, bounds, released: false,
    };

    // Only a live press observes movement and resize. A second pointer,
    // including one outside the canvas, invalidates the entire gesture.
    tracking = new AbortController();
    const options = { signal: tracking.signal, capture: true };
    const interrupted = () => cancel();
    window.addEventListener("pointerdown", interrupted, options);
    window.addEventListener("pointercancel", interrupted, options);
    window.addEventListener("blur", interrupted, options);
    window.addEventListener("resize", interrupted, options);
    window.addEventListener("contextmenu", interrupted, options);
    document.addEventListener("visibilitychange", interrupted, options);
    window.visualViewport?.addEventListener("resize", interrupted, options);
    window.visualViewport?.addEventListener("scroll", interrupted, options);
    window.addEventListener("pointermove", move, options);
    window.addEventListener("pointerup", up, options);
    canvas.addEventListener("click", click, { signal: tracking.signal, once: true });
  }

  function move(event: PointerEvent) {
    if (press && (!event.isPrimary || event.pointerId !== press.pointer || !within(event, press))) cancel();
  }

  function up(event: PointerEvent) {
    if (!press || press.released || !event.isPrimary || event.pointerId !== press.pointer ||
        !matches(event, press)) return cancel();
    press.released = true;
  }

  function click(event: MouseEvent) {
    const start = press;
    cancel();
    if (!start?.released || !event.detail || event.defaultPrevented || !matches(event, start)) return;
    // WebKit emits a compatibility mouse click after the exact touch up.
    // Any intervening pointerdown has already retired this press.
    if (event instanceof PointerEvent && event.pointerId !== start.pointer &&
        !(start.pointerType === "touch" && event.pointerType === "mouse")) return;
    start.activate();
  }

  canvas.addEventListener("pointerdown", down, { signal: lifetime.signal });
  return {
    cancel,
    destroy() {
      cancel();
      lifetime.abort();
    },
  };
}
