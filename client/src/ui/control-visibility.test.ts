// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { measureControlReveal, watchControlVisibility } from "./control-visibility";

let stop: (() => void) | undefined;

function panel(useObserver = true) {
  const host = document.createElement("dialog");
  host.open = true;
  host.innerHTML = '<h2 tabindex="-1">Drafts</h2><div><button>Open draft</button><input></div>';
  document.body.append(host);
  const button = host.querySelector("button")!;
  const field = host.querySelector("input")!;
  const click = vi.fn();
  button.onclick = click;
  button.style.outlineStyle = "solid";
  button.style.outlineWidth = "2px";
  button.style.outlineOffset = "2px";
  const box = { width: 380, height: 200, top: 15 };
  const view = Object.assign(new EventTarget(), { offsetTop: 0, width: 640, height: 400 });
  const bounds = (top: number, height: number) => new DOMRect(10, top, 120, height);
  host.getBoundingClientRect = () => new DOMRect(0, box.top, box.width, box.height + 4);
  Object.defineProperties(host, {
    clientTop: { value: 2 },
    clientHeight: { get: () => box.height },
    clientWidth: { get: () => box.width },
  });
  const rect = vi.fn(() => bounds(170.5 - host.scrollTop, 40));
  button.getBoundingClientRect = rect;
  field.getBoundingClientRect = () => bounds(40 - host.scrollTop, 28);
  button.focus();
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("visualViewport", view);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++next, cb);
    return next;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const flush = () => {
    const ready = Array.from(frames.values());
    frames.clear();
    ready.forEach(cb => cb(0));
  };
  const disconnect = vi.fn();
  let notify = () => {};
  vi.stubGlobal("ResizeObserver", useObserver ? class {
    constructor(callback: () => void) { notify = callback; }
    observe = vi.fn();
    disconnect = disconnect;
  } : undefined);
  stop = watchControlVisibility(host);
  const resize = () => window.dispatchEvent(new Event("resize"));
  return { host, view, box, field, button, rect, bounds, frames, click, flush, resize, notify, disconnect };
}

