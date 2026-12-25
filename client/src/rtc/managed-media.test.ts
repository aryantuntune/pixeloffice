import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fakeMedia, clearMedia, delayed, stream, setupManager, settle, FakePeerConnection, FakeTrack, FakeMediaStream,
} from "./media.fixture";

const service = "wss://media.example.test";
const config = { enabled: true, url: service };
const grant = { url: service, token: "synthetic-response" };
const ok = (value: unknown) => ({ ok: true, json: async () => value });

let connecting: Promise<void>;
let publishing: Promise<void>;
let disconnecting: Promise<void>;

type Callback = (...args: unknown[]) => void;
class FakeRoom {
  static readonly instances: FakeRoom[] = [];
  readonly events = new Map<string, Callback>();
  readonly remoteParticipants = new Map<string, object>();
  constructor() { FakeRoom.instances.push(this); }
  on(event: string, fn: Callback) { this.events.set(event, fn); }
  off(event: string, fn: Callback) {
    if (this.events.get(event) === fn) this.events.delete(event);
  }
  connect = vi.fn(() => connecting);
  disconnect = vi.fn(() => disconnecting);
  localParticipant = {
    publishTrack: vi.fn((_track: FakeTrack, _options: { source: string }) => publishing),
    unpublishTrack: vi.fn(async (_track: FakeTrack) => {}),
  };
}

vi.mock("livekit-client", () => ({
  Room: FakeRoom,
  RoomEvent: {
    Disconnected: "disconnected", ParticipantDisconnected: "departed", ParticipantConnected: "arrived",
    TrackPublished: "published", TrackSubscribed: "subscribed", TrackUnsubscribed: "unsubscribed",
  },
  Track: { Source: { Microphone: "microphone", Camera: "camera" } },
}));

