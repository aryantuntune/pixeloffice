// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountCallLayout } from "./call-layout";
import { createStationHint } from "./station-hint";

function prepare() {
  const hud = document.body.appendChild(document.createElement("div"));
  const dock = document.createElement("div"), inbox = document.createElement("div");
  const control = dock.appendChild(document.createElement("button"));
  const observe = vi.fn(), disconnect = vi.fn();
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    observe = observe;
    unobserve = vi.fn();
    disconnect = disconnect;
    constructor(cb: () => void) { resize = cb; }
  });
  let frame!: FrameRequestCallback;
  const schedule = vi.fn((cb: FrameRequestCallback) => { frame = cb; return 42; });
  vi.stubGlobal("requestAnimationFrame", schedule);
  const cancel = vi.fn();
  vi.stubGlobal("cancelAnimationFrame", cancel);
  const visual = Object.assign(new EventTarget(), { offsetLeft: 29, offsetTop: 68, width: 394, height: 362 });
  vi.stubGlobal("visualViewport", visual);
  const layout = mountCallLayout(hud, dock, inbox);
  const profile = layout.surface.appendChild(document.createElement("div"));
  profile.className = "profile-card";
  layout.surface.classList.add("profile-open");
  const bounds = vi.spyOn(layout.surface, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(37, 76, visual.width - 16, Math.max(0, visual.height - 16)),
  );
  vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 250));
  vi.spyOn(profile, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 270, 240));
  return { layout, hud, dock, inbox, profile, control, visual, resize, schedule, cancel, observe, disconnect, bounds, tick: () => frame(0) };
}

function prepareMeetingInbox() {
  const { layout, hud, inbox, dock, visual, bounds, tick } = prepare();
  layout.surface.classList.remove("profile-open");
  hud.className = "compact-office";
  Object.assign(visual, { width: 740, height: 360, offsetLeft: 0, offsetTop: 0 });
  bounds.mockReturnValue(new DOMRect(8, 8, 724, 344));
  dock.replaceChildren();
  inbox.className = "call-invitations";
  const first = inbox.appendChild(document.createElement("div"));
  first.className = "call-ring";
  const height = vi.spyOn(first, "offsetHeight", "get").mockReturnValue(139);
  inbox.appendChild(document.createElement("div"));
  const chat = hud.appendChild(document.createElement("div"));
  chat.className = "hud-chat";
  vi.spyOn(chat, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 270, 340, 82));
  vi.spyOn(inbox, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, 390, parseFloat(inbox.style.getPropertyValue("--inbox-height"))),
  );
  const fit = () => {
    layout.schedule();
    tick();
    return parseFloat(inbox.style.getPropertyValue("--panel-y")) + 8;
  };
  return { layout, hud, inbox, first, height, fit };
}

afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

