import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallManager } from "./call-manager";
import {
  FakePeerConnection, FakeMediaStream, FakeTrack, fakeMedia, clearMedia, stream, delayed, setupManager, settle,
} from "./media.fixture";

describe("CallManager", () => {
  let media: ReturnType<typeof fakeMedia>;
  beforeEach(() => { media = fakeMedia(); });
  afterEach(clearMedia);

  it("keeps a peer alive during a transient WebRTC disconnected state", async () => {
    const gone: string[] = [];
    const manager = new CallManager({
      selfId: () => "a",
      sendSignal: vi.fn(),
      events: {
        onRemoteStream: vi.fn(),
        onRemoteGone: (peerId) => gone.push(peerId),
        onLocalStream: vi.fn(),
        onMediaState: vi.fn(),
        onError: vi.fn(),
      },
    });

    await manager.join("c1", "audio");
    await manager.setPeers(["b"]);

    const pc = FakePeerConnection.instances[0]!;
    expect(pc).toBeDefined();

    pc.setState("disconnected");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(gone).toEqual([]);
    expect(pc.close).not.toHaveBeenCalled();

    pc.setState("connected");
    await vi.runOnlyPendingTimersAsync();

    expect(gone).toEqual([]);
    expect(pc.close).not.toHaveBeenCalled();
  });

  it("handles video call with correct getUserMedia constraints", async () => {
    const manager = new CallManager({
      selfId: () => "a",
      sendSignal: vi.fn(),
      events: {
        onRemoteStream: vi.fn(),
        onRemoteGone: vi.fn(),
        onLocalStream: vi.fn(),
        onMediaState: vi.fn(),
        onError: vi.fn(),
      },
    });

    const getUserMediaSpy = vi.spyOn(navigator.mediaDevices, "getUserMedia");

    await manager.join("c2", "video");

    expect(getUserMediaSpy).toHaveBeenCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: true,
    });
  });

  it.each(["audio", "video"] as const)("carries live %s choices across Switch despite stale saved settings", async kind => {
    const { manager } = setupManager();
    await manager.join("source", kind, "first");
    manager.setMicEnabled(false);
    if (kind === "video") manager.setCamEnabled(false);
    media.preferences.set("pixeloffice.mic.enabled", "true");
    media.preferences.set("pixeloffice.camera.enabled", "true");
    await manager.join("target", "video", "second");
    expect(media.capture).toHaveBeenLastCalledWith(expect.objectContaining({ video: false }));
    expect(manager.wantsMic()).toBe(false);
    expect(manager.wantsCamera()).toBe(false);
    expect(manager.isMicEnabled()).toBe(false);
    expect(manager.isCamEnabled()).toBe(false);
    manager.leave();
  });

  it("reconciles peers: closes departed peers and emits onRemoteGone", async () => {
    const gone: string[] = [];
    const manager = new CallManager({
      selfId: () => "a",
      sendSignal: vi.fn(),
      events: {
        onRemoteStream: vi.fn(),
        onRemoteGone: (peerId) => gone.push(peerId),
        onLocalStream: vi.fn(),
        onMediaState: vi.fn(),
        onError: vi.fn(),
      },
    });

    await manager.join("c1", "audio");
    await manager.setPeers(["b", "c"]);

    expect(FakePeerConnection.instances.length).toBe(2);
    const pcB = FakePeerConnection.instances[0]!;
    const pcC = FakePeerConnection.instances[1]!;

    // Reconcile: peer "b" left, "c" remains
    await manager.setPeers(["c"]);

    expect(pcB.close).toHaveBeenCalled();
    expect(pcC.close).not.toHaveBeenCalled();
    expect(gone).toEqual(["b"]);
  });

  it.each(["grant", "deny"])("retires a pending %s without touching a new admission with the same ID", async result => {
    const first = delayed<FakeMediaStream>();
    const old = stream(), current = stream();
    media.capture.mockReturnValueOnce(first.promise).mockResolvedValueOnce(current);
    const { manager, events } = setupManager();
    const pending = manager.join("c", "video", "first");
    await settle();
    manager.leave();
    manager.leave();
    await manager.join("c", "video", "next");
    if (result === "grant") first.resolve(old);
    else first.reject(new Error("untrusted provider message"));
    await pending;
    if (result === "grant") for (const track of old.getTracks()) expect(track.stop).toHaveBeenCalledOnce();
    for (const track of current.getTracks()) expect(track.stop).not.toHaveBeenCalled();
    expect(events.onLocalStream).toHaveBeenCalledOnce();
    expect(events.onLocalStream).toHaveBeenCalledWith(current, "video");
    expect(events.onFailure).not.toHaveBeenCalled();
    expect(events.onError).not.toHaveBeenCalled();
    expect(manager.isCamEnabled()).toBe(true);
    manager.leave();
    for (const track of current.getTracks()) expect(track.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("expires a stalled permission request, ignores the late camera, and stops the microphone on device loss", async () => {
    const capture = delayed<FakeMediaStream>();
    media.capture.mockReturnValueOnce(capture.promise);
    const { manager, events } = setupManager();
    const join = manager.join("c", "video");
    await settle();
    await vi.advanceTimersByTimeAsync(46_000);
    expect(manager.currentCallId()).toBeNull();
    expect(events.onFailure).toHaveBeenCalledOnce();
    const late = stream();
    capture.resolve(late);
    await join;
    expect(late.getTracks().every(t => t.readyState === "ended")).toBe(true);
    const next = stream();
    media.capture.mockResolvedValueOnce(next);
    await manager.join("new", "video");
    next.getAudioTracks()[0].end();
    expect(manager.isMicEnabled()).toBe(false);
    expect(next.getVideoTracks()[0].stop).toHaveBeenCalledOnce();
    expect(events.onFailure).toHaveBeenCalledTimes(2);
  });

  it.each([
    null, {}, { enabled: 0 }, { enabled: false, url: "ws://localhost" },
    { enabled: true }, { enabled: true, url: "http://example.test" },
    { enabled: true, url: "wss://example.test/?private" },
  ])("requires explicit disabled config before peer capture", async value => {
    const { manager, events } = setupManager();
    media.request.mockResolvedValueOnce({ ok: true, json: async () => value });
    await manager.join("c", "audio");
    expect(events.onFailure).toHaveBeenCalledOnce();
    expect(media.capture).not.toHaveBeenCalled();
    expect(manager.currentCallId()).toBeNull();
    await manager.join("c", "audio");
    expect(media.request).toHaveBeenCalledTimes(2);
    expect(media.capture).toHaveBeenCalledOnce();
    manager.leave();
  });

  it("never treats a missing route or a failed request as consent to use mesh", async () => {
    const { manager, events } = setupManager();
    media.request.mockResolvedValueOnce({ ok: false, json: async () => ({ enabled: false }) })
      .mockRejectedValueOnce(new Error("internal provider detail"));
    await manager.join("a", "audio");
    await manager.join("b", "video");
    expect(media.capture).not.toHaveBeenCalled();
    expect(events.onFailure).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(events.onError.mock.calls)).not.toContain("internal provider detail");
    expect(FakePeerConnection.instances).toHaveLength(0);
  });

  it("uses the last roster and muted preference when capture becomes ready", async () => {
    const { manager, sendSignal } = setupManager();
    const capture = delayed<FakeMediaStream>();
    media.capture.mockReturnValueOnce(capture.promise);
    const join = manager.join("c", "video", "mine");
    await settle();
    manager.setPeers(["a", "d"]);
    manager.setPeers([{ sessionId: "b", membership: "new", name: "B" }]);
    manager.setMicEnabled(false);
    expect(manager.isCamEnabled()).toBe(false);
    expect(FakePeerConnection.instances).toHaveLength(0);
    const local = stream();
    capture.resolve(local);
    await join;
    await settle();
    const [pc] = FakePeerConnection.instances;
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(pc.senders.map(s => s.track!.kind)).toEqual(["audio", "video"]);
    expect(pc.senders[0].track!.enabled).toBe(false);
    expect(pc.createOffer).toHaveBeenCalledOnce();
    expect(pc.addTrack.mock.invocationCallOrder[1]).toBeLessThan(pc.createOffer.mock.invocationCallOrder[0]);
    expect(sendSignal).toHaveBeenCalledWith("b", expect.anything(), {
      callId: "c", fromMembership: "mine", toMembership: "new",
    });
    manager.leave();
  });

  it("serializes a pre-roster offer and ICE, ignores duplicates and drops departed participants", async () => {
    const { manager, events, sendSignal } = setupManager("z");
    const wait = delayed<FakeMediaStream>();
    media.capture.mockReturnValueOnce(wait.promise);
    const admission = manager.join("same", "video", "self");
    const stamp = { callId: "same", fromMembership: "peer", toMembership: "self" };
    const sdp = { type: "offer", sdp: "offer" };
    const candidate = { candidate: "candidate" };
    manager.handleSignal("a", { candidate }, stamp);
    manager.handleSignal("a", { sdp }, stamp);
    manager.handleSignal("a", { sdp }, stamp);
    manager.setPeers([{ sessionId: "a", name: "A", membership: "peer" }, "b"]);
    manager.handleSignal("b", { sdp }, { toMembership: "self" });
    manager.setPeers([{ sessionId: "a", name: "A", membership: "peer" }]);
    manager.handleSignal("x", { sdp }, stamp);
    expect(FakePeerConnection.instances).toHaveLength(0);
    wait.resolve(stream());
    await admission;
    await settle();
    const [pc] = FakePeerConnection.instances;
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(pc.setRemoteDescription).toHaveBeenCalledOnce();
    expect(pc.createOffer).not.toHaveBeenCalled();
    expect(pc.createAnswer).toHaveBeenCalledOnce();
    expect(pc.addTrack.mock.invocationCallOrder[1]).toBeLessThan(pc.createAnswer.mock.invocationCallOrder[0]);
    expect(pc.addIceCandidate).toHaveBeenCalledWith(candidate);
    expect(pc.setRemoteDescription.mock.invocationCallOrder[0]).toBeLessThan(pc.addIceCandidate.mock.invocationCallOrder[0]);
    expect(sendSignal).toHaveBeenCalledTimes(1);
    const late = pc.ontrack!;
    manager.setPeers([]);
    manager.handleSignal("a", { sdp }, stamp);
    late.call(pc as unknown as RTCPeerConnection, { track: new FakeTrack() } as unknown as RTCTrackEvent);
    expect(events.onRemoteStream).not.toHaveBeenCalled();
    expect(events.onRemoteGone).toHaveBeenCalledWith("a");
    expect(FakePeerConnection.instances).toHaveLength(1);
    manager.leave();
  });

  it("abandons a retired peer while its remote description is pending", async () => {
    const { manager, sendSignal } = setupManager("z");
    await manager.join("call", "audio", "local");
    const entry = { sessionId: "a", name: "Peer", membership: "first" };
    manager.setPeers([entry]);
    const [retired] = FakePeerConnection.instances;
    const pending = delayed<void>();
    retired.setRemoteDescription.mockReturnValueOnce(pending.promise);
    const offer = { sdp: { type: "offer", sdp: "testing" } };
    const now = { callId: "call", fromMembership: "first", toMembership: "local" };
    manager.handleSignal("a", offer, now);
    await settle();
    expect(retired.setRemoteDescription).toHaveBeenCalledOnce();
    retired.setState("disconnected");
    manager.setPeers([{ ...entry, membership: "second" }]);
    const next = FakePeerConnection.instances[1];
    pending.resolve();
    for (const stamp of [now, { ...now, callId: "other" }, {}, { ...now, toMembership: "previous" }]) {
      manager.handleSignal("a", offer, stamp);
    }
    await vi.advanceTimersByTimeAsync(6000);
    expect(retired.close).toHaveBeenCalledOnce();
    expect(retired.createAnswer).not.toHaveBeenCalled();
    expect(next.close).not.toHaveBeenCalled();
    expect(next.setRemoteDescription).not.toHaveBeenCalled();
    expect(sendSignal).not.toHaveBeenCalled();
    manager.handleSignal("a", offer, { ...now, fromMembership: "second" });
    await settle();
    expect(sendSignal).toHaveBeenCalledOnce();
    manager.leave();
  });

  it("does not send a superseded offer after Leave, or after the setup limit", async () => {
    const { manager, sendSignal, events } = setupManager();
    await manager.join("c", "audio");
    manager.setPeers(["b"]);
    const [pc] = FakePeerConnection.instances;
    const grant = delayed<{ type: "offer"; sdp: string }>();
    pc.createOffer.mockReturnValueOnce(grant.promise);
    await settle();
    expect(pc.createOffer).toHaveBeenCalledOnce();
    manager.leave();
    grant.resolve({ type: "offer", sdp: "old" });
    await settle();
    expect(sendSignal).not.toHaveBeenCalled();
    expect(pc.setLocalDescription).not.toHaveBeenCalled();
    await manager.join("c", "audio");
    manager.setPeers(["b"]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(events.onFailure).toHaveBeenCalledOnce();
    expect(manager.currentCallId()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds early signals and keeps a stuck disconnect from leaving the camera running", async () => {
    const { manager, events } = setupManager("z");
    await manager.join("c", "audio");
    for (let i = 0; i < 200; i++) manager.handleSignal("a", { candidate: { candidate: String(i) } });
    manager.setPeers(["a"]);
    await settle();
    manager.handleSignal("a", { sdp: { type: "offer", sdp: "offer" } });
    await settle();
    const [pc] = FakePeerConnection.instances;
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(64);
    pc.setState("connected");
    pc.setState("disconnected");
    await vi.advanceTimersByTimeAsync(5_001);
    expect(pc.close).toHaveBeenCalledOnce();
    expect(events.onFailure).toHaveBeenCalledOnce();
    expect(manager.isMicEnabled()).toBe(false);
  });

  it.each(["a", "z"])("enables a camera that was initially off on either negotiated side (%s)", async self => {
    const { manager } = setupManager(self);
    media.preferences.set("pixeloffice.camera.enabled", "false");
    await manager.join("c", "video");
    manager.setPeers(["m"]);
    const [pc] = FakePeerConnection.instances;
    expect(media.capture).toHaveBeenCalledWith(expect.objectContaining({ video: false }));
    if (self === "z") manager.handleSignal("m", { sdp: { type: "offer", sdp: "offer" } });
    await settle();
    if (self === "a") expect(pc.addTransceiver).toHaveBeenCalledWith("video", expect.objectContaining({ direction: "sendrecv" }));
    expect(pc.transceiver.direction).toBe("sendrecv");
    expect(manager.isCamEnabled()).toBe(false);
    manager.setCamEnabled(true);
    expect(manager.isCamEnabled()).toBe(false);
    await settle();
    expect(media.capture).toHaveBeenLastCalledWith({ video: true });
    expect(pc.transceiver.sender.track?.kind).toBe("video");
    expect(manager.isCamEnabled()).toBe(true);
    manager.setCamEnabled(false);
    expect(pc.transceiver.sender.track?.enabled).toBe(false);
    manager.leave();
    expect(pc.transceiver.sender.track?.readyState).toBe("ended");
  });

  it.each(["retry", "cancel", "loss", "timeout"])(
    "settles camera device loss during replacement without losing audio (%s)", async action => {
      const { manager, events } = setupManager();
      media.preferences.set("pixeloffice.camera.enabled", "false");
      await manager.join("c", "video");
      manager.setPeers(["b"]);
      const pc = FakePeerConnection.instances[0];
      pc.setState("connected");
      const pending = delayed<void>();
      pc.transceiver.sender.replaceTrack.mockImplementationOnce(() => pending.promise);
      const first = new FakeTrack("video");
      media.capture.mockResolvedValueOnce(new FakeMediaStream([first]));
      manager.setCamEnabled(true);
      await settle();
      expect(pc.transceiver.sender.replaceTrack).toHaveBeenCalledOnce();
      first.end();
      expect(manager.wantsCamera()).toBe(false);
      if (action !== "loss") manager.setCamEnabled(true);
      if (action === "cancel") manager.setCamEnabled(false);
      if (action === "timeout") await vi.advanceTimersByTimeAsync(46_000);
      pending.resolve();
      await settle();
      const retry = action === "retry";
      expect(media.capture).toHaveBeenCalledTimes(retry ? 3 : 2);
      expect(manager.wantsCamera()).toBe(retry);
      expect(manager.isCamEnabled()).toBe(retry);
      expect(manager.isMicEnabled()).toBe(true);
      expect(events.onFailure).not.toHaveBeenCalled();
      if (!retry) {
        manager.setCamEnabled(true);
        await settle();
        expect(manager.isCamEnabled()).toBe(true);
      }
      manager.leave();
    },
  );

  it.each(["a", "z"])("keeps a healthy group connection and requires reentry for a failed pair (%s)", async self => {
    const { manager, events } = setupManager(self);
    await manager.join("c", "audio", "self");
    const peer = (id: string, membership = id) => ({ sessionId: id, name: id, membership });
    manager.setPeers([peer("b"), peer("c")]);
    const [failed, healthy] = FakePeerConnection.instances;
    failed.setState("connected");
    healthy.setState("connected");
    failed.setState("failed");
    expect(failed.close).toHaveBeenCalledOnce();
    expect(manager.failedPeer("b")).toBe(true);
    expect(events.onError).toHaveBeenCalledWith(expect.stringContaining("rejoin"));
    manager.setPeers([peer("b"), peer("c")]);
    manager.setPeers([peer("c"), peer("b")]);
    await settle();
    expect(FakePeerConnection.instances).toHaveLength(2);
    expect(healthy.close).not.toHaveBeenCalled();
    expect(manager.isMicEnabled()).toBe(true);
    manager.setPeers([peer("b", "returned"), peer("c")]);
    const returned = FakePeerConnection.instances[2];
    expect(manager.failedPeer("b")).toBe(false);
    manager.handleSignal("b", { sdp: { type: self === "a" ? "answer" : "offer", sdp: "fresh" } }, {
      callId: "c", fromMembership: "returned", toMembership: "self",
    });
    await settle();
    expect(returned.setRemoteDescription).toHaveBeenCalledOnce();
    expect(returned.setLocalDescription).toHaveBeenCalledOnce();
    expect(healthy.close).not.toHaveBeenCalled();
    expect(events.onFailure).not.toHaveBeenCalled();
    manager.leave();
  });

  it("reports failed camera activation without losing audio or presenting a live camera", async () => {
    const { manager, events } = setupManager();
    media.preferences.set("pixeloffice.camera.enabled", "false");
    await manager.join("c", "video");
    manager.setPeers(["b"]);
    media.capture.mockRejectedValueOnce(new Error("provider detail"));
    manager.setCamEnabled(true);
    await settle();
    expect(manager.isCamEnabled()).toBe(false);
    expect(manager.isMicEnabled()).toBe(true);
    expect(events.onError).toHaveBeenCalledOnce();
    const cam = new FakeTrack("video");
    media.capture.mockResolvedValueOnce(new FakeMediaStream([cam]));
    FakePeerConnection.instances[0].transceiver.sender.replaceTrack.mockRejectedValueOnce(new Error());
    manager.setCamEnabled(true);
    await settle();
    expect(cam.stop).toHaveBeenCalledOnce();
    expect(manager.isCamEnabled()).toBe(false);
    expect(manager.isMicEnabled()).toBe(true);
    manager.leave();
  });

  it.each(["mute", "leave"])("stops a late camera after %s", async action => {
    const { manager } = setupManager();
    media.preferences.set("pixeloffice.camera.enabled", "false");
    await manager.join("c", "video");
    const pending = delayed<FakeMediaStream>();
    media.capture.mockReturnValueOnce(pending.promise);
    manager.setCamEnabled(true);
    if (action === "mute") manager.setCamEnabled(false);
    else manager.leave();
    const cam = new FakeTrack("video");
    pending.resolve(new FakeMediaStream([cam]));
    await settle();
    expect(manager.isCamEnabled()).toBe(false);
    expect(cam.stop).toHaveBeenCalledOnce();
    manager.leave();
  });

  it("starts audio without a muted video track and detaches an unstarted camera when a peer leaves", async () => {
    const { manager, events } = setupManager();
    await manager.join("c", "video");
    manager.setPeers(["b"]);
    const [pc] = FakePeerConnection.instances;
    const receive = (track: FakeTrack) => pc.ontrack!.call(
      pc as unknown as RTCPeerConnection, { track } as unknown as RTCTrackEvent,
    );
    const microphone = new FakeTrack();
    const camera = Object.assign(new FakeTrack("video"), { muted: true, onunmute: null as (() => void) | null });
    receive(camera);
    expect(events.onRemoteStream).not.toHaveBeenCalled();
    receive(microphone);
    const attached = events.onRemoteStream.mock.calls[0][1] as FakeMediaStream;
    expect(attached.getTracks()).toEqual([microphone]);
    camera.onunmute!();
    expect(attached.getTracks()).toEqual([microphone, camera]);
    expect(camera.onunmute).toBeNull();
    const late = Object.assign(new FakeTrack("video"), { muted: true, onunmute: null as (() => void) | null });
    receive(late);
    const wake = late.onunmute!;
    manager.setPeers([]);
    expect(late.onunmute).toBeNull();
    wake();
    expect(events.onRemoteStream).toHaveBeenCalledTimes(2);
    manager.leave();
  });

  it("allows a camera-only permission prompt to expire without silencing an existing conversation", async () => {
    const { manager, events } = setupManager();
    media.preferences.set("pixeloffice.camera.enabled", "false");
    await manager.join("c", "video");
    const pending = delayed<FakeMediaStream>();
    media.capture.mockReturnValueOnce(pending.promise);
    manager.setCamEnabled(true);
    await vi.advanceTimersByTimeAsync(46_000);
    expect(manager.isMicEnabled()).toBe(true);
    expect(manager.wantsCamera()).toBe(false);
    expect(events.onFailure).not.toHaveBeenCalled();
    manager.setCamEnabled(true);
    await settle();
    expect(manager.isCamEnabled()).toBe(true);
    const old = new FakeTrack("video");
    pending.resolve(new FakeMediaStream([old]));
    await settle();
    expect(old.stop).toHaveBeenCalledOnce();
    expect(manager.isCamEnabled()).toBe(true);
    manager.leave();
  });
});
