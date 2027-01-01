// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountOnboarding, type OnboardingHandle } from "./onboarding";

describe("office tour", () => {
  const hud = document.createElement("div");
  const seen = "pixeloffice.onboarding.seen";
  let guide: OnboardingHandle;
  const find = (selector: string) => hud.querySelector<HTMLElement>(selector)!;
  function box(el: HTMLElement, x: number, y: number, w: number, h: number) {
    el.getBoundingClientRect = () => new DOMRect(x,y,w,h);
  }
  beforeEach(() => {
    localStorage.removeItem(seen);
    vi.useFakeTimers();
    hud.innerHTML = '<div class="hud-topbar"><button class="hud-sidebar-toggle">Team</button></div>' +
      '<div class="hud-events" hidden>Events</div><div class="toast-stack"></div>';
    document.body.append(hud);
    box(hud, 30, 10, 390, 844);
    box(find(".hud-topbar"), 38, 18, 280, 44);
    box(find(".hud-sidebar-toggle"), 241, 18, 53, 44);
    guide = mountOnboarding(hud);
  });
  afterEach(() => {
    guide.destroy();
    hud.remove();
    localStorage.removeItem(seen);
    vi.useRealTimers();
  });

  it("keeps the walk step aligned with the shortcut choice and the walking pad", () => {
    guide.destroy();
    let shortcuts = false;
    guide = mountOnboarding(hud, () => true, () => shortcuts);
    guide.start();
    const step = find(".onboard-body");
    expect(step.textContent).toContain("Use the arrow keys");
    expect(step.textContent).not.toContain("WASD");
    shortcuts = true;
    guide.fit();
    expect(step.textContent).toContain("WASD");
    const pad = document.createElement("div");
    pad.className = "walk-pad";
    hud.append(pad);
    shortcuts = false;
    guide.fit();
    expect(step.textContent).toContain("Tap an arrow");
    expect(find(".onboard-overlay").dataset.step).toBe("walk");
  });

  it("keeps one tour when manually started before the first-join delay", () => {
    guide.start();
    guide.notifyMoved();
    guide.notifyMoved();
    vi.advanceTimersByTime(720);
    expect(find(".onboard-title").textContent).toMatch(/status/i);
    find(".onboard-next").click();
    expect(find(".onboard-body").textContent).toContain("Team");
    expect(find(".onboard-next").textContent).toBe("Done");
    find(".onboard-next").click();
    expect(find(".onboard-overlay").hidden).toBe(true);
    expect(localStorage.getItem(seen)).toBe("1");
  });

  it("pauses the tour through map loading and recovery without taking the retry's focus", () => {
    guide.destroy();
    let ready = false;
    guide = mountOnboarding(hud, () => ready);
    const team = find(".hud-sidebar-toggle");
    team.focus();
    vi.advanceTimersByTime(900);
    const overlay = find(".onboard-overlay");
    expect(overlay.hidden).toBe(true);
    expect(document.activeElement).toBe(team);
    expect(localStorage.getItem(seen)).toBeNull();
    ready = true;
    guide.fit();
    expect(overlay.hidden).toBe(false);
    expect(overlay.dataset.step).toBe("walk");
    guide.notifyMoved();
    expect(overlay.dataset.step).toBe("status");
    ready = false;
    guide.fit();
    expect(overlay.hidden).toBe(true);
    const retry = document.createElement("button");
    document.body.append(retry);
    retry.focus();
    ready = true;
    guide.fit();
    expect(overlay.hidden).toBe(false);
    expect(overlay.dataset.step).toBe("status");
    expect(document.activeElement).toBe(retry);
    expect(localStorage.getItem(seen)).toBeNull();
    retry.remove();
  });

  function closedSettings() {
    const popup = hud.appendChild(document.createElement("div"));
    const launch = popup.appendChild(document.createElement("button"));
    launch.focus();
    popup.hidden = true;
    return launch;
  }

  it.each(["launcher", "body"])("moves only displaced %s focus to the neutral reading position", from => {
    const launcher = closedSettings();
    if (from === "body") launcher.blur();
    guide.start(launcher);
    const card = find(".onboard-callout");
    expect(document.activeElement).toBe(card);
    expect(card.getAttribute("aria-label")).toBe("Office tour");
    expect(card.tabIndex).toBe(-1);
    expect(card.scrollTop).toBe(0);
    const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    expect(card.dispatchEvent(held)).toBe(false);
    vi.advanceTimersByTime(650);
    expect(find(".onboard-overlay").dataset.step).toBe("walk");
    expect(localStorage.getItem(seen)).toBeNull();
  });

  it("starts a replay at the top once the card is visible and preserves scrolling within that step", () => {
    const overlay = find(".onboard-overlay");
    const card = find(".onboard-callout");
    // Browsers ignore a scroll write while the element has no layout box.
    let position = 0;
    Object.defineProperty(card, "scrollTop", {
      get: () => position,
      set: value => { if (!overlay.hidden) position = value; },
    });
    guide.start();
    card.scrollTop = 54;
    find(".onboard-skip").click();
    guide.start(closedSettings());
    expect(card.scrollTop).toBe(0);
    expect(document.activeElement).toBe(card);
    card.scrollTop = 40;
    guide.fit();
    expect(card.scrollTop).toBe(40);
    find(".onboard-skip").click();
    box(find(".toast-stack"), 30, 10, 390, 844);
    guide.start(closedSettings());
    expect(overlay.hidden).toBe(true);
    box(find(".toast-stack"), 0, 0, 0, 0);
    guide.fit();
    expect(card.scrollTop).toBe(0);
  });

  it("leaves ordinary focus alone on first join and a replay superseded by another control", () => {
    const team = find(".hud-sidebar-toggle");
    team.focus();
    vi.advanceTimersByTime(600);
    expect(document.activeElement).toBe(team);
    const launcher = closedSettings();
    team.focus();
    guide.start(launcher);
    expect(document.activeElement).toBe(team);
    guide.fit();
    expect(document.activeElement).toBe(team);
  });

  it.each(["Settings", "Show HUD"])("uses %s when a replay cannot fit and respects later focus", fallback => {
    const gear = hud.appendChild(document.createElement("button"));
    const eye = hud.appendChild(document.createElement("button"));
    gear.className = "settings-trigger";
    eye.className = "settings-trigger hud-toggle-btn";
    box(gear, 100, 18, 44, 44);
    box(eye, 50, 18, 44, 44);
    gear.hidden = fallback === "Show HUD";
    box(find(".toast-stack"), 30, 10, 390, 844);
    guide.start(closedSettings());
    expect(find(".onboard-overlay").hidden).toBe(true);
    expect(document.activeElement).toBe(gear.hidden ? eye : gear);
    const team = find(".hud-sidebar-toggle");
    team.focus();
    box(find(".toast-stack"), 0, 0, 0, 0);
    guide.fit();
    expect(find(".onboard-overlay").hidden).toBe(false);
    expect(document.activeElement).toBe(team);
    expect(localStorage.getItem(seen)).toBeNull();
  });

  it("does not transfer ownership from an old or detached launcher", () => {
    const launcher = closedSettings();
    launcher.remove();
    guide.start(launcher);
    expect(document.activeElement).toBe(document.body);
    expect(find(".onboard-overlay").hidden).toBe(false);
  });

  it("uses the available rectangle below changing notices, without clicks or opening Team", () => {
    const team = find(".hud-sidebar-toggle");
    const change = vi.fn();
    team.onclick = change;
    guide.start();
    guide.notifyMoved();
    find(".onboard-next").click();
    box(find(".toast-stack"), 38, 74, 374, 146);
    guide.fit();
    expect(parseFloat(find(".onboard-callout").style.top)).toBeGreaterThanOrEqual(210);
    expect(change).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(team);
    box(find(".toast-stack"), 30, 10, 390, 844);
    guide.fit();
    expect(find(".onboard-overlay").hidden).toBe(true);
    expect(localStorage.getItem(seen)).toBeNull();
    box(find(".toast-stack"), 0, 0, 0, 0);
    guide.fit();
    expect(find(".onboard-overlay").hidden).toBe(false);
    expect(find(".onboard-next").textContent).toBe("Done");
  });

  function showTeam() {
    const panel = document.createElement("div");
    panel.className = "hud-sidebar";
    const events = find(".hud-events");
    events.hidden = false;
    events.innerHTML = '<h2 class="hud-panel-title">Happening now</h2><div class="hud-empty">No events</div>';
    hud.append(panel);
    panel.append(events);
    find(".hud-sidebar-toggle").setAttribute("aria-expanded", "true");
    box(hud, 30, 10, 900, 690);
    box(panel, 700, 72, 220, 322);
    box(find(".hud-panel-title"), 714, 324, 120, 18);
    guide.start();
    find(".onboard-next").click();
    find(".onboard-next").click();
    return panel;
  }

  it.each([".onboard-next", ".onboard-skip"])("moves owned %s focus to Team while paused", selector => {
    const panel = showTeam();
    const team = find(".hud-sidebar-toggle");
    const click = vi.fn();
    team.onclick = click;
    const button = find(selector);
    button.focus();
    box(find(".toast-stack"), 30, 10, 900, 690);
    guide.fit();
    expect(find(".onboard-overlay").hidden).toBe(true);
    expect(document.activeElement).toBe(team);
    button.click();
    expect(localStorage.getItem(seen)).toBeNull();
    box(find(".toast-stack"), 0, 0, 0, 0);
    guide.fit();
    expect(document.activeElement).toBe(team);
    expect(find(".onboard-overlay").hidden).toBe(false);
    expect(find(".onboard-next").textContent).toBe("Done");
    expect(panel.scrollTop).toBe(0);
    expect(click).not.toHaveBeenCalled();
  });

  function pauseOnTeam() {
    showTeam();
    const eye = hud.appendChild(document.createElement("button"));
    eye.className = "hud-toggle-btn";
    box(eye, 860, 18, 44, 44);
    const team = find(".hud-sidebar-toggle");
    find(".onboard-next").focus();
    box(find(".toast-stack"), 30, 10, 900, 690);
    guide.fit();
    expect(document.activeElement).toBe(team);
    return { team, eye };
  }

  it("rechecks the handed-off control if the warning settles over its center", () => {
    const { team, eye } = pauseOnTeam();
    const warning = find(".toast-stack");
    const prior = document.elementFromPoint;
    document.elementFromPoint = x => x < 850 ? warning : eye;
    try {
      guide.fit();
      expect(document.activeElement).toBe(eye);
      expect(team.getAttribute("aria-expanded")).toBe("true");
      expect(localStorage.getItem(seen)).toBeNull();
    } finally {
      document.elementFromPoint = prior;
    }
    box(warning, 0, 0, 0, 0);
    guide.fit();
    expect(document.activeElement).toBe(eye);
    expect(find(".onboard-next").textContent).toBe("Done");
  });

  it.each(["pointerdown", "keydown", "focusin"])("gives up settled focus ownership on %s", type => {
    const { team, eye } = pauseOnTeam();
    if (type === "focusin") { eye.focus(); team.focus(); }
    else team.dispatchEvent(new Event(type, { bubbles: true }));
    box(team, 1000, 20, 44, 44);
    guide.fit();
    expect(document.activeElement).toBe(team);
  });

  it.each([".onboard-skip", ".onboard-next"])("keeps a visible focus when %s falls below the current step", selector => {
    const panel = showTeam();
    const card = find(".onboard-callout");
    const button = find(selector);
    button.focus();
    box(card, 180, 120, 250, 175);
    box(button, 320, 232, 75, 44);
    guide.fit();
    expect(document.activeElement).toBe(button);
    box(card, 180, 120, 250, 120);
    guide.fit();
    expect(document.activeElement).toBe(card);
    expect(card.tabIndex).toBe(-1);
    expect(card.scrollTop).toBe(0);
    expect(panel.scrollTop).toBe(0);
    expect(find(".onboard-next").textContent).toBe("Done");
    expect(localStorage.getItem(seen)).toBeNull();
    card.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(localStorage.getItem(seen)).toBe("1");
  });

  it("defers a neutral handoff through an empty viewport, without completing the tour", () => {
    showTeam();
    const done = find(".onboard-next");
    done.focus();
    box(hud, 30, 10, 145, 86);
    guide.fit();
    done.blur(); // jsdom does not blur a control hidden by its ancestor.
    expect(find(".onboard-overlay").hidden).toBe(true);
    box(hud, 30, 10, 900, 690);
    guide.fit();
    expect(document.activeElement).toBe(find(".hud-sidebar-toggle"));
    expect(done.textContent).toBe("Done");
    expect(localStorage.getItem(seen)).toBeNull();
  });

  it.each(["focus", "pointer", "key", "destroy"])("cancels pending recovery on %s", action => {
    showTeam();
    const done = find(".onboard-next");
    done.focus();
    box(hud, 30, 10, 0, 0);
    guide.fit();
    done.blur();
    if (action === "focus") {
      const other = hud.appendChild(document.createElement("button"));
      other.focus();
      other.blur();
    } else if (action === "pointer") hud.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    else if (action === "key") document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    else guide.destroy();
    box(hud, 30, 10, 900, 690);
    guide.fit();
    expect(document.activeElement).toBe(document.body);
    expect(localStorage.getItem(seen)).toBeNull();
  });

  it("leaves outside focus alone and treats Escape inside the tour as Skip", () => {
    showTeam();
    const other = hud.appendChild(document.createElement("button"));
    other.focus();
    box(hud, 30, 10, 145, 86);
    guide.fit();
    box(hud, 30, 10, 900, 690);
    guide.fit();
    expect(document.activeElement).toBe(other);
    const skip = find(".onboard-skip");
    skip.focus();
    skip.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(find(".onboard-overlay").hidden).toBe(true);
    expect(localStorage.getItem(seen)).toBe("1");
  });

  it("points to visible events when Team is open and never offers an empty Join", () => {
    const panel = showTeam();
    const spot = () => find(".onboard-overlay").dataset.spot;
    const body = find(".onboard-body");
    const done = find(".onboard-next");
    done.focus();
    expect(spot()).toBe("events");
    expect(body.textContent).toMatch(/no events/i);
    expect(body.textContent).not.toMatch(/Open Team|Join/);
    find(".hud-empty").replaceWith(document.createElement("div"));
    guide.fit();
    expect(body.textContent).toContain("Join");
    expect(body.textContent).not.toContain("Open Team");
    expect(document.activeElement).toBe(done);
    expect(panel.scrollTop).toBe(0);
    expect(panel.hidden).toBe(false);
  });

  it("uses a visible fallback when the heading is clipped and updates on drawer changes", () => {
    const panel = showTeam();
    const title = find(".hud-panel-title");
    const trigger = find(".hud-sidebar-toggle");
    const spot = () => find(".onboard-overlay").dataset.spot;
    box(title, 714, 388, 120, 18);
    guide.fit();
    expect(spot()).toBe("team");
    expect(find(".onboard-body").textContent).not.toContain("Open Team");
    box(title, 714, 330, 120, 18);
    guide.fit();
    expect(spot()).toBe("events");
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    guide.fit();
    expect(spot()).toBe("team");
    expect(find(".onboard-body").textContent).toContain("Open Team");
    box(trigger, 1100, 10, 60, 44);
    guide.fit();
    expect(spot()).toBe("none");
    expect(find(".onboard-body").textContent).not.toContain("Open Team");
    expect(panel.hidden).toBe(true);
  });

  it("keeps visible cards as the target when only their heading has scrolled out", () => {
    showTeam();
    box(find(".hud-panel-title"), 714, -60, 120, 18);
    find(".hud-empty").remove();
    const cards = find(".hud-events").appendChild(document.createElement("div"));
    cards.className = "hud-panel-body";
    box(cards, 700, -30, 220, 490);
    guide.fit();
    expect(find(".onboard-overlay").dataset.spot).toBe("cards");
    expect(find(".onboard-body").textContent).toContain("Join");
    box(cards, 700, 380, 220, 490);
    guide.fit();
    expect(find(".onboard-overlay").dataset.spot).toBe("team");
  });

  it("fits inside the visual viewport and suspends at zero height without completing", () => {
    showTeam();
    try {
      vi.stubGlobal("visualViewport", { offsetLeft: 140, offsetTop: 90, width: 440, height: 356 });
      guide.fit();
      const card = find(".onboard-callout");
      expect(find(".onboard-overlay").dataset.spot).toBe("none");
      expect(parseFloat(card.style.left)).toBeGreaterThanOrEqual(110);
      expect(parseFloat(card.style.top)).toBeGreaterThanOrEqual(80);
      vi.stubGlobal("visualViewport", { offsetLeft: 0, offsetTop: 0, width: 390, height: 0 });
      guide.fit();
      expect(find(".onboard-overlay").hidden).toBe(true);
      expect(localStorage.getItem(seen)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
    guide.fit();
    expect(find(".onboard-overlay").dataset.spot).toBe("events");
  });

  it("does not reopen after Skip, or retain a pending session timer after teardown", () => {
    guide.start();
    const skip = find(".onboard-skip");
    skip.focus();
    skip.click();
    vi.advanceTimersByTime(700);
    expect(find(".onboard-overlay").hidden).toBe(true);
    expect(localStorage.getItem(seen)).toBe("1");
    guide.destroy();
    localStorage.removeItem(seen);
    guide = mountOnboarding(hud);
    const pending = find(".onboard-overlay");
    guide.destroy();
    vi.advanceTimersByTime(700);
    expect(pending.hidden).toBe(true);
    expect(pending.isConnected).toBe(false);
  });
});
