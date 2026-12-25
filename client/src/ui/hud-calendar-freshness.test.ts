// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { PresenceState, type PlayerSnapshot } from "@pixeloffice/shared";
import { createHud, type HudCallbacks } from "./hud";
import { Store } from "./state";

const callbacks: HudCallbacks = {
  onSetStatus: vi.fn(), onJoinEvent: vi.fn(), onLeaveEvent: vi.fn(),
  onJoinMeeting: vi.fn(), onLeaveMeeting: vi.fn(), onSendChat: vi.fn(),
  onLeaveGame: vi.fn(), onGameInput: vi.fn(),
};

function player(sessionId: string, presence: PresenceState): PlayerSnapshot {
  return { sessionId, userId: sessionId, name: sessionId, department: "Engineering",
    avatarId: "ruby", x: 0, y: 0, dir: "down", presence, source: "SYSTEM" };
}

describe("calendar uncertainty UI", () => {
  it("renders a neutral peer status and does not claim an active meeting or availability for an unknown self", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const store = new Store("self");
    store.upsertPlayer(player("self", PresenceState.UNKNOWN));
    store.upsertPlayer(player("peer", PresenceState.UNKNOWN));
    const hud = createHud(parent, store, callbacks);
    try {
      expect(parent.querySelector(".hud-status-note")?.textContent).toContain("Calendar status is unavailable");
      expect(parent.textContent).toContain("Status unavailable");
      expect(parent.textContent).toContain("No confirmed active meeting.");
      const peer = parent.querySelector('[data-session="peer"]');
      expect(peer).not.toBeNull();
      expect(peer?.textContent).not.toMatch(/google|calendar|token/i);

      store.setPresence("self", PresenceState.AVAILABLE, "SYSTEM");
      hud.render();
      expect((parent.querySelector(".hud-status-note") as HTMLElement).hidden).toBe(true);
      expect(parent.textContent).toContain("Available");
    } finally { hud.destroy(); parent.remove(); }
  });
});
