// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import type { CallRingS2C, CallStateS2C, PlayerSnapshot, RtcCallKind } from "@pixeloffice/shared";
import { clearMedia, delayed, fakeMedia, FakePeerConnection, FakeTrack, settle } from "../rtc/media.fixture";
import { startRingtone, stopRingtone } from "../rtc/call-audio";
import { mountCallPanel, type CallPanelHandle } from "./call-panel";
import { mountGameOverlay } from "./games";
import type { HudCallbacks } from "./hud";
import { mountProfileCard } from "./profile-card";
import { Store } from "./state";
import { Toasts } from "./toasts";

vi.mock("../rtc/call-audio", () => ({
  startRingtone: vi.fn(), stopRingtone: vi.fn(), playJoinTone: vi.fn(), playLeaveTone: vi.fn(),
}));

function ring(sequence: number, callId = "incoming", offerId = "first"): CallRingS2C {
  return {
    callId, kind: "video", sequence, offerId, rosterRevision: 1, remainingMs: 60_000,
    from: "caller", fromName: "Morgan", participants: [{ sessionId: "caller", name: "Morgan" }],
  };
}

function state(sequence: number, membership: string, operationId = 1, kind: RtcCallKind = "audio"): CallStateS2C {
  return {
    callId: "live", sequence, kind, operationId, pageGeneration: 1, pending: [],
    participants: [{ sessionId: "self", membership, name: "You" }, { sessionId: "peer", membership: "them", name: "Robin" }],
  };
}

