// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeAccessibleName } from "dom-accessibility-api";
import type { CallStateS2C, RtcCallKind } from "@pixeloffice/shared";
import type { CallManagerEvents } from "../rtc/call-manager";
import { delayed } from "../rtc/media.fixture";
import { mountCallPanel, type CallPanelHandle } from "./call-panel";

const unexpected = vi.fn();
let events: CallManagerEvents;
const failed = new Set<string>();
vi.mock("../rtc/call-manager", () => ({
  CallManager: class {
    constructor(opts: { events: CallManagerEvents }) { events = opts.events; }
    failedPeer = (peer: string) => failed.has(peer);
    wantsMic = () => false;
    wantsCamera = () => false;
    isMicEnabled = () => false;
    isCamEnabled = () => false;
    setMicEnabled = unexpected;
    setCamEnabled = unexpected;
    join = unexpected;
    leave = unexpected;
    setPeers = unexpected;
  },
}));
vi.mock("../rtc/call-audio", () => ({
  startRingtone: vi.fn(), stopRingtone: vi.fn(), playJoinTone: vi.fn(), playLeaveTone: vi.fn(),
}));

const stream = (id: string) => ({ id }) as MediaStream;
const denied = new DOMException("private media details", "NotAllowedError");
const retry = () => document.querySelector<HTMLButtonElement>(".call-playback-retry");
const status = () => document.querySelector<HTMLElement>(".call-playback [role=status]")!;
const remote = () => document.querySelector<HTMLVideoElement>(".call-tile:not(.call-tile-self) video")!;
const play = vi.fn<() => Promise<void>>();
let panel: CallPanelHandle;

function state(sequence: number, kind: RtcCallKind = "audio", seat = "ours", operationId = 1): CallStateS2C {
  return {
    sequence, kind, callId: "call", operationId, pageGeneration: 1, pending: [],
    participants: [
      { sessionId: "me", membership: seat, name: "You" },
      { sessionId: "a", membership: "one", name: "Lee" },
    ],
  };
}

function start(call = state(1)) {
  panel.invite("a", call.kind, panel.snapshot());
  panel.handleState(call);
  unexpected.mockClear();
}

beforeEach(() => {
  vi.useFakeTimers();
  failed.clear();
  play.mockReset().mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(play);
  panel = mountCallPanel(document.body, {
    explicitCalls: true, getSelfId: () => "me",
    sendInvite: unexpected, sendAnswer: unexpected, sendLeave: unexpected, sendSignal: unexpected,
    sendJoin: unexpected, sendStart: unexpected, requestOffers: unexpected, toast: unexpected,
  });
});

