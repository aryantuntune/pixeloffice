// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeAccessibleName, isInaccessible } from "dom-accessibility-api";
import type { CallStateS2C, RtcCallKind } from "@pixeloffice/shared";
import type { CallManagerEvents } from "../rtc/call-manager";
import { delayed, FakeMediaStream, FakeTrack, stream } from "../rtc/media.fixture";
import { mountCallPanel, type CallPanelHandle } from "./call-panel";

let events: CallManagerEvents;
let cam: boolean, wants: boolean;
const failed = new Set<string>();
const action = vi.fn();
vi.mock("../rtc/call-manager", () => ({
  CallManager: class {
    constructor(opts: { events: CallManagerEvents }) { events = opts.events; }
    isMicEnabled = () => true;
    wantsMic = () => true;
    isCamEnabled = () => cam;
    wantsCamera = () => wants;
    failedPeer = (id: string) => failed.has(id);
    join = action;
    leave = action;
    setPeers = action;
    setMicEnabled = action;
    setCamEnabled = action;
  },
}));
vi.mock("../rtc/call-audio", () => ({
  startRingtone: vi.fn(), stopRingtone: vi.fn(), playJoinTone: vi.fn(), playLeaveTone: vi.fn(),
}));

let panel: CallPanelHandle;
const play = vi.fn<() => Promise<void>>();
const one = <E extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<E>(selector)!;
const peer = () => one(".call-tile:not(.call-tile-self)");
const self = () => one(".call-tile-self");
const player = (tile: HTMLElement) => tile.querySelector("video")!;
const label = (tile: HTMLElement) => tile.querySelector(".call-video-fallback:not([hidden])")?.textContent;
const asMedia = (source: FakeMediaStream) => source as unknown as MediaStream;

function state(sequence: number, kind: RtcCallKind = "video", operationId = 1): CallStateS2C {
  return {
    callId: "live", kind, operationId, pageGeneration: 1, sequence, pending: [],
    participants: [
      { sessionId: "me", membership: "mine-" + operationId, name: "Me" },
      { sessionId: "a", membership: "first", name: "Ada" },
    ],
  };
}

function start(call = state(1)) {
  panel.invite("a", call.kind, panel.snapshot());
  panel.handleState(call);
  action.mockClear();
}

function ready(video: HTMLVideoElement, width = 320, height = 180, data = 4) {
  Object.defineProperties(video, {
    readyState: { configurable: true, value: data },
    videoWidth: { configurable: true, value: width },
    videoHeight: { configurable: true, value: height },
  });
}

beforeEach(() => {
  cam = wants = false;
  failed.clear();
  play.mockReset().mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(play);
  panel = mountCallPanel(document.body, {
    explicitCalls: true, getSelfId: () => "me",
    sendInvite: action, sendAnswer: action, sendLeave: action, sendSignal: action,
    sendJoin: action, sendStart: action, requestOffers: action, toast: action,
  });
});

