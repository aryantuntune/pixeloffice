// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { stubDialogs } from "./dialog-fixture";
import { fitsOfficeUpdate, mountOfficeTools } from "./compact-tools";

function mount() {
  const root = document.createElement("div");
  document.body.append(root);
  root.innerHTML = `
    <button class="hud-toggle-btn">Show controls</button>
    <div class="emote-bar"></div>
    <div id="hud-bl-stack">
      <section hidden class="calendar-connect"><button>Connect</button></section>
      <section hidden class="attendance-widget"><button class="attendance-check-out">Check out</button></section>
    </div>
    <div class="toast-stack"></div>
    <div hidden class="follow-chip"></div>`;
  const changed = vi.fn();
  const owner = mountOfficeTools(root, changed)!;
  const dialog = root.querySelector("dialog")!;
  stubDialogs(root);
  const get = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  return {
    root, owner, dialog, changed, open: get(".office-tools-trigger"), close: get(".office-tools-close"),
    cards: get("#hud-bl-stack"), calendar: get(".calendar-connect"), attendance: get(".attendance-widget"),
    checkout: get(".attendance-widget button"),
    notices: get(".toast-stack"), follow: get(".follow-chip"), eye: get(".hud-toggle-btn"),
  };
}

afterEach(() => document.body.replaceChildren());

