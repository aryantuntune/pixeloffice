// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountMapReadiness } from "./map-readiness";

describe("map readiness", () => {
  const retry = vi.fn();
  let game: HTMLElement, hud: HTMLElement, toggle: HTMLButtonElement;
  let map: ReturnType<typeof mountMapReadiness>;
  const status = () => map.root.querySelector('[role="status"]')!;
  const button = () => map.root.querySelector("button")!;

  beforeEach(() => {
    vi.useFakeTimers();
    retry.mockClear();
    game = document.createElement("div");
    hud = document.createElement("div");
    toggle = document.createElement("button");
    toggle.className = "hud-toggle-btn";
    toggle.getBoundingClientRect = () => new DOMRect(10, 10, 44, 44);
    hud.append(toggle);
    document.body.append(game, hud);
    map = mountMapReadiness(game, hud, retry);
  });
  afterEach(() => {
    map.destroy();
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  it("coalesces an immediate acceptance and only paints the latest owned pending floor", () => {
    game.style.visibility = "hidden";
    hud.classList.add("hud-hidden");
    expect(game.nextElementSibling).toBe(map.root);
    expect(status().getAttribute("aria-atomic")).toBe("true");
    map.render({ phase: "pending", floorName: "Ground" });
    map.render({ phase: "accepted" });
    vi.runAllTimers();
    expect(status().textContent).toBe("");
    map.render({ phase: "pending", floorName: "Ground" });
    map.render({ phase: "pending", floorName: "<North>" });
    vi.runAllTimers();
    expect(status().textContent).toBe("Opening map…<North>");
    expect(status().querySelector("north")).toBeNull();
    expect(button()).toBeNull();
    map.render({ phase: "accepted" });
    expect(status().textContent).toBe("");
  });

  it("keeps only the current retry actionable and restores focus only from that button", () => {
    const other = document.createElement("button");
    hud.append(other);
    other.focus();
    map.render({ phase: "pending" });
    map.render({ phase: "unavailable", retry: true });
    vi.runAllTimers();
    expect(status().textContent).toBe("Map unavailable");
    expect(document.activeElement).toBe(other);
    const old = button();
    old.focus();
    old.click();
    expect(retry).toHaveBeenCalledOnce();
    map.render({ phase: "pending" });
    expect(status().textContent).toBe("Opening map…");
    expect(document.activeElement).toBe(toggle);
    other.focus();
    map.render({ phase: "unavailable", retry: false });
    expect(button()).toBeNull();
    expect(status().textContent).toContain("Waiting for an updated office map.");
    expect(document.activeElement).toBe(other);
    map.render({ phase: "unavailable", retry: true });
    old.click();
    expect(retry).toHaveBeenCalledOnce();
    button().focus();
    toggle.hidden = true;
    map.render({ phase: "accepted" });
    expect(document.activeElement).toBe(document.body);
  });

  it("retires a pending paint and a captured action on teardown", () => {
    map.render({ phase: "unavailable", retry: true });
    const old = button();
    map.render({ phase: "pending" });
    map.destroy();
    map.render({ phase: "unavailable", retry: true });
    vi.runAllTimers();
    old.click();
    expect(map.root.isConnected).toBe(false);
    expect(status().textContent).toBe("");
    expect(retry).not.toHaveBeenCalled();
  });
});
