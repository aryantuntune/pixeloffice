// @vitest-environment jsdom
import { computeAccessibleName } from "dom-accessibility-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOfficeMap, PresenceState, type PlayerSnapshot, type RtcCallKind } from "@pixeloffice/shared";
import type { CallSnapshot } from "../rtc/call-session";
import { Store } from "./state";
import { mountProfileCard, type ProfileCardHandle } from "./profile-card";

describe("profile calls", () => {
  const player = (sessionId: string, floorId = "one"): PlayerSnapshot => ({
    sessionId, userId: sessionId, floorId, name: "Robin", x: 1, y: 1, dir: "up",
    presence: PresenceState.AVAILABLE, source: "SYSTEM", department: "Design", avatarId: "ruby",
  });
  const active = (kind: RtcCallKind) => ({
    callId: "call", membership: "seat", kind, participants: [], pending: [],
  });
  const peer = { sessionId: "peer", name: "Robin" };
  let root: HTMLElement, profile: ProfileCardHandle, store: Store, shown: CallSnapshot;
  const buttons = () => Array.from(root.querySelectorAll<HTMLButtonElement>(".profile-call-btn"));
  const status = () => root.querySelector<HTMLElement>(".profile-call-status");
  const send = vi.fn(() => true), lock = vi.fn(), onWave = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("CSS", { escape: (id: string) => id });
    vi.clearAllMocks();
    root = document.body.appendChild(document.createElement("div"));
    root.innerHTML = '<button class="hud-sidebar-toggle">Team</button><div class="roster-row" data-session="peer">' +
      '<button class="roster-info-btn">Profile</button></div>';
    store = new Store("me");
    store.upsertPlayer(player("me"));
    store.upsertPlayer(player("peer"));
    shown = { current: null, available: true, waiting: false };
    profile = mountProfileCard(root, store, {
      onCall: send, callSnapshot: () => shown, onOpenChange: lock, isNpcHidden: () => false, onWave,
    });
  });
  afterEach(() => { profile.destroy(); root.remove(); vi.unstubAllGlobals(); });

  it.each([".roster-info-btn", ".hud-sidebar-toggle"])("does not re-activate %s while returning from Wave", selector => {
    profile.open("peer");
    if (selector === ".hud-sidebar-toggle") root.querySelector(".roster-row")!.remove();
    const wave = root.querySelector<HTMLButtonElement>(".profile-wave-btn:not(.profile-call-btn)")!;
    const trigger = root.querySelector<HTMLButtonElement>(selector)!;
    const enter = (repeat: boolean) => trigger.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", repeat, bubbles: true, cancelable: true,
    }));
    wave.focus();
    wave.click();
    expect(document.activeElement).toBe(trigger);
    expect(enter(true)).toBe(false);
    expect(enter(false)).toBe(true);
    trigger.blur();
    expect(enter(true)).toBe(true);
    expect(onWave).toHaveBeenCalledOnce();
  });

  it("keeps authored names intact and exposes each action once without decorative glyphs", () => {
    const name = "Amélie 👋", room = "📍 Комната № 4";
    store.upsertPlayer({ ...player("peer"), name });
    profile.open("peer");
    const area = root.querySelector<HTMLElement>(".profile-area")!;
    expect(area.hidden).toBe(true);
    const floor = { ...buildOfficeMap(), id: "one", index: 0, name: "Level one", portals: [] };
    store.acceptFloor({ ...floor, areas: [{ name: room, type: "MEETING_ROOM", x: 1, y: 1, w: 3, h: 3 }] });
    profile.render();
    expect(root.querySelector(".profile-name")!.textContent).toBe(name);
    expect(area.hidden).toBe(false);
    expect(area.textContent).toBe(room);
    const wave = root.querySelector<HTMLButtonElement>(".profile-wave-btn:not(.profile-call-btn)")!;
    for (const owner of [area, wave]) {
      expect(owner.querySelectorAll('svg[aria-hidden="true"][focusable="false"]')).toHaveLength(1);
      expect(owner.querySelector("svg path")).not.toBeNull();
    }
    const labels = ["Voice", "Video", "Wave to this floor"];
    const controls = [...buttons(), wave];
    expect(controls.map(b => b.textContent)).toEqual(labels);
    expect(controls.map(b => computeAccessibleName(b))).toEqual(labels);
    wave.focus();
    store.acceptFloor({ ...floor, areas: [] });
    profile.render();
    expect(area.textContent).toBe("Hallway");
    expect(document.activeElement).toBe(wave);
    expect(buttons()[0]).toBe(controls[0]);
    expect(onWave).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("distinguishes a public floor wave from a private call and requires deliberate activation", () => {
    profile.open("peer");
    const wave = root.querySelector<HTMLButtonElement>(".profile-wave-btn:not(.profile-call-btn)")!;
    expect(wave.textContent).toContain("Wave to this floor");
    for (const key of ["Enter", " "]) {
      const event = new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true });
      expect(wave.dispatchEvent(event)).toBe(false);
    }
    expect(onWave).not.toHaveBeenCalled();
    wave.click();
    expect(onWave).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    wave.click();
    expect(onWave).toHaveBeenCalledOnce();
  });

  describe("incoming caller context", () => {
    let incoming: RtcCallKind | "both" | undefined;
    let change: () => void;
    const release = vi.fn();
    const observe = vi.fn((id: string, update: () => void) => {
      change = update;
      return { get kinds() { return id === "peer" ? incoming : undefined; }, destroy: release };
    });
    const hint = () => root.querySelector<HTMLElement>(".profile-incoming")!;
    beforeEach(() => {
      profile.destroy();
      incoming = undefined;
      profile = mountProfileCard(root, store, {
        onCall: send, callSnapshot: () => shown, watchIncoming: observe,
        onWave: vi.fn(), isNpcHidden: () => false,
      });
    });

    it.each(["audio", "video"] as const)("distinguishes the deliberate separate %s action", kind => {
      incoming = "audio";
      profile.open("peer");
      expect(hint().hidden).toBe(false);
      expect(hint().textContent).toMatch(/incoming voice.*answer in the call panel/i);
      expect(buttons().map(b => b.textContent)).toEqual(["Start separate voice call", "Start separate video call"]);
      for (const b of buttons()) {
        expect(b.disabled).toBe(false);
        expect(b.getAttribute("aria-describedby")).toBe(hint().id);
      }
      const choice = buttons()[kind === "audio" ? 0 : 1];
      expect(send).not.toHaveBeenCalled();
      choice.click();
      choice.click();
      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith("peer", kind, shown);
      expect(release).toHaveBeenCalledOnce();
      expect(hint().textContent).toBe("");
    });

    it("updates an open profile when only its caller changes and retires stale presses", () => {
      profile.open("peer");
      const idle = buttons()[0];
      idle.focus();
      incoming = "video";
      change();
      idle.click();
      expect(hint().textContent).toMatch(/incoming video/i);
      expect(document.activeElement).toBe(hint());
      const separate = buttons()[1];
      separate.focus();
      profile.render();
      expect(buttons()[1]).toBe(separate);
      expect(document.activeElement).toBe(separate);
      incoming = "both";
      change();
      expect(hint().textContent).toMatch(/voice and video/i);
      separate.click();
      const newest = buttons()[0];
      newest.focus();
      incoming = undefined;
      change();
      newest.click();
      expect(send).not.toHaveBeenCalled();
      expect(hint().hidden).toBe(true);
      expect(document.activeElement).toBe(root.querySelector(".profile-name"));
      expect(buttons()[0].textContent).toBe("Voice");
      expect(observe).toHaveBeenCalledOnce();
    });

    it("respects another control's focus, same-name sessions and closing or replacing the profile", () => {
      store.upsertPlayer(player("other"));
      profile.open("peer");
      const wave = root.querySelector<HTMLButtonElement>(".profile-card > .profile-wave-btn")!;
      wave.focus();
      incoming = "audio";
      change();
      expect(document.activeElement).toBe(wave);
      const old = change;
      profile.open("other");
      expect(release).toHaveBeenCalledOnce();
      old();
      expect(hint().hidden).toBe(true);
      expect(observe).toHaveBeenLastCalledWith("other", expect.any(Function));
      profile.close();
      profile.destroy();
      change();
      expect(release).toHaveBeenCalledTimes(2);
      expect(send).not.toHaveBeenCalled();
    });

    it("never offers to answer or enables a disabled action during a request, unavailable session or active call", () => {
      incoming = "audio";
      shown = { ...shown, waiting: true };
      profile.open("peer");
      expect(buttons().every(b => b.disabled)).toBe(true);
      expect(hint().hidden).toBe(true);
      shown = { ...shown, waiting: false, available: false };
      profile.render();
      expect(buttons().every(b => b.disabled)).toBe(true);
      expect(hint().hidden).toBe(true);
      shown = { available: true, waiting: false, current: active("video") };
      profile.render();
      const invite = buttons()[0];
      expect(invite.textContent).toBe("Invite to video call");
      incoming = undefined;
      change();
      expect(buttons()[0]).toBe(invite);
      expect(hint().hidden).toBe(true);
    });
  });

  it.each(["audio", "video"] as const)("renders live %s pending, membership and withdrawal", kind => {
    profile.open("peer");
    const idle = buttons();
    expect(idle).toHaveLength(2);
    const seat = active(kind);
    shown = { ...shown, current: seat };
    profile.render();
    idle[0].click();
    expect(send).not.toHaveBeenCalled();
    expect(buttons()).toHaveLength(1);
    const invite = buttons()[0];
    expect(invite.textContent).toContain(kind === "audio" ? "Invite to voice call" : "Invite to video call");
    invite.focus();
    shown = { ...shown, current: { ...seat, pending: [{ ...peer, sessionId: "another" }] } };
    profile.render();
    expect(buttons()[0] === invite).toBe(true);
    expect(document.activeElement === invite).toBe(true);
    invite.click();
    expect(send).toHaveBeenCalledWith("peer", kind, shown);
    shown = { ...shown, current: { ...seat, pending: [peer] } };
    profile.render();
    expect(buttons()).toHaveLength(0);
    expect(status()?.textContent).toContain("pending");
    expect(status() === document.activeElement).toBe(true);
    invite.click();
    expect(send).toHaveBeenCalledOnce();
    shown = { ...shown, current: { ...seat, participants: [peer] } };
    profile.render();
    expect(status()?.textContent).toContain("Already in");
    expect(buttons()).toHaveLength(0);
    shown = { ...shown, current: seat };
    profile.render();
    expect(buttons()).toHaveLength(1);
    expect(document.activeElement?.getAttribute("role")).toBe("heading");
    shown = { ...shown, current: null };
    profile.render();
    expect(buttons()).toHaveLength(2);
  });

  it.each([true, false])("follows a waiting invitation only while focus stays on its explanation (%s)", stay => {
    const seat = active("video");
    shown = { ...shown, current: seat };
    profile.open("peer");
    const invite = buttons()[0];
    invite.focus();
    invite.click();
    shown = { ...shown, waiting: true };
    profile.render();
    const reason = root.querySelector<HTMLElement>(".profile-call-reason")!;
    expect(reason.textContent).toMatch(/waiting/i);
    expect(buttons()[0].disabled).toBe(true);
    expect(buttons()[0].getAttribute("aria-describedby")).toBe(reason.id);
    expect(document.activeElement === reason).toBe(true);
    const close = root.querySelector<HTMLElement>(".profile-close")!;
    if (!stay) close.focus();
    shown = { ...shown, current: { ...seat, pending: [peer] }, waiting: false };
    profile.render();
    expect(reason.hidden).toBe(true);
    expect(status()?.textContent).toContain("pending");
    expect(document.activeElement === (stay ? status() : close)).toBe(true);
    invite.click();
    expect(send).toHaveBeenCalledOnce();
    shown = { ...shown, current: seat };
    profile.render();
    expect(document.activeElement === (stay ? root.querySelector(".profile-name") : close)).toBe(true);
  });

  it("returns to the heading when a waiting group invitation becomes available again", () => {
    shown = { ...shown, current: active("audio") };
    profile.open("peer");
    buttons()[0].focus();
    shown = { ...shown, waiting: true };
    profile.render();
    expect(document.activeElement === root.querySelector(".profile-call-reason")).toBe(true);
    shown = { ...shown, waiting: false };
    profile.render();
    expect(document.activeElement === root.querySelector(".profile-name")).toBe(true);
    expect(buttons()[0].disabled).toBe(false);
  });

  it("keeps focus after a confirmed display name edit for the same listener", () => {
    const listener = { sessionId: "other", name: "Remy", membership: "first" };
    const seat = active("audio");
    shown = { ...shown, current: { ...seat, participants: [listener] } };
    profile.open("peer");
    const invite = buttons()[0];
    invite.focus();
    shown = { ...shown, current: { ...seat, participants: [{ ...listener, name: "Iris" }] } };
    profile.render();
    expect(buttons()[0]).toBe(invite);
    expect(document.activeElement).toBe(invite);
    expect(send).not.toHaveBeenCalled();
    invite.click();
    expect(send.mock.calls).toEqual([["peer", "audio", shown]]);
  });

  it.each(["join", "replacement", "different person", "leave"] as const)(
    "retires the focused invitation when the actual audience changes (%s)", change => {
      const other = { sessionId: "other", name: "Remy", membership: "first" };
      const seat = active("audio");
      shown = { ...shown, current: { ...seat, participants: [other] } };
      profile.open("peer");
      const prior = buttons()[0];
      prior.focus();
      store.setPresence("peer", PresenceState.FOCUS, "MANUAL");
      profile.render();
      expect(document.activeElement).toBe(prior);
      const participants = change === "join" ? [other, { ...peer, sessionId: "new" }] :
        change === "replacement" ? [{ ...other, membership: "next" }] :
        change === "different person" ? [{ ...other, sessionId: "different" }] : [];
      shown = { ...shown, current: { ...seat, participants } };
      profile.render();
      expect(prior.isConnected).toBe(false);
      expect(document.activeElement).toBe(root.querySelector(".profile-name"));
      prior.click();
      expect(send).not.toHaveBeenCalled();
      buttons()[0].click();
      expect(send.mock.calls).toEqual([["peer", "audio", shown]]);
    },
  );

  it("invalidates changed intent and stale or off-floor targets, preserving unrelated focus", () => {
    shown = { ...shown, current: active("video") };
    profile.open("peer");
    const old = buttons()[0];
    shown = { ...shown, current: { ...active("video"), membership: "new" } };
    old.click();
    profile.render();
    old.click();
    expect(old.isConnected).toBe(false);
    const next = buttons()[0];
    store.upsertPlayer(player("peer", "two"));
    next.click();
    profile.render();
    expect(buttons()).toHaveLength(0);
    store.upsertPlayer({ ...player("peer"), isNpc: true });
    profile.open("peer");
    expect(buttons()).toHaveLength(0);
    profile.open("me");
    expect(buttons()).toHaveLength(0);
    store.upsertPlayer(player("peer"));
    profile.open("peer");
    const trigger = root.querySelector<HTMLButtonElement>(".hud-sidebar-toggle")!;
    trigger.focus();
    store.removePlayer("peer");
    profile.render();
    expect(document.activeElement === trigger).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  describe("automatic retirement on a shared call surface", () => {
    let surface: HTMLElement;
    beforeEach(() => {
      profile.destroy();
      root.id = "hud-root";
      surface = root.appendChild(document.createElement("div"));
      surface.className = "call-surfaces";
      surface.innerHTML = '<div class="call-root"><button>Mute</button></div>' +
        '<div class="call-invitations"><button>Stay</button><button>Switch</button></div>';
      shown = { ...shown, current: active("audio") };
      profile = mountProfileCard(surface, store, {
        onCall: send, callSnapshot: () => shown, onOpenChange: lock, isNpcHidden: () => false, onWave: vi.fn(),
      });
      profile.open("peer");
    });

    for (const [index, action] of ["Mute", "Stay", "Switch"].entries()) {
      it.each(["departure", "off floor", "my floor change"])("keeps " + action + " focused on %s", change => {
        const control = surface.querySelectorAll("button")[index];
        const click = vi.fn();
        control.onclick = click;
        control.focus();
        if (change === "my floor change") profile.close();
        else {
          if (change === "departure") store.removePlayer("peer");
          else store.upsertPlayer(player("peer", "two"));
          profile.render();
        }
        expect(surface.classList.contains("profile-open")).toBe(false);
        expect(document.activeElement).toBe(control);
        expect(lock.mock.calls).toEqual([[true], [false]]);
        expect(click).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      });
    }

    it("restores Team when the retired profile owned focus and its roster row is gone", () => {
      buttons()[0].focus();
      root.querySelector(".roster-row")!.remove();
      store.removePlayer("peer");
      profile.render();
      expect(document.activeElement).toBe(root.querySelector(".hud-sidebar-toggle"));
    });

    it("still restores the trigger on explicit Escape from a shared control", () => {
      const control = surface.querySelector("button")!;
      control.focus();
      control.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(root.querySelector(".roster-info-btn"));
      expect(lock.mock.calls).toEqual([[true], [false]]);
    });
  });

  it("handles one Escape, visible origin and hidden-row fallback", () => {
    const trigger = root.querySelector<HTMLButtonElement>(".roster-info-btn")!;
    trigger.focus();
    profile.open("peer");
    expect(lock).toHaveBeenLastCalledWith(true);
    const action = buttons()[0];
    action.focus();
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    action.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(document.activeElement === trigger).toBe(true);
    expect(lock).toHaveBeenLastCalledWith(false);
    profile.open("peer");
    trigger.parentElement!.hidden = true;
    profile.close();
    expect(document.activeElement).toBe(root.querySelector(".hud-sidebar-toggle"));
    expect(send).not.toHaveBeenCalled();
  });

  it("never hands focus to a replacement row or a different player reusing the same session", () => {
    const team = root.querySelector(".hud-sidebar-toggle");
    const original = root.querySelector<HTMLElement>(".roster-info-btn")!;
    profile.open("peer");
    original.replaceWith(original.cloneNode(true));
    profile.close();
    expect(document.activeElement).toBe(team);
    profile.open("peer");
    store.upsertPlayer({ ...player("peer"), userId: "replacement" });
    profile.close();
    expect(document.activeElement).toBe(team);
  });

  it("keeps deliberate outside focus and uses the previous visible control when Team is unavailable", () => {
    const prior = root.appendChild(document.createElement("button"));
    const elsewhere = root.appendChild(document.createElement("button"));
    const team = root.querySelector<HTMLElement>(".hud-sidebar-toggle")!;
    team.hidden = true;
    root.querySelector<HTMLElement>(".roster-row")!.hidden = true;
    prior.focus();
    profile.open("peer");
    profile.close();
    expect(document.activeElement).toBe(prior);
    profile.open("peer");
    elsewhere.focus();
    profile.close();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("wraps reverse Tab from a neutral heading after the focused choice retires", () => {
    shown = { ...shown, current: active("audio") };
    profile.open("peer");
    buttons()[0].focus();
    shown = { ...shown, current: null };
    profile.render();
    const heading = root.querySelector<HTMLElement>(".profile-name")!;
    expect(document.activeElement).toBe(heading);
    const controls = Array.from(root.querySelectorAll(".profile-card button"));
    for (const el of controls) Object.defineProperty(el, "getClientRects", { value: () => [new DOMRect()] });
    const back = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    heading.dispatchEvent(back);
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(controls.at(-1));
    const next = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(next);
    expect(document.activeElement).toBe(controls[0]);
    expect(send).not.toHaveBeenCalled();
  });

  it("closes on suspension, releases once, and never revives an old activation", () => {
    profile.open("peer");
    const old = buttons()[0];
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    old.click();
    expect(buttons()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
    profile.destroy();
    expect(lock.mock.calls).toEqual([[true], [false]]);
  });
});