afterEach(() => {
  stop?.();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("allows a wider focus backing without shrinking the normal outline", () => {
  const { box, host, button } = panel();
  box.height = 195; // The last 1.5px of the viewport is outside the button.
  expect(measureControlReveal(host, button, 2)?.offset).toBe(3);
  button.style.outlineOffset = "-1px";
  expect(measureControlReveal(host, button)?.offset).toBe(0);
  expect(measureControlReveal(host, button, 2)?.offset).toBe(1);
});

it("counts only the backing when an unpainted outline still reports a width", () => {
  const { box, host, button } = panel();
  box.height = 195;
  button.style.outlineStyle = "none";
  button.style.outlineWidth = "3px";
  expect(measureControlReveal(host, button)?.offset).toBe(0);
  expect(measureControlReveal(host, button, 2)?.offset).toBe(1);
});

it("keeps initial delivery, repeated notifications and manual scrolling independent of focus", () => {
  const { host, view, notify, resize, flush, frames, rect } = panel();
  host.scrollTop = 200;
  notify();
  resize();
  view.dispatchEvent(new Event("resize"));
  flush();
  host.dispatchEvent(new Event("scroll"));
  view.dispatchEvent(new Event("scroll"));
  expect(frames.size).toBe(0);
  expect(rect).not.toHaveBeenCalled();
  expect(host.scrollTop).toBe(200);
});

it("coalesces a late fit and moves only this panel the minimum distance including the ring and border", () => {
  const { box, notify, resize, host, button, click, frames, flush, rect } = panel();
  resize();
  notify();
  box.height = 150;
  notify();
  expect(frames.size).toBe(1);
  flush();
  expect(host.scrollTop).toBe(48);
  expect(rect).toHaveBeenCalledTimes(1);
  expect(button).toBe(document.activeElement);
  expect(click).not.toHaveBeenCalled();
  box.height = 170;
  notify();
  flush();
  expect(host.scrollTop).toBe(48);
});

it("reveals a focused account disclosure on rotation without toggling it", () => {
  const { host, box, resize, flush, bounds } = panel();
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "Account ID";
  details.append(summary);
  host.append(details);
  summary.getBoundingClientRect = () => bounds(170 - host.scrollTop, 25);
  summary.focus();
  box.height = 150;
  resize();
  flush();
  expect(host.scrollTop).toBe(28);
  expect(document.activeElement).toBe(summary);
  expect(details.open).toBe(false);
});

it("keeps only the chosen busy button visible on resize and still respects disabled ancestors", () => {
  const { host, button, field, box, resize, flush, click } = panel();
  stop!();
  stop = watchControlVisibility(host, button);
  button.setAttribute("aria-disabled", "true");
  box.height = 150;
  resize();
  flush();
  expect(host.scrollTop).toBe(48);
  expect(document.activeElement).toBe(button);
  expect(click).not.toHaveBeenCalled();

  host.scrollTop = 0;
  button.parentElement!.setAttribute("aria-disabled", "true");
  box.height = 130;
  resize();
  flush();
  expect(host.scrollTop).toBe(0);
  button.parentElement!.removeAttribute("aria-disabled");
  field.focus();
  field.setAttribute("aria-disabled", "true");
  box.height = 40;
  resize();
  flush();
  expect(host.scrollTop).toBe(0);
});

it("handles breakpoint reflow even if the capped dialog size stays unchanged and there is no observer", () => {
  const { host, resize, flush, rect, bounds } = panel(false);
  rect.mockReturnValue(bounds(200, 40));
  vi.stubGlobal("innerWidth", 552);
  resize();
  flush();
  expect(host.scrollTop).toBe(27);
});

it("uses the visible viewport intersection and the current field, even if focus changed before paint", () => {
  const { host, view, field, rect, flush } = panel();
  view.height = 170;
  view.dispatchEvent(new Event("resize"));
  flush();
  expect(host.scrollTop).toBe(45);
  view.offsetTop = 25;
  view.height = 145;
  view.dispatchEvent(new Event("resize"));
  field.focus();
  flush();
  expect(rect).toHaveBeenCalledTimes(1);
  expect(host.scrollTop).toBe(15);
  expect(document.activeElement).toBe(field);
});

it("does not alternate ends when even the control is taller than the available space", () => {
  const { host, box, notify, flush } = panel();
  box.height = 28;
  notify();
  flush();
  const position = host.scrollTop;
  expect(position).toBeGreaterThan(0);
  for (const h of [29, 25, 24]) {
    box.height = h;
    notify();
    flush();
    expect(host.scrollTop).toBe(position);
  }
});

it.each(["closed", "detached", "retired", "disabled", "inert", "hidden", "transparent", "neutral", "outside", "another dialog", "zero"])(
  "leaves %s focus alone when the frame runs",
  mode => {
    const { host, button, box, notify, flush, rect, bounds } = panel();
    box.height = 90;
    notify();
    switch (mode) {
      case "closed": host.open = false; break;
      case "detached": host.remove(); break;
      case "retired": button.remove(); break;
      case "disabled": button.disabled = true; break;
      case "inert": button.parentElement!.setAttribute("inert", ""); break;
      case "hidden": host.hidden = true; break;
      case "transparent": button.style.opacity = "0"; break;
      case "neutral": {
        const title = host.querySelector("h2")!;
        title.getBoundingClientRect = rect;
        title.focus();
        break;
      }
      case "outside": document.body.append(button); button.focus(); break;
      case "another dialog": {
        const nested = document.createElement("dialog");
        host.append(nested);
        nested.open = true;
        nested.append(button);
        button.focus();
        break;
      }
      case "zero": rect.mockReturnValue(bounds(180, 0)); break;
    }
    flush();
    expect(host.scrollTop).toBe(0);
  },
);

it("only scrolls for an action still in the delegated body and owned by this dialog at paint", () => {
  const { host, view, button, field, resize, bounds, flush, click } = panel();
  stop!();
  const body = button.parentElement!;
  Object.defineProperties(body, {
    clientWidth: { value: 300 },
    clientHeight: { value: 130 },
    clientTop: { value: 1 },
  });
  body.getBoundingClientRect = () => bounds(59, 132);
  button.getBoundingClientRect = () => bounds(179 - body.scrollTop, 30);
  stop = watchControlVisibility(host, undefined, body);
  const fit = (height: number) => {
    view.height = height;
    resize();
    flush();
  };
  fit(60); // The visible viewport ends where the body starts.
  expect(body.scrollTop).toBe(0);
  fit(180);
  expect(body.scrollTop).toBe(33);
  expect(host.scrollTop).toBe(0);

  // The same dialog's fixed header and a nested dialog own their focus.
  host.prepend(field);
  field.focus();
  fit(150);
  const inner = document.createElement("dialog");
  body.append(inner);
  inner.open = true;
  inner.append(button);
  button.focus();
  fit(110);
  expect(body.scrollTop).toBe(33);
  expect(host.scrollTop).toBe(0);
  expect(document.activeElement).toBe(button);
  expect(click).not.toHaveBeenCalled();
});

it("retires the exact observer and pending frame even if the browser delivers a late callback", () => {
  const { host, box, frames, resize, view, notify, disconnect } = panel();
  box.height = 100;
  notify();
  const delayed = Array.from(frames.values())[0];
  host.dispatchEvent(new Event("close"));
  stop!();
  expect(frames.size).toBe(0);
  expect(disconnect).toHaveBeenCalledTimes(1);
  delayed(0);
  notify();
  resize();
  view.dispatchEvent(new Event("resize"));
  expect(host.scrollTop).toBe(0);
  expect(frames.size).toBe(0);
});