describe("call surface lifecycle", () => {
  it("places a ringing caller's profile beside the inbox in landscape without losing focus", () => {
    const { layout, dock, inbox, profile, tick, visual } = prepare();
    dock.replaceChildren();
    inbox.appendChild(document.createElement("button"));
    const hint = profile.appendChild(document.createElement("div"));
    hint.className = "profile-incoming";
    const separate = profile.appendChild(document.createElement("button"));
    vi.mocked(profile.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 276, 332));
    vi.spyOn(inbox, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 0, Math.min(390, visual.width - 16), 138),
    );
    const fit = () => { layout.schedule(); tick(); };
    Object.assign(visual, { width: 740, height: 360 });
    separate.focus();
    fit();
    expect(layout.surface.matches(".is-stacked.split-choices")).toBe(true);
    hint.hidden = true;
    fit();
    expect(layout.surface.classList.contains("split-choices")).toBe(false);
    hint.hidden = false;
    Object.assign(visual, { width: 390, height: 844 });
    fit();
    expect(layout.surface.classList.contains("split-choices")).toBe(false);
    expect(document.activeElement).toBe(separate);
    layout.destroy();
  });

  it("retires a covered action until the call leaves a safe space, without releasing a separate pause", () => {
    const { layout, hud, dock, inbox, tick, visual } = prepare();
    layout.surface.classList.remove("profile-open");
    hud.className = "compact-office";
    Object.assign(visual, { offsetLeft: 0, offsetTop: 0, width: 740, height: 360 });
    dock.replaceChildren();
    inbox.appendChild(document.createElement("button"));
    const prompt = hud.appendChild(document.createElement("div"));
    prompt.className = "hud-interact-prompt";
    const activate = vi.fn();
    const hint = createStationHint("Press [E] to play Pool", { label: "Play Pool", activate, retire: vi.fn() });
    prompt.appendChild(hint.label);
    vi.spyOn(hud, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 740, 360));
    vi.spyOn(prompt, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 60, 724, 46));
    const pane = vi.spyOn(inbox, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 740, 360));
    const old = prompt.querySelector("button")!;
    layout.schedule();
    tick();
    expect(prompt.querySelector("button")).toBeNull();
    expect(prompt.querySelector(".station-paused")?.textContent).toContain("More space needed");
    expect(hint.available).toBe(false);
    expect(prompt.dataset.stationReserve).toBeUndefined();
    const label = hint.label;
    vi.spyOn(label, "getBoundingClientRect").mockImplementation(() =>
      new DOMRect(8 + parseFloat(label.style.left), 60 + parseFloat(label.style.top),
        parseFloat(label.style.width), label.classList.contains("station-space-note") ? 26 : 46));
    const range = vi.spyOn(document, "createRange").mockReturnValue({
      selectNodeContents: vi.fn(), getClientRects: () => [label.getBoundingClientRect()],
    } as unknown as Range);
    pane.mockReturnValue(new DOMRect(0, 0, 740, 318));
    layout.schedule();
    tick();
    expect(label.classList.contains("station-space-note")).toBe(true);
    expect(label.getBoundingClientRect().top).toBeGreaterThanOrEqual(322);
    expect(label.getBoundingClientRect().bottom).toBeLessThanOrEqual(356);
    expect(prompt.dataset.stationReserve).toBe("Play PoolE");
    expect(hint.available).toBe(false);
    hint.setOfficeShortcuts(false);
    expect(prompt.dataset.stationReserve).toBe("Play Pool");
    expect(label.querySelector("kbd")).toBeNull();
    expect(hint.available).toBe(false);
    range.mockRestore();
    hint.setPaused(true);
    pane.mockReturnValue(new DOMRect(0, 130, 740, 180));
    layout.schedule();
    tick();
    expect(label.classList.contains("station-space-note")).toBe(false);
    expect(prompt.dataset.stationReserve).toBeUndefined();
    expect(prompt.querySelector("button")).toBeNull();
    expect(prompt.querySelector(".station-paused")?.textContent).toBe("Interaction paused");
    hint.setPaused(false);
    expect(hint.available).toBe(true);
    expect(prompt.querySelector("button")!.hasAttribute("aria-keyshortcuts")).toBe(false);
    old.click();
    expect(activate).not.toHaveBeenCalled();
    prompt.querySelector("button")!.click();
    expect(activate).toHaveBeenCalledOnce();
    layout.destroy();
  });

  it.each([
    [740, 300, 116, 56, 390, 139],
    [568, 320, 30, 75, 390, 139],
  ])("fits only passive text against the final pane at %d×%d", (w, h, x, y, width, height) => {
    const { layout, hud, dock, inbox, tick, visual } = prepare();
    layout.surface.classList.remove("profile-open");
    hud.className = "compact-office";
    Object.assign(visual, { offsetLeft: 0, offsetTop: 0, width: w, height: h });
    dock.replaceChildren();
    const reject = inbox.appendChild(document.createElement("button"));
    const prompt = hud.appendChild(document.createElement("div"));
    prompt.className = "hud-interact-prompt";
    const original = "Press [E] to open the Engineering Whiteboard";
    const hint = createStationHint(original);
    const label = prompt.appendChild(hint.label);
    vi.spyOn(hud, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, w, h));
    vi.spyOn(prompt, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 60, w - 16, 36));
    const pane = vi.spyOn(inbox, "getBoundingClientRect").mockReturnValue(new DOMRect(x, y, width, height));
    const box = vi.spyOn(label, "getBoundingClientRect").mockImplementation(() =>
      new DOMRect(8 + parseFloat(label.style.left), 60 + parseFloat(label.style.top), parseFloat(label.style.width), 90));
    let overflows = false;
    const glyphs = () => {
      const b = label.getBoundingClientRect();
      return [new DOMRect(b.x, b.y, b.width + (overflows ? 1 : 0), b.height)];
    };
    const range = vi.spyOn(document, "createRange").mockReturnValue({
      selectNodeContents: vi.fn(), getClientRects: glyphs,
    } as unknown as Range);
    const refresh = () => { layout.schedule(); tick(); };
    try {
      reject.focus();
      refresh();
      expect(prompt.dataset.stationReserve).toBe(original);
      hint.setPaused(true);
      const placed = label.getBoundingClientRect();
      expect(placed.left >= x + width + 4 || placed.right <= x - 4 || placed.top >= y + height + 4).toBe(true);
      expect(placed.bottom).toBeLessThanOrEqual(h);
      box.mockClear();
      refresh();
      expect(box).not.toHaveBeenCalled();
      // Position alone changes, with the same prompt, owner and card dimensions.
      pane.mockReturnValue(new DOMRect(x, y + 70, width, height));
      refresh();
      expect(prompt.dataset.stationReserve).toBeUndefined();
      pane.mockReturnValue(new DOMRect(x, y, width, height));
      refresh();
      expect(prompt.dataset.stationReserve).toBe(original);
      expect(label.getBoundingClientRect()).toEqual(placed);
      expect(label.querySelector(".station-paused")?.textContent).toBe("Interaction paused");
      pane.mockReturnValue(new DOMRect(0, 0, w, h));
      refresh();
      expect(prompt.dataset.stationReserve).toBeUndefined();
      expect(label.style.width).toBe("");
      pane.mockReturnValue(new DOMRect(x, y, width, height));
      refresh();
      expect(prompt.dataset.stationReserve).toBe(original);
      hud.classList.add("hud-hidden");
      refresh();
      expect(prompt.dataset.stationReserve).toBeUndefined();
      hud.classList.remove("hud-hidden");
      // The outer box would fit, but one painted glyph would not.
      overflows = true;
      refresh();
      expect(prompt.dataset.stationReserve).toBeUndefined();
      expect(label.style.width).toBe("");
      box.mockClear();
      refresh();
      expect(box).not.toHaveBeenCalled();
      inbox.replaceChildren();
      refresh();
      overflows = false;
      inbox.append(reject);
      refresh();
      expect(prompt.dataset.stationReserve).toBe(original);
      reject.focus();
      refresh();
      expect(document.activeElement).toBe(reject);
      layout.destroy();
      expect(prompt.dataset.stationReserve).toBeUndefined();
    } finally {
      range.mockRestore();
      layout.destroy();
    }
  });

  it("fits the same recovery control above the safety buttons or next to them under pressure", () => {
    const { layout, hud, dock, inbox, visual, tick } = prepare();
    hud.className = "compact-office";
    const surface = layout.surface;
    surface.classList.remove("profile-open");
    const list = dock.appendChild(document.createElement("div"));
    list.className = "call-playbacks";
    vi.spyOn(list, "offsetHeight", "get").mockReturnValue(54);
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 320,
      surface.classList.contains("playback-strip") ? 48 : surface.classList.contains("controls-only") ? 110 : 150));
    const fit = (height: number) => {
      visual.height = height;
      layout.schedule();
      tick();
    };
    fit(166);
    expect(surface.classList.contains("controls-only")).toBe(false);
    const retry = list.appendChild(document.createElement("button"));
    retry.focus();
    fit(166);
    expect(surface.classList.contains("controls-only")).toBe(true);
    expect(surface.classList.contains("playback-strip")).toBe(false);
    const second = list.appendChild(document.createElement("button"));
    // The second player is blocked before the first row has been remeasured.
    fit(166);
    expect(surface.classList.contains("playback-strip")).toBe(true);
    expect(document.activeElement).toBe(retry);
    second.remove();
    inbox.appendChild(document.createElement("button"));
    vi.spyOn(inbox, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 310, 85));
    fit(166);
    expect(surface.classList.contains("playback-strip")).toBe(true);
    expect(parseFloat(inbox.style.getPropertyValue("--inbox-height"))).toBeGreaterThanOrEqual(85);
    expect(document.activeElement).toBe(retry);
    inbox.replaceChildren();
    fit(80);
    expect(surface.classList.contains("playback-strip")).toBe(true);
    fit(540);
    expect(surface.classList.contains("playback-strip")).toBe(false);
    expect(surface.classList.contains("controls-only")).toBe(false);
    expect(document.activeElement).toBe(retry);
    retry.remove();
    fit(166);
    expect(surface.classList.contains("controls-only")).toBe(false);
    layout.destroy();
  });

  it.each([2, 3, 4])("preserves a manually scrolled %i-row retry strip and reveals newer focus last", rows => {
    const { layout, hud, dock, visual, bounds, tick } = prepare();
    hud.className = "compact-office";
    const surface = layout.surface;
    surface.classList.remove("profile-open");
    visual.height = 140;
    const list = dock.appendChild(document.createElement("div"));
    list.className = "call-playbacks";
    const buttons = Array.from({ length: rows }, () => list.appendChild(document.createElement("button")));
    const fit = () => { layout.schedule(); tick(); };
    let top = 0;
    Object.defineProperty(list, "scrollTop", {
      get: () => top,
      set: (n: number) => { top = Math.max(0, Math.min(n, (list.childElementCount - 1) * 46)); },
    });
    bounds.mockImplementation(() => {
      // Natural sizing can show another row. The browser clamps the old
      // offset before the final one-row strip has been restored.
      if (!surface.classList.contains("playback-strip")) {
        list.scrollTop = Math.min(top, (list.childElementCount - 2) * 46);
      }
      return new DOMRect(37, 76, 304, 124);
    });
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 50));
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(37, 76, 146, 46));
    const first = buttons[0];
    vi.spyOn(first, "getBoundingClientRect").mockImplementation(() => new DOMRect(37, 78 - top, 146, 42));

    fit();
    expect(surface.classList.contains("playback-strip")).toBe(true);
    list.scrollTop = (rows - 1) * 46;
    fit();
    fit();
    expect(top).toBe((rows - 1) * 46);
    expect(document.activeElement).toBe(document.body);
    first.focus({ preventScroll: true });
    fit();
    expect(top).toBe(0);
    expect(document.activeElement).toBe(first);
    first.blur();
    list.scrollTop = (rows - 1) * 46;
    buttons[rows - 1].remove();
    fit();
    expect(top).toBe((rows - 2) * 46);
    const fresh = list.cloneNode(true) as HTMLElement;
    list.replaceWith(fresh);
    fit();
    expect(fresh.scrollTop).toBe(0);
    layout.destroy();
  });

  it("coalesces geometry, follows a reduced visual viewport and retires all its observers", () => {
    const { layout, visual, resize, schedule, cancel, observe, disconnect, bounds, tick } = prepare();
    const invalidate = () => {
      layout.schedule();
      resize();
      window.dispatchEvent(new Event("resize"));
      visual.dispatchEvent(new Event("resize"));
      visual.dispatchEvent(new Event("scroll"));
    };
    invalidate();
    expect(schedule).toHaveBeenCalledOnce();
    tick();
    expect(bounds).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledTimes(5);
    expect(observe).toHaveBeenCalledWith(layout.surface.querySelector(".call-inbox-scroll"));
    expect(layout.surface.classList.contains("is-stacked")).toBe(true);
    expect(layout.surface.style.getPropertyValue("--call-x")).toBe("29px");
    visual.height = 0;
    invalidate();
    tick();
    expect(layout.surface.classList.contains("is-obscured")).toBe(true);
    Object.assign(visual, { height: 780, offsetTop: 0 });
    invalidate();
    tick();
    expect(layout.surface.classList.contains("is-obscured")).toBe(false);
    expect(layout.surface.classList.contains("is-stacked")).toBe(false);
    expect(layout.surface.style.getPropertyValue("--call-y")).toBe("0px");
    expect(schedule).toHaveBeenCalledTimes(3);
    invalidate();
    layout.destroy();
    invalidate();
    expect(schedule).toHaveBeenCalledTimes(4);
    expect(cancel).toHaveBeenCalledWith(42);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(layout.surface.isConnected).toBe(false);
  });

  it("uses the coordinated fallback if the measured dock is temporarily too large", () => {
    const { layout, dock, tick } = prepare();
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 381, 325));
    layout.schedule();
    tick();
    expect(layout.surface.classList.contains("is-stacked")).toBe(true);
    layout.destroy();
  });

  it("keeps Team reachable and uses the live chat height when restoring the dock", () => {
    const { layout, hud, dock, tick } = prepare();
    layout.surface.classList.remove("profile-open");
    hud.className = "compact-office";
    const drawer = hud.appendChild(document.createElement("section"));
    drawer.className = "hud-sidebar";
    const toggle = hud.appendChild(document.createElement("button"));
    toggle.className = "hud-sidebar-toggle";
    vi.spyOn(drawer, "getBoundingClientRect").mockReturnValue(new DOMRect(140, 162, 275, 260));
    vi.spyOn(toggle, "getBoundingClientRect").mockReturnValue(new DOMRect(96, 162, 40, 40));
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 318, 62));
    const dockTop = () => parseFloat(dock.style.getPropertyValue("--panel-y")) + 76;
    layout.schedule();
    tick();
    const teamHeight = parseFloat(hud.style.getPropertyValue("--call-team-height"));
    expect(dockTop()).toBeGreaterThan(162 + teamHeight);
    expect(dockTop() + 62).toBeLessThanOrEqual(422);
    drawer.classList.add("collapsed");
    layout.schedule();
    tick();
    expect(dockTop()).toBe(284);
    layout.surface.style.setProperty("--office-chat-height", "148px");
    layout.schedule();
    tick();
    expect(dockTop()).toBe(206);
    layout.destroy();
  });

  it("keeps a focused profile action visible when a ring shrinks the stack and preserves both scroll offsets", () => {
    const { layout, profile, inbox, tick } = prepare();
    inbox.className = "call-invitations";
    inbox.appendChild(document.createElement("div"));
    const invite = profile.appendChild(document.createElement("button"));
    const stacked = () => layout.surface.classList.contains("is-stacked");
    vi.spyOn(inbox, "getBoundingClientRect").mockReturnValue(new DOMRect(37, 215, 378, 112));
    vi.spyOn(profile, "getBoundingClientRect").mockImplementation(() => {
      if (!stacked()) {
        // The natural-size measurement briefly opens both scrollports.
        profile.scrollTop = inbox.scrollTop = 0;
      }
      return new DOMRect(37, 76, 270, stacked() ? 130 : 240);
    });
    vi.spyOn(invite, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(50, 205 - profile.scrollTop, 240, 42),
    );
    invite.focus();
    inbox.scrollTop = 52;
    layout.schedule();
    tick();
    expect(stacked()).toBe(true);
    expect(invite.getBoundingClientRect().bottom).toBeLessThanOrEqual(206);
    expect(document.activeElement).toBe(invite);
    expect(inbox.scrollTop).toBe(52);
    const top = profile.scrollTop;
    layout.schedule();
    tick();
    expect(profile.scrollTop).toBe(top);
    expect(inbox.scrollTop).toBe(52);
    layout.destroy();
  });

  it("releases the room-link clearance when the prompt is hidden or replaced by a station", () => {
    const { layout, hud, height, fit } = prepareMeetingInbox();
    const prompt = hud.appendChild(document.createElement("div"));
    prompt.className = "hud-interact-prompt";
    const link = prompt.appendChild(document.createElement("a"));
    link.className = "hud-room-meet-link";
    link.href = "https://example.invalid/meeting";
    const rect = vi.spyOn(prompt, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 60, 724, 36));
    link.focus();
    expect(fit()).toBe(100);
    expect(fit()).toBe(100);
    expect(document.activeElement).toBe(link);
    height.mockReturnValue(167);
    expect(fit()).toBe(8);
    height.mockReturnValue(139);
    rect.mockReturnValue(new DOMRect(0, 0, 0, 0));
    expect(fit()).toBe(8);
    rect.mockReturnValue(new DOMRect(8, 60, 724, 36));
    expect(fit()).toBe(100);
    link.remove();
    expect(fit()).toBe(8);
    layout.destroy();
  });

  it("keeps the visible room link below the eye when the rest of the HUD is hidden", () => {
    const { layout, hud, inbox, fit } = prepareMeetingInbox();
    hud.classList.add("hud-hidden");
    hud.querySelector<HTMLElement>(".hud-chat")!.style.visibility = "hidden";
    const eye = hud.appendChild(document.createElement("button"));
    eye.className = "hud-toggle-btn";
    vi.spyOn(eye, "getBoundingClientRect").mockReturnValue(new DOMRect(680, 8, 44, 44));
    const prompt = hud.appendChild(document.createElement("div"));
    prompt.className = "hud-interact-prompt";
    prompt.innerHTML = '<a class="hud-room-meet-link" href="https://example.invalid/meeting">Open Meet</a>';
    vi.spyOn(prompt, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 60, 724, 36));
    const link = prompt.querySelector("a")!;
    link.focus();
    expect(fit()).toBe(100);
    expect(inbox.classList.contains("meeting-inbox")).toBe(true);
    expect(document.activeElement).toBe(link);
    prompt.style.visibility = "hidden";
    expect(fit()).toBe(8);
    expect(inbox.classList.contains("meeting-inbox")).toBe(false);
    prompt.style.visibility = "";
    expect(fit()).toBe(100);
    layout.destroy();
  });

  it("uses the visible meeting row only while it has a complete first offer below it", () => {
    const { layout, hud, fit } = prepareMeetingInbox();
    const banner = hud.appendChild(document.createElement("div"));
    banner.className = "hud-invitation";
    const dismiss = banner.appendChild(document.createElement("button"));
    const rect = vi.spyOn(banner, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 58, 365, 46));
    dismiss.focus();
    expect(fit()).toBe(108);
    expect(document.activeElement).toBe(dismiss);
    rect.mockReturnValue(new DOMRect(8, 58, 365, 60));
    expect(fit()).toBe(122);
    rect.mockReturnValue(new DOMRect(8, 58, 365, 70));
    expect(fit()).toBe(8);
    rect.mockReturnValue(new DOMRect(8, 58, 365, 46));
    banner.style.visibility = "hidden";
    expect(fit()).toBe(8);
    banner.style.visibility = "";
    dismiss.hidden = true;
    expect(fit()).toBe(8);
    dismiss.hidden = false;
    expect(fit()).toBe(108);
    layout.destroy();
  });

  it("reserves a full decision row for a tall offer and indicates both scroll directions", () => {
    const { layout, hud, inbox, first, height, fit } = prepareMeetingInbox();
    const prompt = hud.appendChild(document.createElement("div"));
    prompt.className = "hud-interact-prompt";
    const link = prompt.appendChild(document.createElement("a"));
    link.className = "hud-room-meet-link";
    link.href = "https://example.invalid/meeting";
    vi.spyOn(prompt, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 60, 724, 36));
    const buttons = first.appendChild(document.createElement("div"));
    buttons.className = "call-ring-btns";
    const button = buttons.appendChild(document.createElement("button"));
    vi.spyOn(button, "offsetHeight", "get").mockReturnValue(42);
    vi.spyOn(buttons, "offsetHeight", "get").mockReturnValue(42);
    const cue = layout.surface.querySelector<HTMLElement>(".call-inbox-scroll")!;
    const cueBounds = vi.spyOn(cue, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 18, 80));
    const bottom = vi.spyOn(inbox.lastElementChild as HTMLElement, "offsetTop", "get").mockReturnValue(199);
    const content = vi.spyOn(inbox, "scrollHeight", "get").mockReturnValue(199);
    vi.spyOn(inbox, "clientHeight", "get").mockReturnValue(166);
    height.mockReturnValue(199);
    link.focus();
    expect(fit()).toBe(100);
    expect(cue.dataset.scroll).toBe("down");
    expect(inbox.getAttribute("aria-description")).toContain("Scroll");
    inbox.scrollTop = 17;
    inbox.dispatchEvent(new Event("scroll"));
    expect(cue.dataset.scroll).toBe("both");
    inbox.scrollTop = 33;
    inbox.dispatchEvent(new Event("scroll"));
    expect(cue.dataset.scroll).toBe("up");
    expect(document.activeElement).toBe(link);
    buttons.textContent = "Waiting for the call…";
    expect(fit()).toBe(100);
    expect(cue.dataset.scroll).toBe("up");
    // An oversized label should leave the full width to the choices, with
    // the scroll instruction and description still available.
    cueBounds.mockReturnValue(new DOMRect(0, 0, 26, 167));
    expect(fit()).toBe(100);
    expect(cue.dataset.scroll).toBeUndefined();
    expect(inbox.hasAttribute("data-inline-scroll")).toBe(true);
    expect(inbox.getAttribute("aria-description")).toContain("Scroll");
    cueBounds.mockReturnValue(new DOMRect(0, 0, 18, 80));
    expect(fit()).toBe(100);
    expect(inbox.hasAttribute("data-inline-scroll")).toBe(false);
    expect(cue.dataset.scroll).toBe("up");
    // A card entering from below can temporarily add visual overflow while
    // its final layout fits. The cue should disappear without another resize.
    bottom.mockReturnValue(166);
    content.mockReturnValue(174);
    expect(fit()).toBe(100);
    expect(cue.dataset.scroll).toBeUndefined();
    expect(inbox.hasAttribute("aria-description")).toBe(false);
    content.mockReturnValue(199);
    bottom.mockReturnValue(199);
    link.remove();
    expect(fit()).toBe(8);
    expect(cue.dataset.scroll).toBeUndefined();
    layout.destroy();
  });

  it("keeps the restored Team trigger above incoming choices and avoids an expanded Map", () => {
    const { layout, hud, inbox, dock, visual, tick } = prepare();
    layout.surface.classList.remove("profile-open");
    hud.className = "compact-office";
    Object.assign(visual, { width: 320, height: 568 });
    inbox.className = "call-invitations";
    inbox.appendChild(document.createElement("div"));
    const toggle = hud.appendChild(document.createElement("button"));
    toggle.className = "hud-sidebar-toggle";
    const map = hud.appendChild(document.createElement("div"));
    map.className = "minimap";
    vi.spyOn(toggle, "getBoundingClientRect").mockReturnValue(new DOMRect(196, 76, 45, 44));
    vi.spyOn(map, "getBoundingClientRect").mockReturnValue(new DOMRect(164, 379, 176, 160));
    vi.spyOn(inbox, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 304, 185));
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() =>
      new DOMRect(0, 0, 304, layout.surface.classList.contains("controls-only") ? 48 : 242));
    toggle.focus();
    layout.schedule();
    tick();
    const y = (el: HTMLElement) => 76 + parseFloat(el.style.getPropertyValue("--panel-y"));
    expect(y(inbox)).toBeGreaterThan(120);
    expect(y(inbox) + 185).toBeLessThan(y(dock));
    expect(y(dock) + dock.getBoundingClientRect().height).toBeLessThan(379);
    expect(document.activeElement).toBe(toggle);
    layout.destroy();
  });

  it("keeps one whole Team action on a very short viewport and releases the drawer on every exit", () => {
    const { layout, hud, dock, inbox, visual, tick } = prepare();
    layout.surface.classList.remove("profile-open");
    hud.className = "compact-office";
    Object.assign(visual, { width: 320, height: 240 });
    const drawer = hud.appendChild(document.createElement("section"));
    drawer.className = "hud-sidebar";
    const action = drawer.appendChild(document.createElement("button"));
    vi.spyOn(action, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(275, 245 - drawer.scrollTop, 44, 44),
    );
    const toggle = hud.appendChild(document.createElement("button"));
    toggle.className = "hud-sidebar-toggle";
    inbox.appendChild(document.createElement("div"));
    vi.spyOn(toggle, "getBoundingClientRect").mockReturnValue(new DOMRect(196, 76, 45, 44));
    const cap = () => hud.style.getPropertyValue("--call-team-height");
    vi.spyOn(drawer, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(37, 128, 304, parseFloat(cap()) || 172));
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 304, 48));
    vi.spyOn(inbox, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 304, 48));
    const fit = () => { layout.schedule(); tick(); };
    action.focus();
    fit();
    const height = parseFloat(cap());
    expect(height).toBeGreaterThanOrEqual(64);
    expect(height + 2 * 48 + 8).toBeLessThanOrEqual(172);
    expect(document.activeElement).toBe(action);
    expect(action.getBoundingClientRect().bottom + 4).toBeLessThanOrEqual(drawer.getBoundingClientRect().bottom);
    const scroll = drawer.scrollTop;
    for (let i = 0; i < 4; i++) { fit(); expect(parseFloat(cap())).toBe(height); }
    expect(drawer.scrollTop).toBe(scroll);
    drawer.classList.add("collapsed");
    fit();
    expect(cap()).toBe("");
    drawer.classList.remove("collapsed");
    fit();
    expect(cap()).toBeTruthy();
    hud.classList.remove("compact-office");
    fit();
    expect(cap()).toBe("");
    hud.classList.add("compact-office");
    fit();
    expect(cap()).toBeTruthy();
    dock.replaceChildren();
    inbox.replaceChildren();
    fit();
    expect(cap()).toBe("");
    dock.appendChild(document.createElement("div"));
    fit();
    expect(cap()).toBeTruthy();
    layout.destroy();
    expect(cap()).toBe("");
  });

  it("reveals an incoming action even if the browser only scrolled a sliver into view", () => {
    const { layout, inbox } = prepare();
    inbox.className = "call-invitations";
    const answer = inbox.appendChild(document.createElement("button"));
    vi.spyOn(inbox, "getBoundingClientRect").mockReturnValue(new DOMRect(37, 210, 300, 96));
    vi.spyOn(answer, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(40, 302 - inbox.scrollTop, 130, 42),
    );
    answer.focus();
    expect(answer.getBoundingClientRect().bottom).toBeLessThanOrEqual(306);
    expect(document.activeElement).toBe(answer);
    layout.destroy();
  });

  it("suppresses only held Enter and Space repeats, preserving native button activation", () => {
    const { control, layout } = prepare();
    for (const key of [" ", "Enter", "Tab"]) {
      for (const repeat of [true, false]) {
        const event = new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true });
        control.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(key !== "Tab" && repeat);
      }
    }
    layout.destroy();
    const stale = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    control.dispatchEvent(stale);
    expect(stale.defaultPrevented).toBe(false);
  });

  it("returns focus from a hidden dock header to the neutral group without stealing other focus", () => {
    const { layout, hud, dock, control, tick, visual } = prepare();
    const header = dock.appendChild(document.createElement("div"));
    header.className = "call-panel-header";
    const theater = header.appendChild(document.createElement("button"));
    const outside = hud.appendChild(document.createElement("button"));
    layout.surface.classList.remove("profile-open");
    hud.className = "compact-office";
    visual.height = 140;
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 48));
    theater.focus();
    layout.schedule();
    tick();
    expect(document.activeElement).toBe(dock);
    expect(dock.getAttribute("role")).toBe("group");
    expect(dock.tabIndex).toBe(-1);
    for (const element of [control, outside]) {
      element.focus();
      layout.schedule();
      tick();
      expect(document.activeElement).toBe(element);
    }
    layout.destroy();
  });
});
