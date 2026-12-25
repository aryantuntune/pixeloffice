import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mountCallPanel } from "./call-panel";
import type { CallRingS2C, CallStateS2C, CallEndedS2C } from "@pixeloffice/shared";

class MockElement {
  tagName: string;
  className = "";
  textContent = "";
  children: MockElement[] = [];
  private _innerHTML = "";
  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(val: string) {
    this._innerHTML = val;
    if (val === "") {
      this.children = [];
    }
  }
  classList = {
    contains: (cls: string) => this.className.split(" ").includes(cls),
    add: (cls: string) => {
      const set = new Set(this.className.split(" ").filter(Boolean));
      set.add(cls);
      this.className = Array.from(set).join(" ");
    },
    remove: (cls: string) => {
      const set = new Set(this.className.split(" ").filter(Boolean));
      set.delete(cls);
      this.className = Array.from(set).join(" ");
    },
  };
  attributes: Record<string, string> = {};
  eventListeners: Record<string, Array<(e: unknown) => void>> = {};

  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
  }

  appendChild<T extends MockElement>(child: T): T {
    this.children.push(child);
    return child;
  }

  append(...nodes: (MockElement | string)[]): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        const textNode = new MockElement("span");
        textNode.textContent = node;
        this.children.push(textNode);
      } else {
        this.children.push(node);
      }
    }
  }

  remove(): void {
    // noop in mock
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  addEventListener(event: string, handler: (e: unknown) => void): void {
    if (!this.eventListeners[event]) this.eventListeners[event] = [];
    this.eventListeners[event].push(handler);
  }

  querySelector(selector: string): MockElement | null {
    if (selector.startsWith(".")) {
      const targetClass = selector.slice(1);
      for (const child of this.children) {
        if (child.classList.contains(targetClass)) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
    }
    return null;
  }
}

describe("CallPanel", () => {
  let root: MockElement;
  const sendInvite = vi.fn();
  const sendAnswer = vi.fn();
  const sendLeave = vi.fn();
  const sendSignal = vi.fn();
  const toast = vi.fn();

  beforeEach(() => {
    root = new MockElement("div");
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockElement(tag),
      body: new MockElement("body"),
    });
    vi.stubGlobal("MediaStream", class {
      getTracks() { return []; }
      getAudioTracks() { return []; }
      getVideoTracks() { return []; }
    });
    vi.stubGlobal("RTCPeerConnection", class {
      connectionState = "new";
      close = vi.fn();
      addTrack = vi.fn();
      createOffer = vi.fn(async () => ({ type: "offer", sdp: "offer" }));
      createAnswer = vi.fn(async () => ({ type: "answer", sdp: "answer" }));
      setLocalDescription = vi.fn(async () => {});
      setRemoteDescription = vi.fn(async () => {});
      addIceCandidate = vi.fn(async () => {});
    });
    vi.stubGlobal("navigator", {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [],
          getAudioTracks: () => [],
          getVideoTracks: () => [],
        })),
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ enabled: false }) })));
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows Accept and Reject buttons when receiving a ring", () => {
    const handle = mountCallPanel(root as unknown as HTMLElement, {
      getSelfId: () => "self-123",
      sendInvite,
      sendAnswer,
      sendLeave,
      sendSignal,
      toast,
    });

    const ringPayload: CallRingS2C = {
      callId: "call-1",
      from: "caller-456",
      fromName: "Alice",
      kind: "video",
      participants: [{ sessionId: "caller-456", name: "Alice" }],
    };

    handle.handleRing(ringPayload);

    const ringCard = root.querySelector(".call-ring");
    expect(ringCard).not.toBeNull();

    const acceptBtn = root.querySelector(".call-btn-accept");
    const rejectBtn = root.querySelector(".call-btn-reject");
    expect(acceptBtn).not.toBeNull();
    expect(rejectBtn).not.toBeNull();

    handle.destroy();
  });

  it("does NOT auto-accept or dismiss ring when receiving a pending CALL_STATE", () => {
    const handle = mountCallPanel(root as unknown as HTMLElement, {
      getSelfId: () => "self-123",
      sendInvite,
      sendAnswer,
      sendLeave,
      sendSignal,
      toast,
    });

    const ringPayload: CallRingS2C = {
      callId: "call-1",
      from: "caller-456",
      fromName: "Alice",
      kind: "video",
      participants: [{ sessionId: "caller-456", name: "Alice" }],
    };

    handle.handleRing(ringPayload);

    // Caller receives CALL_STATE, callee also gets it with self in pending
    const pendingStatePayload: CallStateS2C = {
      callId: "call-1",
      kind: "video",
      participants: [{ sessionId: "caller-456", name: "Alice" }],
      pending: [{ sessionId: "self-123", name: "Bob" }],
    };

    handle.handleState(pendingStatePayload);

    // Ring card MUST stay visible on callee
    const ringCard = root.querySelector(".call-ring");
    expect(ringCard).not.toBeNull();
    expect(handle.isInCall()).toBe(false);

    handle.destroy();
  });

  it("activates call panel with is-1on1 layout when user is in participants", () => {
    const handle = mountCallPanel(root as unknown as HTMLElement, {
      getSelfId: () => "self-123",
      sendInvite,
      sendAnswer,
      sendLeave,
      sendSignal,
      toast,
    });

    const activeStatePayload: CallStateS2C = {
      callId: "call-1",
      kind: "video",
      participants: [
        { sessionId: "caller-456", name: "Alice" },
        { sessionId: "self-123", name: "Bob" },
      ],
      pending: [],
    };

    handle.handleState(activeStatePayload);

    expect(handle.isInCall()).toBe(true);
    const panel = root.querySelector(".call-panel");
    expect(panel).not.toBeNull();

    const tiles = root.querySelector(".call-tiles");
    expect(tiles?.classList.contains("is-1on1")).toBe(true);
    expect(tiles?.querySelector(".call-tile-self")).not.toBeNull();

    handle.destroy();
  });

  it("renders group call layout with remote grid and floating self-view PiP", () => {
    const handle = mountCallPanel(root as unknown as HTMLElement, {
      getSelfId: () => "self-123",
      sendInvite,
      sendAnswer,
      sendLeave,
      sendSignal,
      toast,
    });

    const groupStatePayload: CallStateS2C = {
      callId: "call-group",
      kind: "video",
      participants: [
        { sessionId: "caller-456", name: "Alice" },
        { sessionId: "user-789", name: "Charlie" },
        { sessionId: "self-123", name: "Bob" },
      ],
      pending: [],
    };

    handle.handleState(groupStatePayload);

    expect(handle.isInCall()).toBe(true);
    const tiles = root.querySelector(".call-tiles");
    expect(tiles?.classList.contains("is-group")).toBe(true);
    expect(tiles?.querySelector(".call-tile-self")).not.toBeNull();

    handle.destroy();
  });

  it("cleans up when call ends", () => {
    const handle = mountCallPanel(root as unknown as HTMLElement, {
      getSelfId: () => "self-123",
      sendInvite,
      sendAnswer,
      sendLeave,
      sendSignal,
      toast,
    });

    handle.handleState({
      callId: "call-1",
      kind: "video",
      participants: [
        { sessionId: "caller-456", name: "Alice" },
        { sessionId: "self-123", name: "Bob" },
      ],
      pending: [],
    });

    expect(handle.isInCall()).toBe(true);

    const endedPayload: CallEndedS2C = {
      callId: "call-1",
      reason: "left",
    };
    handle.handleEnded(endedPayload);

    expect(handle.isInCall()).toBe(false);
    expect(root.querySelector(".call-panel")).toBeNull();

    handle.destroy();
  });

  const admitted = (sequence: number, membership: string): CallStateS2C => ({
    callId: "same", sequence, kind: "audio", pending: [],
    participants: [{ sessionId: "self", membership, name: "You" }],
  });
  const mount = () => mountCallPanel(root as unknown as HTMLElement, {
    getSelfId: () => "self", sendInvite, sendAnswer, sendLeave, sendSignal, toast,
    fetchBase: "https://office.example.test",
  });

  const incoming = { callId: "same", from: "other", fromName: "New caller", kind: "audio", participants: [] } as const;
  const stale = {
    pageGeneration: 1, operationId: 1, outcome: "stale", current: { callId: "old", membership: "missed" },
    retry: { callId: "same", from: "other", kind: "audio" },
  } as const;

  function pendingRing() {
    const lifecycle = new EventTarget();
    vi.stubGlobal("addEventListener", lifecycle.addEventListener.bind(lifecycle));
    vi.stubGlobal("removeEventListener", lifecycle.removeEventListener.bind(lifecycle));
    const panel = mount();
    lifecycle.dispatchEvent(new Event("pagehide"));
    lifecycle.dispatchEvent(new Event("pageshow"));
    panel.handleRing({ ...incoming, participants: [] });
    const press = root.querySelector(".call-btn-accept")!.eventListeners.click[0];
    press({ preventDefault() {} });
    press({ preventDefault() {} });
    expect(sendAnswer).toHaveBeenCalledOnce();
    expect(root.querySelector(".call-btn-accept")).toBeNull();
    expect(root.querySelector(".call-ring")?.attributes["aria-busy"]).toBe("true");
    expect(root.querySelector(".call-btn-pending")).toMatchObject({ disabled: true });
    return panel;
  }

  it("keeps the invitation pending until the exact decision and requires a new click after retiring a missed seat", () => {
    const panel = pendingRing();
    panel.handleDecision({ ...stale, operationId: 7 });
    expect(root.querySelector(".call-btn-accept")).toBeNull();
    panel.handleDecision(stale);
    expect(sendLeave.mock.calls).toEqual([[stale.current]]);
    expect(sendAnswer).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    panel.handleEnded({ ...stale.current, reason: "left", sequence: 1 });
    root.querySelector(".call-btn-accept")!.eventListeners.click[0]({ preventDefault() {} });
    expect(sendAnswer).toHaveBeenLastCalledWith({
      callId: "same", answer: "accept", pageGeneration: 1, operationId: 2, expected: null,
    });
    panel.handleDecision(stale);
    expect(root.querySelector(".call-btn-pending")).not.toBeNull();
    panel.handleState({ ...admitted(2, "fresh"), pageGeneration: 1, operationId: 2 });
    expect(panel.isInCall()).toBe(true);
    expect(root.querySelector(".call-ring")).toBeNull();
    panel.destroy();
  });

  it.each(["cancel", "replace", "decline", "different sponsor", "different media", "destroy"])(
    "never revives a superseded invitation or starts capture on a late decision (%s)", scenario => {
      const panel = pendingRing();
      if (scenario === "cancel") panel.handleEnded({ callId: "same", reason: "cancelled", sequence: 1 });
      if (scenario === "replace") panel.handleRing({ ...incoming, callId: "another", fromName: "Replacement", participants: [] });
      if (scenario === "decline") panel.handleDecision({ pageGeneration: 1, operationId: 1, outcome: "rejected" });
      if (scenario === "different sponsor") panel.handleDecision({ ...stale, retry: { ...stale.retry, from: "different" } });
      if (scenario === "different media") panel.handleDecision({ ...stale, retry: { ...stale.retry, kind: "video" } });
      if (scenario === "destroy") {
        panel.destroy();
      }
      panel.handleDecision(stale);
      if (scenario === "replace") {
        expect(root.querySelector(".call-ring-title")?.textContent).toContain("Replacement");
        root.querySelector(".call-btn-accept")!.eventListeners.click[0]({ preventDefault() {} });
        expect(sendAnswer).toHaveBeenLastCalledWith(expect.objectContaining({ callId: "another", operationId: 2 }));
      } else if (scenario !== "destroy") {
        expect(root.querySelector(".call-ring")).toBeNull();
      }
      expect(fetch).not.toHaveBeenCalled();
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
      panel.destroy();
    },
  );

  it("allows an explicit retry after timeout and retires a late first admission", () => {
    vi.useFakeTimers();
    const panel = pendingRing();
    try {
      vi.advanceTimersByTime(10_000);
      expect(sendAnswer).toHaveBeenCalledOnce();
      expect(root.querySelector(".call-btn-accept")).not.toBeNull();
      panel.handleState({ ...admitted(1, "expired"), pageGeneration: 1, operationId: 1 });
      expect(sendLeave).toHaveBeenCalledWith({ callId: "same", membership: "expired" });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      panel.destroy();
      vi.useRealTimers();
    }
  });

  it.each([true, false])("cannot start capture after pagehide before admission (restored first %s)", async restored => {
    const lifecycle = new EventTarget();
    vi.stubGlobal("addEventListener", lifecycle.addEventListener.bind(lifecycle));
    vi.stubGlobal("removeEventListener", lifecycle.removeEventListener.bind(lifecycle));
    const panel = mount();
    const invite: CallRingS2C = {
      callId: "same", from: "other", fromName: "Caller", kind: "audio", participants: [],
    };
    const accept = () => root.querySelector(".call-btn-accept")!.eventListeners.click[0]({ preventDefault() {} });
    panel.handleRing(invite);
    accept();
    expect(sendAnswer).toHaveBeenCalledWith({ callId: "same", answer: "accept" });
    lifecycle.dispatchEvent(new Event("pagehide"));
    panel.handleRing(invite);
    expect(root.querySelector(".call-btn-accept")).toBeNull();
    if (restored) lifecycle.dispatchEvent(new Event("pageshow"));
    panel.handleState(admitted(1, "prior"));
    if (!restored) lifecycle.dispatchEvent(new Event("pageshow"));
    panel.handleState(admitted(2, "prior"));
    expect(panel.isInCall()).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(sendLeave.mock.calls).toEqual([[{ callId: "same", membership: "prior" }]]);
    panel.handleRing(invite);
    accept();
    expect(sendAnswer).toHaveBeenLastCalledWith({ callId: "same", answer: "accept", pageGeneration: 1, operationId: 1, expected: null });
    panel.handleState({ ...admitted(3, "restored"), pageGeneration: 1, operationId: 1 });
    expect(panel.isInCall()).toBe(true);
    lifecycle.dispatchEvent(new Event("pagehide"));
    lifecycle.dispatchEvent(new Event("pageshow"));
    await Promise.resolve();
    await Promise.resolve();
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(sendLeave).toHaveBeenCalledTimes(2);
    expect(panel.isInCall()).toBe(false);
    panel.destroy();
  });

  it("dismisses once, ignores old controls and does not let a delayed roster reopen the panel", () => {
    const panel = mount();
    panel.handleState(admitted(1, "old"));
    const leave = root.querySelector(".call-btn-hangup")!.eventListeners.click[0];
    leave({ preventDefault() {} });
    leave({ preventDefault() {} });
    panel.handleState(admitted(2, "old"));
    expect(panel.isInCall()).toBe(false);
    expect(root.querySelector(".call-panel")).toBeNull();
    expect(sendLeave.mock.calls).toEqual([[{ callId: "same", membership: "old" }]]);
    panel.handleState(admitted(3, "next"));
    panel.handleEnded({ callId: "same", sequence: 4, membership: "old", reason: "left" });
    leave({ preventDefault() {} });
    expect(panel.isInCall()).toBe(true);
    expect(sendLeave).toHaveBeenCalledOnce();
    panel.destroy();
    panel.destroy();
    panel.handleState(admitted(5, "late"));
    expect(sendLeave).toHaveBeenCalledTimes(2);
    expect(panel.isInCall()).toBe(false);
  });

  it("releases the server membership when permission is denied and never displays raw provider failures", async () => {
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
      Object.assign(new Error("private detail"), { name: "NotAllowedError" }),
    );
    const panel = mount();
    panel.handleState(admitted(1, "m"));
    expect(fetch).toHaveBeenCalledWith("https://office.example.test/api/livekit/config", expect.anything());
    await vi.waitFor(() => expect(panel.isInCall()).toBe(false));
    panel.handleState(admitted(2, "m"));
    expect(sendLeave.mock.calls).toEqual([[{ callId: "same", membership: "m" }]]);
    expect(toast.mock.calls).toEqual([["Microphone or camera permission denied."]]);
    expect(root.querySelector(".call-panel")).toBeNull();
    panel.destroy();
  });
});