describe("explicit call controls", () => {
  let root: HTMLElement, panel: CallPanelHandle, toasts: Toasts;
  let media: ReturnType<typeof fakeMedia>;
  const sendInvite = vi.fn(), sendAnswer = vi.fn(), sendLeave = vi.fn(), sendSignal = vi.fn(), requestOffers = vi.fn();
  const onChoicesChange = vi.fn();
  const notifications: Array<{ close: ReturnType<typeof vi.fn> }> = [];
  const by = (selector: string) => root.querySelector<HTMLButtonElement>(selector)!;
  const notices = () => Array.from(root.querySelectorAll(".toast-text"), n => n.textContent);
  const idle = () => {
    expect(media.capture).not.toHaveBeenCalled();
    expect(media.request).not.toHaveBeenCalled();
    expect(sendSignal).not.toHaveBeenCalled();
    expect(FakePeerConnection.instances).toHaveLength(0);
  };

  function start(kind: RtcCallKind = "audio") {
    panel.invite("peer", kind, panel.snapshot());
    panel.handleState(state(1, "active", 1, kind));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    media = fakeMedia();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    notifications.length = 0;
    vi.stubGlobal("Notification", class {
      static permission = "granted";
      close = vi.fn();
      constructor() { notifications.push(this); }
    });
    root = document.createElement("div");
    document.body.appendChild(root);
    toasts = new Toasts(root);
    panel = mountCallPanel(root, {
      getSelfId: () => "self", explicitCalls: true, sendInvite, sendAnswer, sendLeave, sendSignal,
      sendStart: vi.fn(), sendJoin: vi.fn(), requestOffers,
      toast: message => toasts.show(message), ringNotice: message => toasts.show(message),
      fetchBase: "https://office.example.test", onChoicesChange,
    });
  });

  it("reports a pending choice even before the active call snapshot changes", () => {
    panel.handleRing(ring(1));
    expect(onChoicesChange).toHaveBeenLastCalledWith(true);
    expect(panel.snapshot().current).toBeNull();
    panel.handleEnded({ callId: "incoming", offerId: "first", reason: "cancelled", sequence: 2 });
    expect(onChoicesChange).toHaveBeenLastCalledWith(false);
    expect(sendAnswer).not.toHaveBeenCalled();
    idle();
  });

  afterEach(() => {
    panel.destroy();
    root.remove();
    clearMedia();
  });

  it("keeps the primary ring and choices when an already allowed call popup fails", () => {
    const attempted = vi.fn();
    vi.stubGlobal("Notification", class {
      static permission = "granted";
      constructor() {
        attempted(notices());
        throw Error("Desktop popups unavailable");
      }
    });
    panel.handleRing(ring(1));
    expect(attempted).toHaveBeenCalledWith(["Morgan is video calling…"]);
    expect(by(".call-btn-accept").textContent).toBe("Accept video");
    expect(by(".call-btn-reject").textContent).toBe("Reject");
    expect(startRingtone).toHaveBeenCalledOnce();
    expect(sendAnswer).not.toHaveBeenCalled();
    idle();
  });

  it("keeps distinct decorative drawings on the same named dock buttons through toggles and roster updates", async () => {
    media.preferences.set("pixeloffice.camera.enabled", "false");
    start("video");
    await settle();
    const self = by('[aria-label="Hide my video"]'), expand = by('[aria-label="Expand theater mode"]');
    const preview = by(".call-tile-self");
    const drawings = new Set<string>();
    const check = (control: HTMLButtonElement, label: string) => {
      expect(control.title).toBe(label);
      expect(control.getAttribute("aria-label")).toBe(label);
      expect(control.textContent).toBe("");
      const svg = control.querySelector('svg[aria-hidden="true"][focusable="false"]')!;
      expect(svg.getAttribute("stroke")).toBe("currentColor");
      const path = svg.querySelector("path")!.getAttribute("d");
      expect(path).toBeTruthy();
      drawings.add(path!);
      return svg;
    };
    const hide = check(self, "Hide my video");
    const grow = check(expand, "Expand theater mode");
    const buttons = () => Array.from(root.querySelectorAll(".call-controls button"), b => b.textContent);
    expect(buttons()).toEqual(["Mute", "Camera on", "Leave"]);
    const calls = [media.capture, media.request, sendInvite, sendAnswer, sendSignal, sendLeave];
    const before = calls.map(fn => fn.mock.calls.length);
    self.focus();
    self.click();
    expect(preview.hidden).toBe(true);
    expect(check(self, "Show my video")).toBe(hide);
    panel.handleState({ ...state(2, "active", 1, "video"), pending: [{ sessionId: "three", name: "李明" }] });
    expect(document.activeElement).toBe(self);
    expect(by(".call-pending").textContent).toContain("李明");
    expand.focus();
    expand.click();
    expect(check(expand, "Restore compact dock")).toBe(grow);
    expect(document.activeElement).toBe(expand);
    expect(preview.hidden).toBe(true);
    expect(drawings.size).toBe(4);
    expand.click();
    self.click();
    expect(preview.hidden).toBe(false);
    expect(check(expand, "Expand theater mode")).toBe(grow);
    expect(check(self, "Hide my video")).toBe(hide);
    expect(drawings.size).toBe(4);
    expect(buttons()).toEqual(["Mute", "Camera on", "Leave"]);
    expect(calls.map(fn => fn.mock.calls.length)).toEqual(before);
  });

  it("counts invitations separately from attendees and retains their complete names", () => {
    start("video");
    const names = [
      { sessionId: "three", name: "Rae, Morgan" },
      { sessionId: "four", name: "M".repeat(24) },
    ];
    const update = (sequence: number, count: number) =>
      panel.handleState({ ...state(sequence, "active", 1, "video"), pending: names.slice(0, count) });
    const expand = by('[aria-label="Expand theater mode"]');
    expand.focus();
    update(2, 1);
    expect(by(".call-ringing-count").textContent).toBe("Ringing 1 person…");
    expect(by(".call-ringing-count.is-short").textContent).toBe("1 ringing");
    update(3, 2);
    expect(by(".call-ringing-count").textContent).toBe("Ringing 2 people…");
    expect(by(".call-ringing-count.is-short").textContent).toBe("2 ringing");
    expect(by(".call-pending").textContent).toBe("Ringing Rae, Morgan, " + names[1].name + "…");
    expect(by(".call-panel-title").textContent).toBe("Video call · 2 people");
    update(4, 0);
    expect(by(".call-pending").hidden).toBe(true);
    expect(by(".call-ringing-count").textContent).toBe("");
    expect(by(".call-ringing-count.is-short").textContent).toBe("");
    expect(document.activeElement).toBe(expand);
    expect(sendInvite).toHaveBeenCalledOnce();
    expect(sendLeave).not.toHaveBeenCalled();
    expect(sendAnswer).not.toHaveBeenCalled();
  });

  it("leaves a one-person outgoing call on its existing Calling and Cancel path", () => {
    panel.invite("peer", "video", panel.snapshot());
    const waiting = state(1, "active", 1, "video");
    panel.handleState({ ...waiting, participants: waiting.participants.slice(0, 1),
      pending: [{ sessionId: "peer", name: "Robin" }] });
    expect(by(".call-panel-title").textContent).toBe("Calling Robin…");
    expect(by(".call-ringing-count").textContent).toBe("");
    expect(by(".call-ringing-count.is-short").textContent).toBe("");
    expect(by(".call-btn-hangup").textContent).toBe("Cancel");
  });

  it("anchors a single remote caption to the dock grid and reserves only a visible preview", () => {
    // jsdom verifies which tile owns positioning. Native checks cover the crop.
    const style = root.appendChild(document.createElement("style"));
    const layout = "src/ui/call-layout.css";
    style.textContent = readFileSync(existsSync(layout) ? layout : `client/${layout}`, "utf8");
    start("video");
    const remote = by(".call-tile:not(.call-tile-self)");
    const caption = by(".call-tile:not(.call-tile-self) .call-tile-name");
    expect(caption.textContent).toBe("Robin");
    expect(getComputedStyle(remote).position).toBe("static");
    expect(getComputedStyle(by(".call-tile-self")).position).not.toBe("static");
    expect(getComputedStyle(caption).maxWidth).toBe("calc(100% - 132px)");
    by('[aria-label="Hide my video"]').click();
    expect(getComputedStyle(caption).maxWidth).not.toBe("calc(100% - 132px)");
    by('[aria-label="Expand theater mode"]').click();
    expect(getComputedStyle(remote).position).not.toBe("static");
    by('[aria-label="Restore compact dock"]').click();
    expect(getComputedStyle(remote).position).toBe("static");
    expect(by(".call-tile:not(.call-tile-self) .call-tile-name")).toBe(caption);
    const call = state(2, "active", 1, "video");
    panel.handleState({ ...call, participants: [...call.participants, { sessionId: "p3", membership: "m3", name: "Lee" }] });
    expect(getComputedStyle(remote).position).not.toBe("static");
  });

  it("retries only local playback and retires it on a new membership in the same session", async () => {
    start();
    await settle();
    const old = FakePeerConnection.instances[0];
    const track = old.ontrack!;
    const receive = () => track.call(old as unknown as RTCPeerConnection, { track: new FakeTrack() } as unknown as RTCTrackEvent);
    const attempt = delayed<void>();
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    play.mockRejectedValueOnce(new DOMException("Playback unavailable", "NotAllowedError"))
      .mockReturnValueOnce(attempt.promise);
    const calls = [media.capture, media.request, sendInvite, sendAnswer, sendSignal, sendLeave];
    const counts = calls.map(fn => fn.mock.calls.length);
    receive();
    await settle();
    const retry = by(".call-playback-retry");
    expect(retry.getAttribute("aria-label")).toBe("Retry playback for Robin");
    retry.focus();
    retry.click();
    receive(); // A track update on this exact stream is not another attempt.
    expect(play).toHaveBeenCalledTimes(2);
    expect(calls.map(fn => fn.mock.calls.length)).toEqual(counts);
    const replacement = state(2, "active");
    replacement.participants[1].membership = "replacement";
    panel.handleState(replacement);
    expect(retry.isConnected).toBe(false);
    expect(document.activeElement).toBe(by(".call-root"));
    expect(old.close).toHaveBeenCalledOnce();
    attempt.reject(new Error("old peer"));
    receive();
    await settle();
    expect(play).toHaveBeenCalledTimes(2);
    expect(by(".call-playback-retry")).toBeNull();
    expect(media.capture).toHaveBeenCalledOnce();
    expect(sendLeave).not.toHaveBeenCalled();
  });

  it("keeps the exact Accept button and focus through unrelated additions, revisions and withdrawals", () => {
    panel.handleRing(ring(1));
    const accept = by(".call-btn-accept");
    accept.focus();
    panel.handleRing({ ...ring(2, "other", "second"), fromName: "Rue" });
    expect(document.activeElement).toBe(accept);
    panel.handleRing({ ...ring(3, "other", "second"), fromName: "Rue", rosterRevision: 2 });
    expect(by(".call-btn-accept")).toBe(accept);
    panel.handleEnded({ callId: "other", offerId: "second", reason: "cancelled", sequence: 4 });
    expect(document.activeElement).toBe(accept);
    accept.click();
    expect(sendAnswer).toHaveBeenCalledOnce();
    expect(sendAnswer).toHaveBeenCalledWith(expect.objectContaining({ offerId: "first", answer: "accept" }));
    idle();
  });

  it("preserves Stay across an active roster update and uses the fresh source snapshot", () => {
    start();
    panel.handleRing(ring(2));
    const stay = by(".call-btn-reject");
    stay.focus();
    panel.handleState({ ...state(3, "active"), pending: [{ sessionId: "another", name: "Another" }] });
    expect(by(".call-btn-reject")).toBe(stay);
    expect(document.activeElement).toBe(stay);
    stay.click();
    expect(sendAnswer).toHaveBeenCalledWith(expect.objectContaining({
      offerId: "first", answer: "reject", expected: { callId: "live", kind: "audio", membership: "active" },
    }));
  });

  it.each(["audience", "replacement", "cancel", "source"])(
    "moves focus only to a neutral heading or status after a change to the selected %s", change => {
      panel.handleRing(ring(1));
      panel.handleRing({ ...ring(2, "other", "second"), fromName: "Rue" });
      const previous = by(".call-btn-accept");
      previous.focus();
      if (change === "cancel") panel.handleEnded({ callId: "incoming", sequence: 3, reason: "cancelled", offerId: "first" });
      if (change === "audience") panel.handleRing({ ...ring(3), rosterRevision: 2 });
      if (change === "replacement") panel.handleRing(ring(3, "incoming", "replacement"));
      if (change === "source") {
        panel.invite("peer", "audio", panel.snapshot());
        panel.handleState(state(3, "active"));
      }
      expect(document.activeElement?.getAttribute("role")).toMatch(/heading|status/);
      expect(document.activeElement?.tagName).not.toBe("BUTTON");
      previous.click();
      expect(sendAnswer).not.toHaveBeenCalled();
    });

  describe("game controls after a call choice retires", () => {
    const frames: FrameRequestCallback[] = [];
    beforeEach(() => {
      frames.length = 0;
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    });

    function nextFrame() {
      for (const update of frames.splice(0)) update(0);
    }

    function afterRejection(withDock = false) {
      const modal = panel.gameForeground;
      modal.open = true;
      const game = document.createElement("section");
      game.className = "game-dialog";
      modal.prepend(game);
      const leave = game.appendChild(document.createElement("button"));
      leave.className = "game-leave-btn";
      const action = vi.fn();
      leave.onclick = action;
      if (withDock) start();
      const sequence = withDock ? 2 : 1;
      panel.handleRing(ring(sequence));
      const reject = by(".call-btn-reject");
      reject.focus();
      reject.click();
      panel.handleEnded({ callId: "incoming", offerId: "first", reason: "rejected", sequence: sequence + 1 });
      const status = by(".call-choice-status");
      expect(document.activeElement).toBe(status);
      expect(sendAnswer).toHaveBeenCalledOnce();
      return { modal, leave, action, status };
    }

    function pointer(target: EventTarget, type: string, pointerId = 1, pointerType = "mouse") {
      target.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true }), { pointerId, pointerType, isPrimary: true }));
    }

    it("keeps the last call status in the layout through the native game click", () => {
      const { leave, status, action } = afterRejection();
      expect(status.matches(":focus-visible")).toBe(true);
      pointer(leave, "pointerdown");
      leave.focus();
      pointer(window, "pointerup", 2);
      nextFrame();
      expect(status.isConnected).toBe(true);
      expect(status.hasAttribute("data-game-press")).toBe(true);
      expect(action).not.toHaveBeenCalled();
      pointer(leave, "pointerup");
      expect(status.isConnected).toBe(true);
      leave.click();
      nextFrame();
      expect(status.isConnected).toBe(false);
      expect(status.hasAttribute("data-game-press")).toBe(false);
      expect(action).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(leave);
      idle();
    });

    it("keeps the touch target stable when the browser paints before its synthesized click", () => {
      const { leave, status, action } = afterRejection();
      pointer(leave, "pointerdown", 3, "touch");
      pointer(leave, "pointerup", 3, "touch");
      pointer(leave, "lostpointercapture", 3, "touch");
      document.body.click();
      leave.dispatchEvent(Object.assign(new MouseEvent("click", { bubbles: true, detail: 1 }),
        { pointerId: 8, pointerType: "touch" }));
      expect(action).toHaveBeenCalledOnce();
      action.mockClear();
      nextFrame();
      leave.focus();
      expect(status.isConnected).toBe(true);
      expect(status.hasAttribute("data-game-press")).toBe(true);
      expect(action).not.toHaveBeenCalled();
      leave.dispatchEvent(Object.assign(new MouseEvent("click", { bubbles: true, detail: 1 }),
        { pointerId: 3, pointerType: "touch" }));
      nextFrame();
      expect(status.isConnected).toBe(false);
      expect(action).toHaveBeenCalledOnce();
      idle();
    });

    it("releases a completed touch with no click without acting on either surface", () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { leave, status, action } = afterRejection();
        pointer(leave, "pointerdown", 3, "touch");
        leave.focus();
        pointer(leave, "pointerup", 3, "touch");
        nextFrame();
        expect(status.isConnected).toBe(true);
        vi.advanceTimersByTime(500);
        expect(status.isConnected).toBe(false);
        expect(action).not.toHaveBeenCalled();
        expect(sendAnswer).toHaveBeenCalledOnce();
        idle();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(["pointercancel", "lostpointercapture", "pointerup", "blur", "close", "destroy"])(
      "releases only the held status on %s without activating a control", end => {
        const { modal, leave, status, action } = afterRejection();
        pointer(leave, "pointerdown");
        leave.focus();
        expect(status.isConnected).toBe(true);
        if (end === "blur") window.dispatchEvent(new Event("blur"));
        else if (end === "close") modal.dispatchEvent(new Event("close"));
        else if (end === "destroy") panel.destroy();
        else pointer(window, end);
        nextFrame();
        expect(status.isConnected).toBe(false);
        expect(action).not.toHaveBeenCalled();
        expect(sendAnswer).toHaveBeenCalledOnce();
        idle();
      },
    );

    it("preserves a new offer and its focus through the previous release", () => {
      const { leave, status, action } = afterRejection();
      pointer(leave, "pointerdown");
      leave.focus();
      panel.handleRing(ring(3, "new", "latest"));
      const fresh = by(".call-btn-accept");
      fresh.focus();
      pointer(window, "pointerup");
      nextFrame();
      expect(status.isConnected).toBe(false);
      expect(document.activeElement).toBe(fresh);
      expect(by(".call-btn-accept")).toBe(fresh);
      expect(action).not.toHaveBeenCalled();
      expect(sendAnswer).toHaveBeenCalledOnce();
    });

    it("retains the last choice through a game press beside an active call", () => {
      const { leave, status, action } = afterRejection(true);
      const dock = by(".call-panel");
      pointer(leave, "pointerdown");
      leave.focus();
      expect(status.isConnected).toBe(true);
      expect(status.hasAttribute("data-game-press")).toBe(true);
      pointer(leave, "pointerup");
      leave.click();
      nextFrame();
      expect(status.isConnected).toBe(false);
      expect(by(".call-panel")).toBe(dock);
      expect(action).toHaveBeenCalledOnce();
      expect(sendAnswer).toHaveBeenCalledOnce();
      expect(sendLeave).not.toHaveBeenCalled();
    });

    it("releases immediately on keyboard focus or when another call keeps the rail open", () => {
      const { leave, status } = afterRejection();
      leave.focus();
      expect(status.isConnected).toBe(false);
      panel.handleRing(ring(3, "new", "latest"));
      by(".call-btn-reject").focus();
      by(".call-btn-reject").click();
      panel.handleEnded({ callId: "new", offerId: "latest", reason: "rejected", sequence: 4 });
      panel.handleDecision({ pageGeneration: 1, operationId: 2, outcome: "unchanged" });
      const next = by(".call-choice-status");
      panel.handleRing(ring(5, "other", "another"));
      pointer(leave, "pointerdown");
      leave.focus();
      expect(next.isConnected).toBe(false);
      expect(by(".call-btn-reject").isConnected).toBe(true);
    });
  });

  it("keeps a retired choice neutral until the user focuses a fresh Switch", () => {
    start();
    panel.handleRing(ring(2));
    by(".call-btn-reject").focus();
    panel.handleEnded({ callId: "incoming", sequence: 3, reason: "cancelled", offerId: "first" });
    const status = by(".call-choice-status");
    expect(document.activeElement).toBe(status);
    panel.handleRing(ring(4, "incoming", "second"));
    expect(document.activeElement).toBe(status);
    const fresh = by(".call-btn-switch");
    fresh.focus();
    expect(status.isConnected).toBe(false);
    expect(by(".call-btn-switch")).toBe(fresh);
    fresh.click();
    expect(sendAnswer).toHaveBeenCalledOnce();
    expect(sendAnswer).toHaveBeenCalledWith(expect.objectContaining({ answer: "switch", offerId: "second" }));
  });

  it("does not steal focus from another surface or lose focus on final expiry", () => {
    const outside = document.createElement("button");
    root.appendChild(outside);
    outside.focus();
    panel.handleRing({ ...ring(1), remainingMs: 500 });
    expect(document.activeElement).toBe(outside);
    by(".call-btn-reject").focus();
    vi.advanceTimersByTime(501);
    expect(document.activeElement?.getAttribute("role")).toBe("status");
    expect(by(".call-btn-accept")).toBeNull();
    expect(sendAnswer).not.toHaveBeenCalled();
  });

  it("updates the invitation count without replacing another caller's focused choice", () => {
    const counts = () => Array.from(root.querySelectorAll(".call-invite-count"), span => span.textContent);
    panel.handleRing(ring(1));
    const original = by(".call-btn-reject");
    original.focus();
    expect(counts()).toEqual([""]);
    for (let i = 2; i <= 4; i++) {
      panel.handleRing(ring(i, "call-" + i, "offer-" + i));
      expect(counts()).toEqual(Array.from({ length: i }, (_, j) => j + 1 + " of " + i + " invitations"));
      expect(document.activeElement).toBe(original);
    }
    panel.handleEnded({ callId: "call-2", offerId: "offer-2", sequence: 5, reason: "cancelled" });
    expect(counts()).toEqual(["1 of 3 invitations", "2 of 3 invitations", "3 of 3 invitations"]);
    panel.handleEnded({ callId: "call-3", offerId: "offer-3", sequence: 6, reason: "cancelled" });
    panel.handleEnded({ callId: "call-4", offerId: "offer-4", sequence: 7, reason: "cancelled" });
    expect(counts()).toEqual([""]);
    expect(document.activeElement).toBe(original);
    expect(sendAnswer).not.toHaveBeenCalled();
  });

  it("shows the current audience, invalidates old controls and waits for an exact admission", async () => {
    panel.handleRing(ring(1));
    const old = by(".call-btn-accept");
    expect(old.textContent).toBe("Accept video");
    expect(by(".call-btn-reject").textContent).toBe("Reject");
    expect(by(".call-ring-title").textContent).toContain("Morgan");
    panel.handleState({ ...state(2, "unexpected"), callId: "incoming", participants: [], pending: state(1, "me").participants });
    expect(panel.snapshot().current).toBeNull();
    panel.handleRing({ ...ring(3), rosterRevision: 2, participants: [
      ...ring(1).participants, { sessionId: "second", name: "Sam" }, { sessionId: "third", name: "Jo" },
    ] });
    expect(by(".call-ring-audience").textContent).toContain("3 in call");
    expect(by(".call-ring-sub").textContent).toBe("Morgan, Sam, Jo");
    expect(startRingtone).toHaveBeenCalledOnce();
    expect(notifications).toHaveLength(1);
    old.click();
    expect(sendAnswer).not.toHaveBeenCalled();
    const fresh = by(".call-btn-accept");
    fresh.click(); fresh.click();
    expect(sendAnswer.mock.calls).toEqual([[{
      answer: "accept", callId: "incoming", offerId: "first", rosterRevision: 2, kind: "video",
      pageGeneration: 1, operationId: 1, expected: null,
    }]]);
    expect(by(".call-ring").getAttribute("aria-busy")).toBe("true");
    panel.handleDecision({ pageGeneration: 1, operationId: 8, outcome: "rejected" });
    expect(by(".call-btn-accept")).toBeNull();
    idle();
    panel.handleState({ ...state(4, "active", 1, "video"), callId: "incoming" });
    await settle();
    expect(media.capture).toHaveBeenCalledOnce();
    expect(by(".call-tiles.is-1on1")).not.toBeNull();
    expect(by(".call-tile-self")).not.toBeNull();
    expect(by(".call-ring")).toBeNull();
    expect(notifications[0].close).toHaveBeenCalledOnce();
    expect(notices()).toEqual([]);
    panel.handleState({ ...state(5, "active", 1, "video"), callId: "incoming", participants: [
      ...state(4, "active").participants, { sessionId: "third", membership: "m3", name: "Jo" },
    ] });
    expect(by(".call-tiles.is-group")).not.toBeNull();
    expect(media.capture).toHaveBeenCalledOnce();
    panel.handleEnded({ callId: "incoming", sequence: 6, membership: "active", reason: "empty" });
    expect(by(".call-panel")).toBeNull();
  });

  it("dismisses the exact offer, keeps an unrelated toast and never removes a replacement from the same caller", () => {
    toasts.show("Office announcement", "broadcast");
    panel.handleRing({ ...ring(1), remainingMs: 200 });
    panel.handleRing({ ...ring(2, "other", "second"), fromName: "Rue", kind: "audio" });
    expect(root.querySelectorAll(".call-ring")).toHaveLength(2);
    expect(startRingtone).toHaveBeenCalledOnce();
    panel.handleEnded({ callId: "incoming", offerId: "first", reason: "cancelled", sequence: 3 });
    expect(notices()).toEqual(["Office announcement", "Rue is calling…", "Invitation from Morgan cancelled."]);
    expect(notifications[0].close).toHaveBeenCalledOnce();
    expect(notifications[1].close).not.toHaveBeenCalled();
    expect(stopRingtone).not.toHaveBeenCalled();
    panel.handleRing({ ...ring(4, "incoming", "fresh"), remainingMs: 1_000 });
    panel.handleEnded({ callId: "incoming", offerId: "first", sequence: 5, reason: "cancelled" });
    vi.advanceTimersByTime(201);
    expect(root.querySelectorAll(".call-ring")).toHaveLength(2);
    expect(notices()).toContain("Morgan is video calling…");
    vi.advanceTimersByTime(800);
    expect(notices()).not.toContain("Morgan is video calling…");
    expect(notices()).toContain("Invitation from Morgan expired.");
    expect(notices()).toContain("Rue is calling…");
    expect(notifications[2].close).toHaveBeenCalledOnce();
    expect(by(".call-ring-title").textContent).toContain("Rue");
    panel.destroy();
    expect(notifications[1].close).toHaveBeenCalledOnce();
    expect(notices()).not.toContain("Rue is calling…");
    expect(stopRingtone).toHaveBeenCalledOnce();
    idle();
  });

  it("makes Stay a single decline and preserves a healthy conversation across an unsuccessful Switch", async () => {
    start();
    await settle();
    const live = by(".call-panel");
    const pc = FakePeerConnection.instances[0];
    const signals = sendSignal.mock.calls.length;
    panel.handleRing(ring(2));
    panel.handleRing({ ...ring(3, "other", "second"), fromName: "Rue", kind: "audio" });
    expect(by(".call-btn-merge")).toBeNull();
    expect(by(".call-btn-accept")).toBeNull();
    expect(by(".call-btn-switch").textContent).toBe("Switch to video");
    expect(by(".call-ring-note").textContent).toContain("Your camera will stay off");
    expect(by(".call-btn-reject").textContent).toBe("Stay in current call");
    by(".call-btn-reject").click();
    const expected = { callId: "live", membership: "active", kind: "audio" };
    expect(sendAnswer).toHaveBeenCalledWith(expect.objectContaining({ answer: "reject", offerId: "first", expected }));
    expect(by(".call-btn-switch").disabled).toBe(true);
    panel.handleEnded({ callId: "incoming", offerId: "first", reason: "rejected", sequence: 4 });
    panel.handleDecision({ pageGeneration: 1, operationId: 2, outcome: "unchanged" });
    expect(notifications[0].close).toHaveBeenCalledOnce();
    expect(by(".call-btn-switch").textContent).toBe("Switch to voice");
    by(".call-btn-switch").click();
    expect(sendAnswer).toHaveBeenLastCalledWith(expect.objectContaining({ answer: "switch", offerId: "second", expected }));
    panel.handleDecision({ pageGeneration: 1, operationId: 3, outcome: "rejected" });
    await settle();
    expect(by(".call-btn-switch").disabled).toBe(false);
    expect(by(".call-panel")).toBe(live);
    expect(pc.close).not.toHaveBeenCalled();
    expect(sendLeave).not.toHaveBeenCalled();
    expect(sendSignal.mock.calls).toHaveLength(signals);
    expect(media.capture).toHaveBeenCalledOnce();
    expect(media.request).toHaveBeenCalledOnce();
  });

  it("reconciles before/during suspension and requires a fresh explicit choice after each pageshow", async () => {
    panel.handleRing(ring(1));
    const old = by(".call-btn-accept");
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    panel.handleRing(ring(2, "later", "second"));
    expect(by(".call-ring")).toBeNull();
    expect(notices()).toEqual([]);
    expect(notifications[0].close).toHaveBeenCalledOnce();
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(requestOffers.mock.calls).toEqual([[{ pageGeneration: 2 }]]);
    panel.handleOffers({ pageGeneration: 2, sequence: 3, offers: [ring(2, "later", "second")] });
    old.click();
    expect(sendAnswer).not.toHaveBeenCalled();
    by(".call-btn-accept").click();
    expect(sendAnswer).toHaveBeenCalledWith(expect.objectContaining({ offerId: "second", operationId: 1, pageGeneration: 2 }));
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    panel.handleOffers({ pageGeneration: 2, sequence: 3, offers: [ring(1)] });
    panel.handleState({ ...state(4, "missed", 1, "video"), callId: "later", pageGeneration: 2 });
    panel.handleOffers({ pageGeneration: 3, sequence: 5, offers: [], current: { callId: "later", membership: "missed" } });
    await settle();
    expect(sendLeave.mock.calls).toEqual([[{ callId: "later", membership: "missed" }]]);
    expect(by(".call-ring")).toBeNull();
    expect(sendAnswer).toHaveBeenCalledOnce();
    idle();
    panel.destroy();
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(requestOffers).toHaveBeenCalledTimes(2);
  });

  it("offers a bounded manual read after lost restore replies without trying any call action", () => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    vi.advanceTimersByTime(20_000);
    expect(requestOffers).toHaveBeenCalledTimes(3);
    const retry = by(".call-offer-retry");
    expect(retry.textContent).toMatch(/check invitations/i);
    retry.click();
    retry.click();
    expect(requestOffers).toHaveBeenCalledTimes(4);
    expect(requestOffers).toHaveBeenLastCalledWith({ pageGeneration: 2 });
    panel.handleOffers({ pageGeneration: 2, sequence: 4, offers: [ring(2)] });
    expect(by(".call-offer-retry")).toBeNull();
    expect(by(".call-btn-accept").disabled).toBe(false);
    vi.advanceTimersByTime(12_000);
    expect(requestOffers).toHaveBeenCalledTimes(4);
    expect(sendAnswer).not.toHaveBeenCalled();
    expect(sendInvite).not.toHaveBeenCalled();
    idle();
  });

  it.each(["cancel", "replace", "decline", "timeout", "destroy"])(
    "never revives a superseded offer or starts media on a late decision after %s", scenario => {
      panel.handleRing(ring(1));
      by(".call-btn-accept").click();
      if (scenario === "cancel") {
        panel.handleEnded({ callId: "incoming", reason: "cancelled", offerId: "first", sequence: 2 });
      }
      if (scenario === "replace") panel.handleRing({ ...ring(2, "incoming", "replacement"), fromName: "New caller" });
      if (scenario === "decline") {
        panel.handleDecision({ operationId: 1, pageGeneration: 1, outcome: "rejected" });
        by(".call-btn-reject").click();
        panel.handleEnded({ callId: "incoming", reason: "rejected", offerId: "first", sequence: 2 });
      }
      if (scenario === "timeout") vi.advanceTimersByTime(10_000);
      if (scenario === "destroy") panel.destroy();
      panel.handleDecision({ pageGeneration: 1, operationId: 1, outcome: "stale" });
      panel.handleState({ ...state(3, "late", 1, "video"), callId: "incoming" });
      if (scenario === "replace") {
        expect(by(".call-ring-title").textContent).toContain("New caller");
        by(".call-btn-accept").click();
        expect(sendAnswer).toHaveBeenLastCalledWith(expect.objectContaining({ offerId: "replacement", operationId: 2 }));
      } else if (scenario === "timeout") {
        expect(sendAnswer).toHaveBeenCalledOnce();
        expect(by(".call-btn-accept").disabled).toBe(false);
      } else expect(by(".call-ring")).toBeNull();
      idle();
    },
  );

  it.each(["cancel", "replace", "expire", "audience"])("retires a matching late operation after %s", scenario => {
    panel.handleRing({ ...ring(1), remainingMs: 1_000 });
    by(".call-btn-accept").click();
    if (scenario === "cancel") panel.handleEnded({ callId: "incoming", sequence: 2, reason: "cancelled", offerId: "first" });
    if (scenario === "replace") panel.handleRing(ring(2, "incoming", "second"));
    if (scenario === "expire") {
      vi.advanceTimersByTime(1_001);
      panel.handleEnded({ callId: "incoming", sequence: 2, reason: "cancelled", expired: true, offerId: "first" });
    }
    if (scenario === "audience") panel.handleRing({ ...ring(2), rosterRevision: 2 });
    panel.handleState({ ...state(3, "late", 1, "video"), callId: "incoming" });
    expect(sendLeave.mock.calls).toEqual([[{ callId: "incoming", membership: "late" }]]);
    expect(panel.snapshot().waiting).toBe(false);
    idle();
  });

  it.each([5, 100])("keeps an accepted Switch in flight when the final %i ms pass before delivery", async remaining => {
    start();
    await settle();
    const pc = FakePeerConnection.instances[0];
    panel.handleRing({ ...ring(2), remainingMs: remaining });
    by(".call-btn-switch").click();
    vi.advanceTimersByTime(remaining + 1);
    expect(by(".call-btn-switch")).toBeNull();
    expect(pc.close).not.toHaveBeenCalled();
    expect(media.capture).toHaveBeenCalledOnce();
    expect(notifications[0].close).toHaveBeenCalledOnce();
    panel.handleState({ ...state(3, "accepted", 2, "video"), callId: "incoming" });
    panel.handleEnded({ callId: "live", sequence: 4, membership: "active", reason: "left" });
    await settle();
    expect(panel.snapshot().current?.membership).toBe("accepted");
    expect(sendLeave).not.toHaveBeenCalled();
    expect(media.capture).toHaveBeenCalledTimes(2);
    expect(media.capture).toHaveBeenLastCalledWith(expect.objectContaining({ video: false }));
    expect(sendAnswer).toHaveBeenCalledOnce();
    expect(notices().some(t => t?.includes("expired"))).toBe(false);
  });

  it("retains consent for an idle Accept across a local countdown, without reviving its buttons", async () => {
    panel.handleRing({ ...ring(1), remainingMs: 5 });
    by(".call-btn-accept").click();
    vi.advanceTimersByTime(6);
    expect(by(".call-btn-accept")).toBeNull();
    idle();
    panel.handleState({ ...state(2, "accepted", 1, "video"), callId: "incoming" });
    await settle();
    expect(panel.snapshot().current?.membership).toBe("accepted");
    expect(sendLeave).not.toHaveBeenCalled();
    expect(media.capture).toHaveBeenCalledOnce();
    expect(sendAnswer).toHaveBeenCalledOnce();
  });

  it("keeps source media when the server confirms expiry after the local countdown", async () => {
    start();
    await settle();
    const pc = FakePeerConnection.instances[0];
    panel.handleRing({ ...ring(2), remainingMs: 5 });
    by(".call-btn-switch").click();
    vi.advanceTimersByTime(6);
    panel.handleEnded({ callId: "incoming", sequence: 3, reason: "cancelled", expired: true, offerId: "first" });
    panel.handleDecision({ pageGeneration: 1, operationId: 2, outcome: "rejected" });
    await settle();
    expect(panel.snapshot().current?.membership).toBe("active");
    expect(panel.snapshot().waiting).toBe(false);
    expect(media.capture).toHaveBeenCalledOnce();
    expect(pc.close).not.toHaveBeenCalled();
    expect(sendLeave).not.toHaveBeenCalled();
    expect(sendAnswer).toHaveBeenCalledOnce();
    expect(notices().filter(t => t?.includes("expired"))).toHaveLength(1);
  });

  it.each(["before", "after"])("keeps voice Switch camera-off and a mute made %s clicking, even if the source ends first", async order => {
    start();
    await settle();
    if (order === "before") by(".call-btn-mic").click();
    panel.handleRing(ring(2));
    by(".call-btn-switch").click();
    if (order === "after") by(".call-btn-mic").click();
    media.preferences.set("pixeloffice.mic.enabled", "true");
    media.preferences.set("pixeloffice.camera.enabled", "true");
    panel.handleEnded({ callId: "live", sequence: 3, membership: "active", reason: "left" });
    panel.handleState({ ...state(4, "accepted", 2, "video"), callId: "incoming" });
    await settle();
    expect(media.capture).toHaveBeenCalledTimes(2);
    expect(media.capture).toHaveBeenLastCalledWith(expect.objectContaining({ video: false }));
    expect(by(".call-btn-mic").textContent).toBe("Unmute");
    expect(sendLeave).not.toHaveBeenCalled();
  });

  it("retains a pending choice after retiring a missed admission without automatic retries", () => {
    panel.handleRing(ring(1));
    by(".call-btn-accept").click();
    const current = { callId: "old", membership: "unseen" };
    panel.handleDecision({ pageGeneration: 1, operationId: 1, outcome: "stale", current });
    expect(sendLeave.mock.calls).toEqual([[current]]);
    expect(sendAnswer).toHaveBeenCalledOnce();
    idle();
    panel.handleEnded({ ...current, reason: "left", sequence: 2 });
    by(".call-btn-accept").click();
    expect(sendAnswer).toHaveBeenLastCalledWith(expect.objectContaining({ offerId: "first", operationId: 2 }));
    panel.handleState({ ...state(3, "fresh", 2, "video"), callId: "incoming" });
    expect(panel.snapshot().current?.membership).toBe("fresh");
    expect(by(".call-ring")).toBeNull();
  });

  it("dismisses once, ignores old controls and never reopens from a late roster", () => {
    start();
    const leave = by(".call-btn-hangup");
    leave.click(); leave.click();
    panel.handleState(state(2, "active"));
    expect(by(".call-panel")).toBeNull();
    expect(sendLeave.mock.calls).toEqual([[{ callId: "live", membership: "active" }]]);
    panel.invite("peer", "audio", panel.snapshot());
    panel.handleState(state(3, "next", 2));
    panel.handleEnded({ callId: "live", sequence: 4, membership: "active", reason: "left" });
    leave.click();
    expect(panel.snapshot().current?.membership).toBe("next");
    expect(sendLeave).toHaveBeenCalledOnce();
    panel.destroy();
    panel.destroy();
    panel.handleState(state(5, "late"));
    expect(sendLeave).toHaveBeenCalledTimes(2);
    expect(panel.snapshot().current).toBeNull();
  });

  it("releases the seat on page suspension before pending device setup can begin", async () => {
    start();
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    await settle();
    expect(media.capture).not.toHaveBeenCalled();
    expect(sendLeave.mock.calls).toEqual([[{ callId: "live", membership: "active" }]]);
    expect(by(".call-panel")).toBeNull();
  });

  it("releases membership on denied permission without disclosing provider failures", async () => {
    media.capture.mockRejectedValueOnce(Object.assign(new Error("private detail"), { name: "NotAllowedError" }));
    start();
    await settle();
    expect(fetch).toHaveBeenCalledWith("https://office.example.test/api/livekit/config", expect.anything());
    expect(panel.snapshot().current).toBeNull();
    panel.handleState(state(2, "active"));
    expect(sendLeave.mock.calls).toEqual([[{ callId: "live", membership: "active" }]]);
    expect(notices()).toEqual(["Microphone or camera permission denied."]);
  });

  it("keeps Calendar invitations, connection messages and individual call notices independent", () => {
    toasts.show("Calendar connected", "meeting");
    toasts.showInvitation("Early meeting");
    panel.handleRing(ring(1));
    panel.handleRing({ ...ring(2, "other", "second"), fromName: "Rue", kind: "audio" });
    toasts.withdrawInvitation({ meetingId: "early", unconfirmed: true });
    expect(notices()).toEqual([
      "Calendar connected", "Morgan is video calling…", "Rue is calling…",
      "Calendar unavailable. We can’t confirm this meeting.",
    ]);
    panel.handleEnded({ callId: "incoming", offerId: "first", reason: "cancelled", sequence: 3 });
    expect(notices()).toContain("Rue is calling…");
    expect(notices()).toContain("Calendar unavailable. We can’t confirm this meeting.");
    expect(notices()).not.toContain("Morgan is video calling…");
    toasts.showInvitation("Confirmed meeting");
    toasts.clearInvitation();
    expect(notices()).toEqual(["Calendar connected", "Rue is calling…", "Invitation from Morgan cancelled."]);
    expect(root.querySelectorAll(".call-ring")).toHaveLength(1);
    panel.destroy();
    expect(notices()).toEqual(["Calendar connected", "Invitation from Morgan cancelled."]);
    idle();
  });

  it("never lets eviction, an obsolete call owner or expiry clear a newer invitation", () => {
    const retire = toasts.show("Old call");
    toasts.show("One");
    toasts.show("Two");
    toasts.show("Three");
    vi.advanceTimersByTime(1_000);
    toasts.showInvitation("Meeting");
    expect(notices()).toEqual(["One", "Two", "Three", "Meeting"]);
    retire();
    retire();
    vi.advanceTimersByTime(5_251);
    expect(notices()).toEqual(["Meeting"]);
    toasts.showInvitation("Fresh meeting");
    vi.advanceTimersByTime(1_000);
    expect(notices()).toEqual(["Fresh meeting"]);
    vi.advanceTimersByTime(5_250);
    expect(notices()).toEqual([]);
  });

  it("explains disabled profile actions and does not dispatch until a new choice is available", () => {
    vi.stubGlobal("CSS", { escape: (id: string) => id });
    const store = new Store("self");
    for (const id of ["self", "other", "bot"]) {
      store.upsertPlayer({
        sessionId: id, name: id, department: "Design", avatarId: "ruby", presence: "AVAILABLE", source: "SYSTEM",
        isNpc: id === "bot",
      } as PlayerSnapshot);
    }
    let shown = { ...panel.snapshot(), available: false };
    const onCall = vi.fn(), onWave = vi.fn();
    const profile = mountProfileCard(root, store, {
      onWave, isNpcHidden: () => false, callSnapshot: () => shown, onCall,
    });
    const buttons = () => Array.from(root.querySelectorAll<HTMLButtonElement>(".profile-call-btn"));
    const reason = () => root.querySelector<HTMLElement>(".profile-call-reason")!;
    try {
      profile.open("other");
      expect(buttons()).toHaveLength(2);
      expect(reason().hidden).toBe(false);
      expect(reason().textContent).toMatch(/session.*support calls/i);
      expect(reason().id).toBeTruthy();
      for (const control of buttons()) {
        expect(control.disabled).toBe(true);
        expect(control.getAttribute("aria-describedby")).toBe(reason().id);
        control.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      }
      expect(by(".profile-card").hidden).toBe(false);
      expect(by(".profile-wave-btn:not(.profile-call-btn)").disabled).toBe(false);
      const old = buttons()[0];
      shown = { ...shown, available: true, waiting: true };
      profile.render();
      expect(reason().textContent).toMatch(/waiting/i);
      expect(buttons().every(b => b.disabled)).toBe(true);
      buttons()[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(onCall).not.toHaveBeenCalled();
      for (const id of ["self", "bot"]) {
        profile.open(id);
        expect(reason().hidden).toBe(true);
        expect(reason().textContent).toBe("");
        expect(by(".profile-call-btns").hidden).toBe(true);
      }
      profile.open("other");
      expect(reason().hidden).toBe(false);
      shown = panel.snapshot();
      profile.render();
      expect(reason().hidden).toBe(true);
      expect(reason().textContent).toBe("");
      expect(buttons().every(b => !b.disabled && !b.hasAttribute("aria-describedby"))).toBe(true);
      old.dispatchEvent(new MouseEvent("click"));
      buttons()[0].focus();
      shown = { ...shown, waiting: true };
      profile.render();
      expect(document.activeElement).toBe(by(".profile-name"));
      shown = panel.snapshot();
      profile.render();
      expect(document.activeElement).toBe(by(".profile-name"));
      buttons()[1].click();
      expect(onCall.mock.calls).toEqual([["other", "video", shown]]);
      expect(onWave).not.toHaveBeenCalled();
      idle();
    } finally { profile.destroy(); }
  });

  it("keeps a live dock and invitation usable through a pending game leave and its acknowledgement", async () => {
    start("video");
    await settle();
    const modal = panel.gameForeground;
    // Only emulate the dialog API. Native tab order and hit testing run in the browser.
    modal.showModal = () => {
      modal.open = true;
      by(".game-leave-btn").focus();
    };
    modal.close = () => { modal.open = false; };
    const gameLeave = vi.fn(), input = vi.fn();
    const overlay = mountGameOverlay(root, new Store("self"), {
      gameForeground: modal, onLeaveGame: gameLeave, onGameInput: input,
    } as unknown as HudCallbacks);
    const mic = by(".call-btn-mic"), camera = by(".call-btn-cam"), leave = by(".call-btn-hangup");
    const preview = root.querySelector(".call-tile-self video");
    const capture = media.capture.mock.calls.length;
    const cancel = () => modal.dispatchEvent(new Event("cancel", { cancelable: true }));
    try {
      const player1 = { sessionId: "self", name: "You", avatarId: "ruby" };
      const player2 = { sessionId: "peer", name: "Robin", avatarId: "sapphire" };
      const game = { id: "table", type: "tic-tac-toe", player1, player2,
        score1: 0, score2: 0, winnerSessionId: null } as const;
      overlay.render({ ...game, status: "waiting", player2: null, state: null, turnId: 1 });
      expect(modal.open).toBe(true);
      expect(modal.contains(mic)).toBe(true);
      expect(modal.contains(preview)).toBe(true);
      expect(media.capture).toHaveBeenCalledTimes(capture);
      panel.handleRing(ring(2));
      const stay = by(".call-btn-reject"), change = by(".call-btn-switch");
      expect(modal.contains(change)).toBe(true);
      expect(document.activeElement).toBe(by(".game-leave-btn"));
      overlay.render({ ...game, status: "playing", turnId: 2, state: { board: Array(9).fill(""), turn: "self" } });
      mic.focus();
      expect(cancel()).toBe(false);
      expect(gameLeave).not.toHaveBeenCalled();
      mic.click();
      expect(mic.textContent).toBe("Unmute");
      by(".game-leave-btn").click();
      expect(gameLeave.mock.calls).toEqual([["table"]]);
      expect(by(".game-leave-btn").getAttribute("aria-disabled")).toBe("true");
      expect(modal.open).toBe(true);
      expect(document.activeElement).toBe(mic);
      stay.focus();
      stay.click();
      expect(sendAnswer).toHaveBeenCalledOnce();
      expect(sendAnswer).toHaveBeenCalledWith(expect.objectContaining({ answer: "reject", callId: "incoming" }));
      expect(gameLeave).toHaveBeenCalledOnce();
      expect(input).not.toHaveBeenCalled();
      expect(sendLeave).not.toHaveBeenCalled();
      expect(by(".call-btn-cam")).toBe(camera);
      expect(by(".call-btn-hangup")).toBe(leave);
      expect(root.querySelector(".call-tile-self video")).toBe(preview);
      camera.focus();
      overlay.destroy();
      expect(modal.open).toBe(false);
      expect(document.activeElement).toBe(camera);
      expect(by(".call-btn-mic")).toBe(mic);
      expect(modal.getAttribute("role")).toBe("none");
      expect(panel.snapshot().current?.callId).toBe("live");
    } finally {
      overlay.destroy();
    }
  });

  it("retains the real controls and tiles across roster and media updates for one admitted seat", async () => {
    start("video");
    await settle();
    const leave = by(".call-btn-hangup");
    const mic = by(".call-btn-mic");
    const self = by(".call-tile-self video");
    const peer = by(".call-tile:not(.call-tile-self) video");
    mic.focus();
    const next = state(2, "active", 1, "video");
    next.participants.push({ sessionId: "new", name: "Avery", membership: "seat" });
    panel.handleState(next);
    expect(by(".call-btn-mic") === mic).toBe(true);
    expect(document.activeElement === mic).toBe(true);
    expect(by(".call-btn-hangup")).toBe(leave);
    expect(by(".call-tile-self video")).toBe(self);
    expect(by(".call-tile:not(.call-tile-self) video")).toBe(peer);
    const attempts = media.capture.mock.calls.length;
    mic.click();
    expect(by(".call-btn-mic")).toBe(mic);
    expect(mic.textContent).toBe("Unmute");
    panel.handleState(state(3, "active", 1, "video"));
    expect(media.capture).toHaveBeenCalledTimes(attempts);
    expect(root.querySelectorAll(".call-tile:not(.call-tile-self)")).toHaveLength(1);
    leave.click();
    expect(sendLeave).toHaveBeenCalledWith({ callId: "live", membership: "active" });
    expect(sendLeave).toHaveBeenCalledOnce();
    expect(root.querySelectorAll(".call-tile")).toHaveLength(0);
  });

  it.each(["answer", "separate", "expire", "refresh"])("keeps a same-name group caller distinct in Profile on %s", decision => {
    vi.stubGlobal("CSS", { escape: (id: string) => id });
    vi.useFakeTimers();
    const store = new Store("self");
    for (const id of ["caller", "other"]) {
      store.upsertPlayer({
        sessionId: id, name: "Morgan", department: "Design", avatarId: "ruby", presence: "AVAILABLE", source: "SYSTEM",
      } as PlayerSnapshot);
    }
    const profile = mountProfileCard(panel.surface, store, {
      onWave: vi.fn(), isNpcHidden: () => false, callSnapshot: panel.snapshot, onCall: panel.invite,
      watchIncoming: panel.watchIncoming,
    });
    const unsubscribe = panel.subscribe(() => profile.render());
    try {
      profile.open("other");
      const unrelated = by(".profile-call-btn");
      unrelated.focus();
      panel.handleRing({ ...ring(1), remainingMs: 500, participants: [
        { sessionId: "caller", name: "Morgan" }, { sessionId: "other", name: "Morgan" },
      ] });
      expect(document.activeElement).toBe(unrelated);
      expect(by(".profile-incoming").hidden).toBe(true);
      const accept = by(".call-btn-accept");
      profile.open("caller");
      const separate = by(".profile-call-btn");
      expect(separate.textContent).toBe("Start separate voice call");
      expect(by(".call-btn-accept")).toBe(accept);
      expect(sendAnswer).not.toHaveBeenCalled();
      expect(sendInvite).not.toHaveBeenCalled();
      if (decision === "refresh") {
        // A roster refresh changes the panel's specific offer but leaves
        // the profile's sender, kind and separate-call intent unchanged.
        separate.focus();
        panel.handleRing({ ...ring(2), rosterRevision: 2 });
        expect(by(".profile-call-btn")).toBe(separate);
        expect(document.activeElement).toBe(separate);
        for (const key of ["Enter", " "]) {
          const repeat = new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true });
          separate.dispatchEvent(repeat);
          expect(repeat.defaultPrevented).toBe(true);
        }
        panel.handleRing({ ...ring(3, "incoming", "second"), kind: "audio" });
        expect(by(".profile-incoming").textContent).toContain("Incoming voice call");
        expect(document.activeElement).toBe(by(".profile-incoming"));
        separate.click();
        expect(sendInvite).not.toHaveBeenCalled();
        expect(sendAnswer).not.toHaveBeenCalled();
      } else if (decision === "answer") {
        accept.click();
        expect(sendAnswer).toHaveBeenCalledOnce();
        expect(sendAnswer).toHaveBeenCalledWith(expect.objectContaining({ callId: "incoming", offerId: "first", answer: "accept" }));
        expect(sendInvite).not.toHaveBeenCalled();
      } else if (decision === "separate") {
        separate.click();
        expect(sendInvite).toHaveBeenCalledOnce();
        expect(sendInvite).toHaveBeenCalledWith(expect.objectContaining({ to: "caller", kind: "audio", intent: "start" }));
        expect(sendAnswer).not.toHaveBeenCalled();
      } else {
        separate.focus();
        vi.advanceTimersByTime(501);
        expect(document.activeElement).toBe(by(".profile-name"));
        expect(by(".profile-incoming").hidden).toBe(true);
        expect(by(".profile-call-btn").textContent).toBe("Voice");
        separate.click();
        accept.click();
        expect(sendInvite).not.toHaveBeenCalled();
        expect(sendAnswer).not.toHaveBeenCalled();
      }
      expect(sendLeave).not.toHaveBeenCalled();
      idle();
    } finally {
      unsubscribe();
      profile.destroy();
      vi.useRealTimers();
    }
  });

  it("follows the mesh's exact stream and retires its video listeners when a seat is replaced", async () => {
    media.preferences.set("pixeloffice.camera.enabled", "false");
    start("video");
    await settle();
    const peer = () => by(".call-tile:not(.call-tile-self) .call-video-fallback");
    const video = root.querySelector("video")!;
    const old = FakePeerConnection.instances[0], track = old.ontrack!;
    const receive = (item: FakeTrack) => track.call(old as unknown as RTCPeerConnection,
      { track: item } as unknown as RTCTrackEvent);
    const calls = [media.capture, media.request, sendInvite, sendAnswer, sendSignal, sendLeave];
    const counts = calls.map(fn => fn.mock.calls.length);
    receive(new FakeTrack());
    expect(peer().textContent).toBe("No video");
    const source = video.srcObject;
    const incoming = new FakeTrack("video");
    incoming.muted = true;
    receive(incoming);
    expect(peer().textContent).toBe("No video");
    incoming.muted = false;
    incoming.onunmute!();
    expect(peer().textContent).toBe("Waiting for video");
    expect(video.srcObject).toBe(source);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2); // Preview and peer.
    expect(calls.map(fn => fn.mock.calls.length)).toEqual(counts);
    const next = state(2, "active", 1, "video");
    next.participants[1].membership = "new-seat";
    panel.handleState(next);
    expect(old.close).toHaveBeenCalledOnce();
    expect(video.srcObject).toBeNull();
    expect(video.isConnected).toBe(false);
    incoming.end();
    receive(new FakeTrack());
    expect(peer().textContent).toBe("Waiting for media");
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);
    expect(media.capture).toHaveBeenCalledOnce();
    expect(sendLeave).not.toHaveBeenCalled();
  });

  it("keeps the preview truthful while the user cancels a delayed local camera", async () => {
    media.preferences.set("pixeloffice.camera.enabled", "false");
    start("video");
    await settle();
    const camera = by(".call-btn-cam"), label = by(".call-tile-self .call-video-fallback");
    const gate = delayed<void>(), acquire = media.capture.getMockImplementation()!;
    media.capture.mockImplementationOnce(async constraints => { await gate.promise; return acquire(constraints); });
    expect(label.textContent).toBe("Camera off");
    camera.focus();
    camera.click();
    expect(label.textContent).toBe("Starting camera");
    expect(camera.textContent).toBe("Cancel video");
    camera.click();
    expect(label.textContent).toBe("Camera off");
    gate.resolve();
    await settle();
    expect(document.activeElement).toBe(camera);
    expect(label.textContent).toBe("Camera off");
    expect(media.capture).toHaveBeenCalledTimes(2);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
    expect(sendLeave).not.toHaveBeenCalled();
  });

  it("invalidates profile actions on target changes and binds Add to the actual active kind", () => {
    vi.stubGlobal("CSS", { escape: (id: string) => id });
    const store = new Store("self");
    for (const id of ["first", "second"]) {
      store.upsertPlayer({
        sessionId: id, name: id, department: "Design", avatarId: "ruby", presence: "AVAILABLE", source: "SYSTEM",
      } as PlayerSnapshot);
    }
    const profile = mountProfileCard(panel.surface, store, {
      onWave: vi.fn(), isNpcHidden: () => false, callSnapshot: panel.snapshot, onCall: panel.invite,
    });
    const unsubscribe = panel.subscribe(() => profile.render());
    profile.open("first");
    const target = by(".profile-call-btn");
    profile.open("second");
    const idleButton = by(".profile-call-btn");
    target.click();
    expect(sendInvite).not.toHaveBeenCalled();
    start("audio");
    idleButton.click();
    expect(sendInvite).toHaveBeenCalledOnce();
    const active = root.querySelectorAll<HTMLButtonElement>(".profile-call-btn");
    expect(active).toHaveLength(1);
    expect(active[0].textContent).toContain("Invite to voice call");
    active[0].click();
    expect(sendInvite).toHaveBeenLastCalledWith({
      to: "second", intent: "invite", kind: "audio", pageGeneration: 1, operationId: 2,
      expected: { callId: "live", kind: "audio", membership: "active" },
    });
    const leave = by(".call-btn-hangup");
    expect(by(".profile-name").closest('[role="dialog"]') === panel.surface).toBe(true);
    expect(leave.closest('[aria-modal="true"]') === panel.surface).toBe(true);
    expect(panel.surface.getAttribute("aria-label")).toContain("second");
    leave.focus();
    leave.click();
    expect(document.activeElement === by(".profile-name")).toBe(true);
    by(".profile-name").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(by(".profile-card").hidden).toBe(true);
    expect(panel.surface.hasAttribute("aria-modal")).toBe(false);
    expect(panel.surface.hasAttribute("role")).toBe(false);
    unsubscribe();
    profile.destroy();
  });
});