afterEach(() => {
  panel.destroy();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("video tile presentation", () => {
  it("distinguishes waiting, no video and the local camera choice without touching playback", () => {
    start();
    expect(label(peer())).toBe("Waiting for media");
    const mic = one(".call-btn-mic");
    mic.focus();
    const local = stream(false), remote = stream(false);
    events.onLocalStream(asMedia(local), "video");
    events.onRemoteStream("a", asMedia(remote));
    expect(label(peer())).toBe("No video");
    expect(label(self())).toBe("Camera off");
    expect(player(peer()).muted).toBe(false);
    expect(player(self()).muted).toBe(true);
    expect(player(self()).srcObject).toBe(local);
    expect(player(peer()).srcObject).toBe(remote);
    expect(play.mock.contexts).toEqual([player(self()), player(peer())]);
    expect(document.activeElement).toBe(mic);
    expect(one(".call-tiles [aria-live], .call-tiles [role=status]")).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it("keeps picture changes independent of a blocked or pending playback retry", async () => {
    start();
    const source = stream(), track = source.getVideoTracks()[0], video = player(peer());
    const attempt = delayed<void>();
    play.mockRejectedValueOnce(new DOMException("Blocked", "NotAllowedError"))
      .mockReturnValueOnce(attempt.promise);
    track.muted = true;
    events.onRemoteStream("a", asMedia(source));
    await Promise.resolve();
    expect(label(peer())).toBe("Video unavailable");
    const retry = one<HTMLButtonElement>(".call-playback-retry");
    expect(computeAccessibleName(retry)).toBe("Retry playback for Ada");
    retry.focus();
    ready(video);
    track.muted = false;
    track.dispatchEvent(new Event("unmute"));
    expect(label(peer())).toBeUndefined();
    expect(play).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(retry);
    retry.click();
    track.end();
    events.onRemoteStream("a", asMedia(source));
    expect(label(peer())).toBe("No video");
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    attempt.resolve();
    await Promise.resolve();
    expect(one(".call-playback [role=status]").textContent).toContain("Playback started");
    expect(label(peer())).toBe("No video");
    expect(play.mock.contexts).toEqual([video, video]);
    expect(action).not.toHaveBeenCalled();
  });

  it("shows a live enabled track, including black frames, and updates when the same stream gains or loses it", () => {
    start();
    const source = stream(false), track = new FakeTrack("video"), video = player(peer());
    events.onRemoteStream("a", asMedia(source));
    source.addTrack(track);
    events.onRemoteStream("a", asMedia(source));
    expect(label(peer())).toBe("Waiting for video");
    ready(video);
    video.dispatchEvent(new Event("resize"));
    expect(label(peer())).toBeUndefined();
    // The same observable track and dimensions can carry an entirely black picture.
    // A later notification must leave the real video visible in both cases.
    events.onRemoteStream("a", asMedia(source));
    expect(label(peer())).toBeUndefined();
    expect(peer().textContent).not.toContain("Camera off");
    source.removeTrack(track);
    source.dispatchEvent(new Event("removetrack"));
    expect(label(peer())).toBe("No video");
    source.addTrack(track);
    source.dispatchEvent(new Event("addtrack"));
    expect(label(peer())).toBeUndefined();
    expect(player(peer())).toBe(video);
    expect(play).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
  });

  it("listens for readiness and temporary loss without taking the transport's handlers", () => {
    start();
    const source = stream(), video = player(peer()), track = source.getVideoTracks()[0];
    const original = track.onended = vi.fn();
    const onReady = video.onloadeddata = vi.fn();
    events.onRemoteStream("a", asMedia(source));
    ready(video, 0, 0);
    video.dispatchEvent(new Event("loadedmetadata"));
    expect(label(peer())).toBe("Waiting for video");
    ready(video);
    video.dispatchEvent(new Event("loadeddata"));
    expect(onReady).toHaveBeenCalledOnce();
    expect(label(peer())).toBeUndefined();
    track.muted = true;
    track.dispatchEvent(new Event("mute"));
    expect(label(peer())).toBe("Video unavailable");
    track.muted = false;
    track.dispatchEvent(new Event("unmute"));
    expect(label(peer())).toBeUndefined();
    track.enabled = false;
    events.onRemoteStream("a", asMedia(source));
    expect(label(peer())).toBe("Video unavailable");
    track.enabled = true;
    ready(video, 320, 180, 1);
    video.dispatchEvent(new Event("waiting"));
    expect(label(peer())).toBe("Waiting for video");
    ready(video);
    video.dispatchEvent(new Event("playing"));
    expect(label(peer())).toBeUndefined();
    track.end();
    expect(label(peer())).toBe("No video");
    expect(track.onended).toBe(original);
    expect(original).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
  });

  it("reflects starting, cancellation, a disabled track and an ended local camera", () => {
    start();
    const camera = one(".call-btn-cam"), source = stream(false), track = new FakeTrack("video");
    const changed = () => events.onMediaState({ cam, mic: true });
    events.onLocalStream(asMedia(source), "video");
    camera.focus();
    wants = true;
    changed();
    expect(label(self())).toBe("Starting camera");
    expect(camera.textContent).toBe("Cancel video");
    wants = false;
    changed();
    expect(label(self())).toBe("Camera off");
    expect(camera.textContent).toContain("Camera on");
    cam = wants = true;
    source.addTrack(track);
    ready(player(self()));
    events.onLocalStream(asMedia(source), "video");
    expect(label(self())).toBeUndefined();
    track.enabled = cam = wants = false;
    changed();
    expect(label(self())).toBe("Camera off");
    track.enabled = cam = wants = true;
    changed();
    expect(label(self())).toBeUndefined();
    track.end();
    expect(label(self())).toBe("No video");
    expect(document.activeElement).toBe(camera);
    expect(play).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
  });

  it("keeps group players independent and the full current names accessible", () => {
    const call = state(1);
    call.participants.push({ sessionId: "b", membership: "other", name: " " });
    start(call);
    const players = Array.from(document.querySelectorAll<HTMLElement>(".call-tile:not(.call-tile-self)"));
    const [first, second] = players;
    ready(player(second));
    const picture = stream();
    events.onRemoteStream("a", asMedia(stream(false)));
    events.onRemoteStream("b", asMedia(picture));
    expect(label(first)).toBe("No video");
    expect(label(second)).toBeUndefined();
    expect(computeAccessibleName(second)).toBe("Participant");
    expect(second.querySelector(".call-tile-name")?.textContent).toBe("Participant");
    const name = "あかり · <img src='example'> · Ada Lovelace";
    panel.handleState({ ...call, sequence: 2, participants: call.participants.map(p =>
      p.sessionId === "a" ? { ...p, name } : p) });
    expect(computeAccessibleName(first)).toBe(name);
    expect(first.querySelector(".call-tile-name")?.textContent).toBe(name);
    expect(first.querySelector("img")).toBeNull();
    expect(one(".call-tile")).toBe(first);
    expect(player(second).srcObject).toBe(picture);
    failed.add("a");
    events.onRemoteGone("a");
    expect(first.isConnected).toBe(false);
    const lost = Array.from(document.querySelectorAll<HTMLElement>(".call-tile:not(.call-tile-self)")).find(tile => tile !== second)!;
    expect(computeAccessibleName(lost)).toBe(name + " · Disconnected");
    expect(lost.textContent).not.toMatch(/Waiting|No video|Camera off/);
    expect(label(second)).toBeUndefined();
    expect(play).toHaveBeenCalledTimes(2);
  });

  it.each(["Morgan", "Alexandria with a very long display name"])(
    "keeps Disconnected separate from the visible name and accessible once for %s", name => {
      const call = state(1);
      call.participants[1].name = name;
      start(call);
      failed.add("a");
      events.onRemoteGone("a");
      const lost = peer();
      const status = lost.querySelector<HTMLElement>(".call-video-fallback")!;
      expect(label(lost)).toBe("Disconnected");
      expect(lost.querySelector(".call-tile-name")?.textContent).toBe(name);
      expect(computeAccessibleName(lost)).toBe(name + " · Disconnected");
      expect(isInaccessible(status)).toBe(true);
      expect(action).not.toHaveBeenCalled();
      failed.clear();
      panel.handleState({ ...call, sequence: 2 });
      expect(peer()).toBe(lost);
      expect(computeAccessibleName(lost)).toBe(name);
      expect(label(lost)).toBe("Waiting for media");
      expect(isInaccessible(status)).toBe(false);
      expect(play).not.toHaveBeenCalled();
    },
  );

  it("keeps the existing disconnected caption on voice calls without a video fallback", () => {
    start(state(1, "audio"));
    failed.add("a");
    events.onRemoteGone("a");
    expect(peer().querySelector(".call-tile-name")?.textContent).toBe("Ada · Disconnected");
    expect(peer().querySelector(".call-video-fallback")).toBeNull();
  });

  it("does not reset hidden self, theater mode or focus during track changes", () => {
    start();
    const source = stream(), video = player(self());
    events.onLocalStream(asMedia(source), "video");
    one('[aria-label="Expand theater mode"]').click();
    one('[aria-label="Hide my video"]').click();
    const show = one('[aria-label="Show my video"]');
    show.focus();
    expect(self().hidden).toBe(true);
    expect(video.srcObject).toBeNull();
    source.getVideoTracks()[0].end();
    events.onLocalStream(asMedia(source), "video");
    events.onMediaState({ mic: true, cam: false });
    expect(self().hidden).toBe(true);
    expect(video.srcObject).toBeNull();
    expect(document.activeElement).toBe(show);
    expect(one(".call-panel.is-theater")).not.toBeNull();
    expect(play).toHaveBeenCalledOnce();
    show.click();
    expect(player(self())).toBe(video);
    expect(label(self())).toBe("Camera off");
    expect(play).toHaveBeenCalledTimes(2); // Existing explicit Show.
    expect(action).not.toHaveBeenCalled();
  });

  it("retires listeners for removed tracks and replaced sources, including queued callbacks", () => {
    start();
    const previous = stream(), later = stream(false), video = player(peer());
    const track = previous.getVideoTracks()[0];
    const listen = vi.spyOn(track, "addEventListener");
    const listenStream = vi.spyOn(previous, "addEventListener");
    const listenVideo = vi.spyOn(video, "addEventListener");
    ready(video);
    events.onRemoteStream("a", asMedia(previous));
    const oldTrack = listen.mock.calls[0];
    expect(oldTrack).toBeDefined();
    events.onRemoteStream("a", asMedia(previous));
    expect(listen.mock.calls.filter(([type]) => type === "mute")).toHaveLength(1);
    previous.removeTrack(track);
    previous.dispatchEvent(new Event("removetrack"));
    expect((oldTrack[2] as AddEventListenerOptions).signal?.aborted).toBe(true);
    expect(label(peer())).toBe("No video");
    const queuedStream = listenStream.mock.calls.at(-1)!;
    const queuedVideo = listenVideo.mock.calls.at(-1)!;
    events.onRemoteStream("a", asMedia(later));
    const next = new FakeTrack("video");
    later.addTrack(next);
    for (const [, callback, options] of [oldTrack, queuedStream, queuedVideo]) {
      expect((options as AddEventListenerOptions).signal?.aborted).toBe(true);
      (callback as EventListener)(new Event("change"));
    }
    expect(label(peer())).toBe("No video");
    later.dispatchEvent(new Event("addtrack"));
    expect(label(peer())).toBeUndefined();
    expect(player(peer())).toBe(video);
    expect(play.mock.contexts).toEqual([video, video]);
    expect(action).not.toHaveBeenCalled();
  });

  it.each(["gone", "roster", "ended", "leave", "suspend", "destroy"] as const)(
    "drops all old listeners on %s, even if a later call reuses the same participant", change => {
      start();
      const remote = stream(), local = stream(), oldPeer = peer(), oldSelf = self();
      const listener = vi.spyOn(remote, "addEventListener");
      const ownListener = vi.spyOn(local, "addEventListener");
      events.onLocalStream(asMedia(local), "video");
      events.onRemoteStream("a", asMedia(remote));
      const stale = listener.mock.calls[0];
      switch (change) {
        case "gone": events.onRemoteGone("a"); break;
        case "roster":
          panel.handleState({ ...state(2), participants: state(2).participants.slice(0, 1) });
          panel.handleState(state(3));
          break;
        case "ended": panel.handleEnded({ callId: "live", membership: "mine-1", sequence: 2, reason: "empty" }); break;
        case "leave": one(".call-btn-hangup").click(); break;
        case "suspend": window.dispatchEvent(new Event("pagehide")); break;
        case "destroy": panel.destroy(); break;
      }
      expect((stale[2] as AddEventListenerOptions).signal?.aborted).toBe(true);
      expect(player(oldPeer).srcObject).toBeNull();
      const retired = change !== "gone" && change !== "roster";
      expect((ownListener.mock.calls[0][2] as AddEventListenerOptions).signal?.aborted).toBe(retired);
      if (retired) expect(player(oldSelf).srcObject).toBeNull();
      if (change === "leave" || change === "ended") start(state(3, "video", 2));
      const stillActive = change !== "destroy" && change !== "suspend";
      if (stillActive) events.onRemoteStream("a", asMedia(stream(false)));
      const next = peer();
      action.mockClear();
      (stale[1] as EventListener)(new Event("addtrack"));
      remote.getVideoTracks()[0].end();
      player(oldPeer).dispatchEvent(new Event("resize"));
      if (stillActive) {
        expect(next).not.toBe(oldPeer);
        expect(label(next)).toBe("No video");
      } else expect(next).toBeNull();
      expect(play).toHaveBeenCalledTimes(stillActive ? 3 : 2);
      expect(action).not.toHaveBeenCalled();
    });

  it("keeps the existing voice chips, players and audio controls", () => {
    start(state(1, "audio"));
    events.onRemoteStream("a", asMedia(stream(false)));
    expect(one(".call-tiles.is-audio .call-tile-name").textContent).toBe("Ada");
    expect(one(".call-video-fallback")).toBeNull();
    expect(self()).toBeNull();
    expect(play).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
  });
});