afterEach(() => {
  panel.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("local playback recovery", () => {
  it.each(["audio", "video"] as const)("offers one explicit retry for a rejected %s stream", async kind => {
    start(state(1, kind));
    const video = remote(), call = panel.snapshot();
    const mic = document.querySelector<HTMLButtonElement>(".call-btn-mic")!;
    mic.focus();
    expect(retry()).toBeNull();
    play.mockRejectedValueOnce(denied);
    const first = stream("first");
    events.onRemoteStream("a", first);
    await Promise.resolve();
    expect(document.activeElement).toBe(mic);
    expect(video.srcObject).toBe(first);
    expect(video.muted).toBe(false);
    expect(play).toHaveBeenCalledOnce();
    const button = retry()!;
    expect(computeAccessibleName(button)).toBe("Retry playback for Lee");
    expect(status().textContent).toContain("Playback didn’t start");
    expect(status().getAttribute("aria-atomic")).toBe("true");
    expect(document.body.textContent).not.toContain(denied.message);
    events.onRemoteStream("a", first);
    events.onMediaState({ mic: false, cam: false });
    expect(retry()).toBe(button);
    expect(play).toHaveBeenCalledOnce();

    const attempt = delayed<void>();
    play.mockReturnValueOnce(attempt.promise);
    button.focus();
    button.click();
    button.click();
    expect(play).toHaveBeenCalledTimes(2);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(status().textContent).toContain("Retrying playback");
    expect(document.activeElement).toBe(button);
    attempt.reject(denied);
    await Promise.resolve();
    expect(retry()).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(status().textContent).toContain("Playback failed again");
    expect(button.getAttribute("aria-disabled")).not.toBe("true");

    button.click();
    await Promise.resolve();
    expect(play.mock.contexts).toEqual([video,video,video]);
    expect(remote()).toBe(video);
    expect(document.activeElement).toBe(button);
    expect(retry()?.getAttribute("aria-disabled")).toBe("true");
    button.click();
    expect(play).toHaveBeenCalledTimes(3);
    expect(status().textContent).toContain("Playback started");
    vi.advanceTimersByTime(2000);
    expect(retry()).toBeNull();
    expect(document.activeElement).toBe(panel.surface.querySelector(".call-root"));
    expect(panel.snapshot()).toBe(call);
    expect(unexpected).not.toHaveBeenCalled();
  });

  it("handles immediate throws, double clicks, held keys and focus moved during a retry", async () => {
    start();
    play.mockImplementation(() => { throw denied; });
    events.onRemoteStream("a", stream("audio"));
    await Promise.resolve();
    const button = retry()!;
    button.focus();
    button.click();
    button.click();
    await Promise.resolve();
    button.dispatchEvent(new MouseEvent("click", { detail: 2 }));
    for (const key of ["Enter", " "]) {
      const repeated = new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true });
      button.dispatchEvent(repeated);
      expect(repeated.defaultPrevented).toBe(true);
    }
    expect(play).toHaveBeenCalledTimes(2);
    expect(retry()).toBe(button);
    expect(document.activeElement).toBe(button);
    const later = delayed<void>();
    play.mockReturnValueOnce(later.promise);
    button.click();
    const mic = document.querySelector<HTMLButtonElement>(".call-btn-mic")!;
    mic.focus();
    later.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(2000);
    expect(document.activeElement).toBe(mic);
    expect(retry()).toBeNull();
    expect(unexpected).not.toHaveBeenCalled();
  });

  it("keeps two failed peers independent through a rename, local preview and transport loss", async () => {
    const call = state(1, "video");
    call.participants.push({ sessionId: "b", name: "Ali", membership: "two" });
    start(call);
    const preview = document.querySelector<HTMLVideoElement>(".call-tile-self video")!;
    const local = stream("local");
    events.onLocalStream(local, "video");
    play.mockRejectedValue(denied);
    events.onRemoteStream("a", stream("left"));
    events.onRemoteStream("b", stream("right"));
    await Promise.resolve();
    const [first, second] = Array.from(document.querySelectorAll<HTMLButtonElement>(".call-playback-retry"));
    expect(computeAccessibleName(second)).toBe("Retry playback for Ali");
    expect(preview.muted).toBe(true);
    expect(preview.srcObject).toBe(local);
    second.focus();
    panel.handleState({ ...call, sequence: 2, participants: call.participants.map(p =>
      p.sessionId === "b" ? { ...p, name: "Sam" } : p) });
    expect(computeAccessibleName(second)).toBe("Retry playback for Sam");
    expect(document.activeElement).toBe(second);
    expect(play).toHaveBeenCalledTimes(3);
    unexpected.mockClear();
    failed.add("a");
    events.onRemoteGone("a");
    expect(first.isConnected).toBe(false);
    const gone = document.querySelector<HTMLElement>('.call-tile[aria-label="Lee · Disconnected"]')!;
    expect(computeAccessibleName(gone)).toBe("Lee · Disconnected");
    expect(gone.querySelector(".call-tile-name")?.textContent).toBe("Lee");
    expect(gone.querySelector(".call-video-fallback:not([hidden])")?.textContent).toBe("Disconnected");
    expect(document.querySelectorAll(".call-playback-retry")).toHaveLength(1);
    expect(retry()).toBe(second);
    expect(document.activeElement).toBe(second);
    first.click();
    play.mockResolvedValueOnce();
    second.click();
    await Promise.resolve();
    vi.advanceTimersByTime(2000);
    expect(retry()).toBeNull();
    expect(play.mock.contexts.at(-1)).toBe(play.mock.contexts[2]);
    expect(preview.srcObject).toBe(local);
    expect(unexpected).not.toHaveBeenCalled();
  });

  it("ignores a late initial rejection after replacement on the same element", async () => {
    start();
    const old = delayed<void>(), current = stream("second");
    play.mockReturnValueOnce(old.promise);
    events.onRemoteStream("a", stream("first"));
    const video = remote();
    events.onRemoteStream("a", current);
    old.reject(denied);
    await Promise.resolve();
    expect(remote()).toBe(video);
    expect(video.srcObject).toBe(current);
    expect(retry()).toBeNull();
    expect(document.body.textContent).not.toContain("Playback");
    expect(play).toHaveBeenCalledTimes(2);
  });

  it("cancels the brief confirmation when a different source needs recovery", async () => {
    start();
    play.mockRejectedValueOnce(denied).mockResolvedValueOnce().mockRejectedValueOnce(denied);
    events.onRemoteStream("a", stream("original"));
    await Promise.resolve();
    const old = retry()!;
    old.focus();
    old.click();
    await Promise.resolve();
    expect(status().textContent).toContain("Playback started");
    events.onRemoteStream("a", stream("second"));
    await Promise.resolve();
    const current = retry()!;
    expect(current).not.toBe(old);
    current.focus();
    old.click();
    vi.advanceTimersByTime(5000);
    expect(document.activeElement).toBe(current);
    expect(status().textContent).toContain("Playback didn’t start");
    expect(play).toHaveBeenCalledTimes(3);
    expect(unexpected).not.toHaveBeenCalled();
  });

  it("never plays an element no longer attached to the dock", async () => {
    start();
    play.mockRejectedValueOnce(denied);
    events.onRemoteStream("a", stream("detached"));
    await Promise.resolve();
    const old = retry()!;
    remote().remove();
    old.click();
    expect(play).toHaveBeenCalledOnce();
    expect(unexpected).not.toHaveBeenCalled();
  });

  it.each(["replacement", "roster", "gone", "leave", "ended", "suspend", "destroy"] as const)(
    "retires the exact button and ignores a pending retry after %s", async change => {
      start();
      const old = delayed<void>();
      play.mockRejectedValueOnce(denied).mockReturnValueOnce(old.promise).mockRejectedValueOnce(denied);
      events.onRemoteStream("a", stream("original"));
      await Promise.resolve();
      const video = remote(), button = retry()!;
      button.focus();
      button.click();
      switch (change) {
        case "roster":
          panel.handleState({ ...state(2), participants: state(2).participants.slice(0,1) });
          panel.handleState(state(3));
          break;
        case "gone": events.onRemoteGone("a"); break;
        case "leave": document.querySelector<HTMLButtonElement>(".call-btn-hangup")!.click(); break;
        case "ended": panel.handleEnded({ callId: "call", membership: "ours", reason: "empty", sequence: 2 }); break;
        case "suspend": window.dispatchEvent(new Event("pagehide")); break;
        case "destroy": panel.destroy(); break;
      }
      if (change !== "replacement") expect(video.srcObject).toBeNull();
      if (change === "leave" || change === "ended") start(state(3, "audio", "fresh", 2));
      const retired = change === "destroy" || change === "suspend";
      if (!retired) events.onRemoteStream("a", stream("fresh"));
      await Promise.resolve();
      expect(button.isConnected).toBe(false);
      const current = retry();
      unexpected.mockClear();
      button.click();
      old.resolve();
      await Promise.resolve();
      expect(play).toHaveBeenCalledTimes(retired ? 2 : 3);
      expect(retry()).toBe(current);
      if (retired) expect(document.querySelector(".call-playback")).toBeNull();
      else {
        expect(current?.isConnected).toBe(true);
        expect(status().textContent).toContain("Playback didn’t start");
      }
      expect(unexpected).not.toHaveBeenCalled();
    });
});