describe("configured call service", () => {
  let media: ReturnType<typeof fakeMedia>;
  beforeEach(async () => {
    await import("./managed-media");
    media = fakeMedia();
    FakeRoom.instances.length = 0;
    connecting = publishing = disconnecting = Promise.resolve();
    media.request.mockImplementation(async () =>
      ok(media.request.mock.calls.length % 2 === 1 ? config : grant));
  });
  afterEach(() => {
    clearMedia();
    expect(FakePeerConnection.instances).toHaveLength(0);
  });

  it.each(["config", "grant"])("ignores a delayed %s body, including new calls with the same ID", async step => {
    const { manager, events } = setupManager();
    const body = delayed<unknown>();
    if (step === "grant") media.request.mockResolvedValueOnce(ok(config));
    media.request.mockResolvedValueOnce({ ok: true, json: () => body.promise });
    const first = manager.join("c", "video", "old");
    manager.setPeers(["b"]);
    await settle();
    manager.leave();
    media.request.mockResolvedValueOnce(ok(config)).mockResolvedValueOnce(ok(grant));
    await manager.join("c", "audio", "new");
    body.resolve(step === "grant" ? grant : config);
    await first;
    expect(media.capture).toHaveBeenCalledOnce();
    expect(FakeRoom.instances).toHaveLength(1);
    expect(manager.isMicEnabled()).toBe(true);
    expect(events.onError).not.toHaveBeenCalled();
    manager.leave();
  });

  it.each([{}, { ...grant, url: "wss://other.example.test" }, { ...grant, token: "" }])(
    "fails the current call on inconsistent service responses without capturing",
    async body => {
      media.request.mockResolvedValueOnce(ok(config)).mockResolvedValueOnce(ok(body));
      const { manager, events } = setupManager();
      await manager.join("c", "audio");
      expect(events.onFailure).toHaveBeenCalledOnce();
      expect(events.onError.mock.calls).toEqual([["Could not start the call. Please try again."]]);
      expect(media.capture).not.toHaveBeenCalled();
      expect(manager.currentCallId()).toBeNull();
    },
  );

  it.each(["connect", "publish"])("retires the exact %s and ignores a late disconnect from the previous room", async step => {
    const { manager, events } = setupManager();
    const fence = delayed<void>(), disconnect = delayed<void>();
    if (step === "connect") connecting = fence.promise;
    else publishing = fence.promise;
    disconnecting = disconnect.promise;
    const tracks = stream();
    media.capture.mockResolvedValueOnce(tracks);
    const first = manager.join("same", "video", "first");
    await settle();
    const room = FakeRoom.instances[0];
    const stale = room.events.get("disconnected")!;
    const published = room.localParticipant.publishTrack.mock.calls.map(([track]) => track);
    expect(published.length).toBe(step === "connect" ? 0 : 2);
    manager.leave();
    expect(room.events.size).toBe(0);
    expect(room.disconnect).toHaveBeenCalledOnce();
    for (const track of [...tracks.getTracks(), ...published]) expect(track.readyState).toBe("ended");
    connecting = publishing = Promise.resolve();
    await manager.join("same", "audio", "second");
    fence.resolve();
    await first;
    stale();
    disconnect.resolve();
    await settle();
    expect(room.localParticipant.publishTrack.mock.calls).toHaveLength(published.length);
    expect(FakeRoom.instances[1].disconnect).not.toHaveBeenCalled();
    expect(events.onFailure).not.toHaveBeenCalled();
    expect(manager.isMicEnabled()).toBe(true);
    expect(manager.isCamEnabled()).toBe(false);
    manager.leave();
  });

  it("does not publish a muted source, ends pending copies immediately and applies the last requested setting", async () => {
    const { manager, events } = setupManager();
    media.preferences.set("pixeloffice.mic.enabled", "false");
    await manager.join("c", "audio");
    const room = FakeRoom.instances[0];
    const local = room.localParticipant;
    expect(local.publishTrack).not.toHaveBeenCalled();
    const pending = delayed<void>();
    local.publishTrack.mockReturnValueOnce(pending.promise);
    manager.setMicEnabled(true);
    await settle();
    const [old] = local.publishTrack.mock.calls[0];
    expect(manager.isMicEnabled()).toBe(false);
    manager.setMicEnabled(false);
    expect(old.readyState).toBe("ended");
    manager.setMicEnabled(true);
    manager.setMicEnabled(false);
    manager.setMicEnabled(true);
    pending.resolve();
    await settle();
    expect(local.unpublishTrack).toHaveBeenCalledWith(old);
    expect(local.publishTrack).toHaveBeenCalledTimes(2);
    expect(manager.isMicEnabled()).toBe(true);
    manager.setMicEnabled(false);
    expect(manager.isMicEnabled()).toBe(false);
    await settle();
    local.publishTrack.mockRejectedValueOnce(new Error("sensitive"));
    manager.setMicEnabled(true);
    await settle();
    expect(manager.isMicEnabled()).toBe(false);
    expect(events.onFailure).toHaveBeenCalledOnce();
    expect(JSON.stringify(events.onError.mock.calls)).not.toContain("sensitive");
    for (const [track] of local.publishTrack.mock.calls) expect(track.readyState).toBe("ended");
    expect(room.events.size).toBe(0);
  });

  it("subscribes to roster members and drops the exact stream on departure", async () => {
    const { manager, events } = setupManager();
    await manager.join("c", "audio");
    const room = FakeRoom.instances[0];
    const track = new FakeTrack();
    const pub = { track: { mediaStreamTrack: track }, isDesired: false, setSubscribed: vi.fn() };
    const p = { identity: "b", trackPublications: new Map([["audio", pub]]) };
    room.remoteParticipants.set("b", p);
    room.events.get("published")!();
    expect(pub.setSubscribed).not.toHaveBeenCalled();
    expect(events.onRemoteStream).not.toHaveBeenCalled();
    manager.setPeers(["b"]);
    expect(pub.setSubscribed).toHaveBeenCalledWith(true);
    expect(events.onRemoteStream).toHaveBeenCalledWith("b", expect.anything());
    room.events.get("departed")!({ ...p });
    expect(events.onRemoteGone).not.toHaveBeenCalled();
    pub.isDesired = true;
    manager.setPeers([]);
    expect(pub.setSubscribed).toHaveBeenCalledWith(false);
    expect(events.onRemoteGone).toHaveBeenCalledWith("b");
    room.events.get("subscribed")!();
    expect(events.onRemoteStream).toHaveBeenCalledOnce();
    room.events.get("disconnected")!();
    expect(events.onFailure).toHaveBeenCalledOnce();
    expect(manager.currentCallId()).toBeNull();
    expect(room.events.size).toBe(0);
  });

  it.each(["changed", "removed", "no-tracks", "departed"])(
    "quarantines a provider participant after %s until a distinct instance arrives", async path => {
      const { manager, events } = setupManager();
      await manager.join("c", "audio", "self");
      const room = FakeRoom.instances[0];
      const roster = (membership: string) => [{ sessionId: "b", name: "Other", membership }];
      const publication = () => ({
        track: { mediaStreamTrack: new FakeTrack() }, isDesired: true, setSubscribed: vi.fn(),
      });
      const pub = publication();
      const p = { identity: "b", trackPublications: new Map<string, typeof pub>() };
      if (path !== "no-tracks") p.trackPublications.set("audio", pub);
      manager.setPeers(roster("old"));
      room.remoteParticipants.set("b", p);
      room.events.get("arrived")!();
      const count = path === "no-tracks" ? 0 : 1;
      expect(events.onRemoteStream).toHaveBeenCalledTimes(count);
      if (path === "removed") manager.setPeers([]);
      if (path === "departed") room.events.get("departed")!(p);
      manager.setPeers(roster("new"));
      p.trackPublications.set("audio", pub);
      room.events.get("subscribed")!();
      expect(pub.setSubscribed).toHaveBeenCalledWith(false);
      expect(events.onRemoteGone).toHaveBeenCalledTimes(count);
      expect(events.onRemoteStream).toHaveBeenCalledTimes(count);
      const current = publication();
      room.remoteParticipants.set("b", { identity: "b", trackPublications: new Map([["audio", current]]) });
      room.events.get("arrived")!();
      room.events.get("departed")!(p);
      expect(events.onRemoteGone).toHaveBeenCalledTimes(count);
      expect(events.onRemoteStream).toHaveBeenCalledTimes(count + 1);
      expect(events.onRemoteStream.mock.calls.at(-1)![1].getTracks()).toEqual([current.track.mediaStreamTrack]);
      manager.leave();
    },
  );

  it.each(["access timeout", "publication timeout", "cancel", "device loss"].flatMap(
    cause => [true, false].map(succeeds => ({ cause, succeeds })),
  ))("retires both camera tracks on $cause even on late publication (success=$succeeds)", async ({ cause, succeeds }) => {
    media.preferences.set("pixeloffice.camera.enabled", "false");
    const { manager, events } = setupManager();
    await manager.join("room", "video");
    const local = FakeRoom.instances[0].localParticipant;
    const [mic] = local.publishTrack.mock.calls[0];
    const capture = delayed<ReturnType<typeof stream>>();
    const publish = delayed<void>();
    media.capture.mockReturnValueOnce(capture.promise);
    local.publishTrack.mockReturnValueOnce(publish.promise);
    manager.setCamEnabled(true);
    if (cause === "access timeout") await vi.advanceTimersByTimeAsync(40_000);
    const original = new FakeTrack("video");
    capture.resolve(new FakeMediaStream([original]));
    await settle();
    const [copy] = local.publishTrack.mock.calls[1];
    expect(copy).not.toBe(original);
    expect(copy.readyState).toBe("live");

    if (cause === "cancel") manager.setCamEnabled(false);
    else if (cause === "device loss") original.end();
    else await vi.advanceTimersByTimeAsync(cause === "access timeout" ? 5_010 : 15_010);
    expect(original.readyState).toBe("ended");
    expect(copy.readyState).toBe("ended");
    expect(mic.readyState).toBe("live");
    await settle();
    expect(manager.wantsCamera()).toBe(false);
    expect(manager.isCamEnabled()).toBe(false);
    expect(manager.isMicEnabled()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // A retry must work before the old SDK promise settles.
    manager.setCamEnabled(true);
    await settle();
    expect(manager.isCamEnabled()).toBe(true);
    const [fresh] = local.publishTrack.mock.calls[2];
    if (succeeds) publish.resolve();
    else publish.reject(new Error("untrusted SDK detail"));
    await vi.advanceTimersByTimeAsync(46_000);
    expect(local.unpublishTrack.mock.calls).toEqual(succeeds ? [[copy]] : []);
    expect(copy.readyState).toBe("ended");
    expect(fresh.readyState).toBe("live");
    expect(manager.isCamEnabled()).toBe(true);
    expect(manager.isMicEnabled()).toBe(true);
    expect(events.onFailure).not.toHaveBeenCalled();
    manager.leave();
    expect(fresh.readyState).toBe("ended");
    expect(mic.readyState).toBe("ended");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the microphone after a rejected camera publication and allows explicit retry", async () => {
    media.preferences.set("pixeloffice.camera.enabled", "false");
    const { manager, events } = setupManager();
    await manager.join("room", "video");
    const local = FakeRoom.instances[0].localParticipant;
    local.publishTrack.mockRejectedValueOnce(new Error("SDK detail"));
    manager.setCamEnabled(true);
    await settle();
    expect(local.publishTrack.mock.calls[1][0].readyState).toBe("ended");
    expect(manager.isCamEnabled()).toBe(false);
    expect(manager.isMicEnabled()).toBe(true);
    expect(events.onFailure).not.toHaveBeenCalled();
    manager.setCamEnabled(true);
    await settle();
    expect(manager.isCamEnabled()).toBe(true);
    manager.setCamEnabled(false);
    const [copy] = local.publishTrack.mock.calls[2];
    expect(copy.readyState).toBe("ended");
    expect(local.unpublishTrack).toHaveBeenCalledWith(copy);
    manager.leave();
  });

  it("stops a timed-out toggle and disposes its late result", async () => {
    media.preferences.set("pixeloffice.mic.enabled", "false");
    const { manager, events } = setupManager();
    await manager.join("c", "audio");
    const room = FakeRoom.instances[0];
    const delay = delayed<void>();
    room.localParticipant.publishTrack.mockReturnValueOnce(delay.promise);
    manager.setMicEnabled(true);
    await vi.advanceTimersByTimeAsync(15_010);
    const [copy] = room.localParticipant.publishTrack.mock.calls[0];
    expect(copy.readyState).toBe("ended");
    expect(manager.currentCallId()).toBeNull();
    expect(events.onFailure).toHaveBeenCalledOnce();
    delay.resolve();
    await settle();
    expect(events.onFailure).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