describe("Office tools on constrained screens", () => {
  it("keeps the focused card in the resized body and cancels pending work before returning the cards", () => {
    const { root, owner, open, close, dialog, calendar } = mount();
    const body = dialog.querySelector<HTMLElement>(".office-tools-body")!;
    const button = calendar.querySelector("button")!;
    let height = 250;
    Object.defineProperties(body, {
      clientWidth: { value: 288 },
      clientHeight: { get: () => height },
      scrollHeight: { value: 286 },
    });
    body.getBoundingClientRect = () => new DOMRect(16, 60, 288, height);
    button.getBoundingClientRect = () => new DOMRect(32, 286 - body.scrollTop, 114, 27);
    button.style.outline = "none";
    const action = vi.fn();
    button.onclick = action;
    const frames = new Set<FrameRequestCallback>();
    const flush = () => {
      const pending = [...frames];
      frames.clear();
      pending.forEach(cb => cb(0));
    };
    const observe = vi.fn(), disconnect = vi.fn();
    let resize = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: () => void) { resize = cb; }
      observe = observe;
      disconnect = disconnect;
    });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.add(cb); return 1; });
    vi.stubGlobal("cancelAnimationFrame", () => frames.clear());
    try {
      calendar.hidden = false;
      owner.fitCards(true);
      open.click();
      expect(observe).toHaveBeenCalledWith(body);
      button.focus();
      const focus = vi.spyOn(button, "focus");
      height = 172;
      resize();
      window.dispatchEvent(new Event("resize"));
      expect(frames.size).toBe(1);
      flush();
      expect(body.scrollTop).toBe(81);
      expect(dialog.scrollTop).toBe(0);
      expect(root.scrollTop).toBe(0);
      expect(document.activeElement).toBe(button);
      expect(focus).not.toHaveBeenCalled();
      expect(action).not.toHaveBeenCalled();

      body.scrollTop = 9;
      resize();
      flush();
      expect(body.scrollTop).toBe(9);
      height = 160;
      resize();
      close.click();
      expect(frames.size).toBe(0);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(dialog.contains(button)).toBe(false);
      open.click();
      button.focus();
      height = 120;
      resize();
      owner.destroy();
      flush();
      expect(disconnect).toHaveBeenCalledTimes(2);
      expect(body.scrollTop).toBe(0);
      expect(action).not.toHaveBeenCalled();
    } finally {
      if (dialog.isConnected) owner.destroy();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("folds a clipped broadcast and leaves room for the follow label", () => {
    expect(fitsOfficeUpdate(192, 86, false)).toBe(false);
    expect(fitsOfficeUpdate(179, 300, false)).toBe(false);
    expect(fitsOfficeUpdate(180, 128, false)).toBe(true);
    expect(fitsOfficeUpdate(308, 160, true)).toBe(false);
    expect(fitsOfficeUpdate(308, 180, true)).toBe(true);
  });

  it("does not invent a control when integrations and notifications are absent", async () => {
    const { owner, open, calendar, attendance } = mount();
    owner.fitCards(true);
    owner.fitNotices(true);
    expect(open.hidden).toBe(true);
    calendar.hidden = false;
    await vi.waitFor(() => expect(open.hidden).toBe(false));
    attendance.hidden = false;
    calendar.hidden = true;
    await Promise.resolve();
    expect(open.hidden).toBe(false);
    attendance.hidden = true;
    await vi.waitFor(() => expect(open.hidden).toBe(true));
    owner.destroy();
  });

  it.each(["Enter", " "])("keeps a held %j from following focus between Tools and Close", key => {
    const { owner, open, close, attendance, checkout } = mount();
    attendance.hidden = false;
    owner.fitCards(true);
    const keydown = (target: HTMLElement, repeat: boolean) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true }));

    open.focus();
    expect(keydown(open, false)).toBe(true);
    open.click();
    expect(document.activeElement).toBe(close);
    expect(keydown(close, true)).toBe(false);
    expect(keydown(checkout, true)).toBe(true); // borrowed controls retain their own input policy
    expect(owner.open).toBe(true);
    expect(keydown(close, false)).toBe(true);
    close.click();
    expect(document.activeElement).toBe(open);
    expect(keydown(open, true)).toBe(false);
    expect(owner.open).toBe(false);
    owner.destroy();
  });

  it("returns focus and restores the same session, order and listeners after a manual close", () => {
    const { owner, root, cards, open, close, checkout, attendance, changed, dialog } = mount();
    attendance.hidden = false;
    const action = vi.fn();
    checkout.onclick = action;
    checkout.focus();
    const children = Array.from(root.children);
    owner.fitCards(true);
    expect(document.activeElement).toBe(open);
    open.click();
    expect(dialog.contains(cards)).toBe(true);
    expect(document.activeElement).toBe(close);
    expect(owner.open).toBe(true);
    expect(action).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledOnce();
    close.click();
    expect(document.activeElement).toBe(open);
    expect(owner.open).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(Array.from(root.children)).toEqual(children);
    expect(checkout.onclick).toBe(action);
    expect(action).not.toHaveBeenCalled();
    owner.destroy();
  });

  it("handles a notice independently of integrations without copying or keeping it after expiry", async () => {
    const { owner, root, notices, follow, eye, open, close, dialog } = mount();
    owner.fitNotices(true);
    const message = document.createElement("div");
    message.textContent = "An update";
    notices.append(message);
    await vi.waitFor(() => expect(open.hidden).toBe(false));
    expect(open.classList.contains("has-updates")).toBe(true);
    open.click();
    expect(dialog.contains(message)).toBe(true);
    expect(root.textContent?.match(/An update/g)).toHaveLength(1);
    message.remove();
    await vi.waitFor(() => expect(open.hidden).toBe(true));
    expect(dialog.querySelector("p")!.hidden).toBe(false);
    close.click();
    expect(document.activeElement).toBe(eye);
    expect(root.textContent).not.toContain("An update");
    follow.hidden = false;
    await vi.waitFor(() => expect(open.hidden).toBe(false));
    open.focus();
    owner.fitNotices(false);
    expect(document.activeElement).toBe(eye);
    owner.destroy();
  });

  it("reveals the newest update on open, without moving a focused card for subsequent arrivals", async () => {
    const { owner, notices, open, dialog, close, checkout, attendance } = mount();
    owner.fitNotices(true);
    attendance.hidden = false;
    const add = () => {
      const el = document.createElement("div");
      el.className = "toast";
      el.scrollIntoView = vi.fn();
      notices.append(el);
      return el;
    };
    const first = add();
    const second = add();
    await Promise.resolve();
    open.click();
    expect(first.scrollIntoView).not.toHaveBeenCalled();
    expect(second.scrollIntoView).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(close);
    const body = dialog.querySelector<HTMLElement>(".office-tools-body")!;
    expect(body.tabIndex).toBe(0);
    checkout.focus();
    const third = add();
    await Promise.resolve();
    expect(document.activeElement).toBe(checkout);
    expect(third.scrollIntoView).not.toHaveBeenCalled();
    const jump = dialog.querySelector<HTMLButtonElement>(".office-tools-latest")!;
    expect(jump.hidden).toBe(false);
    jump.focus();
    jump.click();
    expect(third.scrollIntoView).toHaveBeenCalledOnce();
    notices.replaceChildren();
    await Promise.resolve();
    expect(jump.hidden).toBe(true);
    expect(body.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(close);
    owner.destroy();
  });

  it("leaves Escape to a nested choice, and disconnect restores the original owners", () => {
    const { owner, root, dialog, cards, open, checkout, attendance, changed } = mount();
    attendance.hidden = false;
    owner.fitCards(true);
    open.click();
    const escape = () => checkout.dispatchEvent(new KeyboardEvent("keydown",
      { bubbles: true, cancelable: true, key: "Escape" }));
    checkout.classList.add("is-armed");
    expect(escape()).toBe(false);
    checkout.classList.remove("is-armed");
    expect(escape()).toBe(true);
    owner.destroy();
    expect(changed).toHaveBeenCalledOnce();
    expect(cards.parentElement).toBe(root);
    expect(root.classList.contains("fold-office-cards")).toBe(false);
    expect(dialog.isConnected).toBe(false);
    expect(open.isConnected).toBe(false);
    open.click();
    expect(cards.parentElement).toBe(root);
  });
});
