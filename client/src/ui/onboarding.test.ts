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
