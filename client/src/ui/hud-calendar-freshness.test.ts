// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { PresenceState, playerFromWire, presenceFromWire, type PlayerSnapshot } from "@pixeloffice/shared";
import { createHud, type HudCallbacks } from "./hud";
import { Store } from "./state";
import { Toasts } from "./toasts";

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
  it("keeps actual Away and old-server states intact, decoding only the explicit SYSTEM fallback", () => {
    const away = player("peer", PresenceState.AWAY);
    expect(playerFromWire(away)).toEqual(away);
    for (const source of ["AUTO", "MANUAL"] as const) {
      expect(presenceFromWire({ ...away, source, presenceUnavailable: true })).toBe(PresenceState.AWAY);
    }
    const decoded = playerFromWire({ ...away, presenceUnavailable: true });
    expect(decoded).toEqual(player("peer", PresenceState.UNKNOWN));
    expect(decoded).not.toHaveProperty("presenceUnavailable");
  });

  it("withdraws only the old invitation, distinguishes uncertainty and clears it on recovery or session retirement", () => {
    const parent = document.createElement("div");
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { fn(0); return 1; });
    try {
      const toasts = new Toasts(parent);
      toasts.show("Calendar connected", "meeting");
      toasts.show("Other notice", "broadcast");
      toasts.showInvitation("Click Join when ready.");
      toasts.withdrawInvitation({ meetingId: "fixture", unconfirmed: true });
      expect(parent.textContent).toContain("can’t confirm this meeting");
      expect(parent.textContent).not.toMatch(/Join|has ended/i);
      expect(parent.textContent).toContain("Calendar connected");
      expect(parent.textContent).toContain("Other notice");
      toasts.showInvitation("Confirmed again");
      expect(parent.textContent).not.toContain("can’t confirm");
      expect(parent.textContent).toContain("Confirmed again");
      // Real end and legacy server messages omit the new optional marker.
      toasts.withdrawInvitation({ meetingId: "fixture" });
      expect(parent.textContent).toContain("Your meeting has ended.");
      expect(parent.textContent).not.toContain("Confirmed again");
      toasts.clearInvitation();
      expect(parent.querySelectorAll(".toast")).toHaveLength(2);
      vi.advanceTimersByTime(6500);
      expect(parent.querySelectorAll(".toast")).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("drops private invitation details during uncertainty while keeping only an accepted Leave action", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const store = new Store("self");
    const meeting = {
      id: "m", title: "Private planning", roomName: "Atlas", startTime: 1, endTime: 2,
      participantIds: ["self"], meetLink: "https://meet.example.test/fixture",
    };
    store.upsertPlayer(player("self", PresenceState.IN_MEETING));
    const onLeaveMeeting = vi.fn();
    const onJoinMeeting = vi.fn();
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    let hud: ReturnType<typeof createHud> | undefined;
    try {
      hud = createHud(parent, store, { ...callbacks, onLeaveMeeting, onJoinMeeting });
      const button = () => parent.querySelector<HTMLButtonElement>(".hud-meeting-btn")!;
      store.setMeeting(meeting);
      hud.render();
      expect(button().textContent).toContain("Join");
      store.setMeetingSeat("m", true);
      hud.render();
      expect(button().textContent).toContain("Leave");
      store.clearMeeting("m", true);
      hud.render();
      expect(store.get().myMeeting).toBeNull();
      expect(store.get().joinedMeeting).toBe(true);
      expect(button().hidden).toBe(false);
      expect(button().textContent).toContain("Leave");
      expect(parent.textContent).not.toContain(meeting.title);
      expect(parent.querySelector(".hud-meet-link")?.hasAttribute("href")).toBe(false);
      expect(parent.querySelector<HTMLButtonElement>(".hud-meeting-dismiss-btn")?.hidden).toBe(true);
      button().click();
      expect(onJoinMeeting).not.toHaveBeenCalled();
      expect(onLeaveMeeting).toHaveBeenCalledWith("m");
      store.setMeetingSeat("m", false);
      hud.render();
      expect(button().hidden).toBe(true);
      expect(store.get().joinedMeeting).toBe(false);
      store.setMeeting(meeting);
      hud.render();
      expect(button().textContent).toContain("Join");
    } finally {
      hud?.destroy();
      parent.remove();
      vi.unstubAllGlobals();
    }
  });

  it("renders a neutral peer status and does not claim an active meeting or availability for an unknown self", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const store = new Store("self");
    store.upsertPlayer(playerFromWire({ ...player("self", PresenceState.AWAY), presenceUnavailable: true }));
    store.upsertPlayer(playerFromWire({ ...player("peer", PresenceState.AWAY), presenceUnavailable: true }));
    // The compact HUD observes the menu anchors. jsdom has no layout engine.
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    let hud: ReturnType<typeof createHud> | undefined;
    try {
      hud = createHud(parent, store, callbacks);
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
    } finally {
      hud?.destroy();
      parent.remove();
      vi.unstubAllGlobals();
    }
  });
});
