import { vi } from "vitest";
import { CallManager } from "./call-manager";

export class FakeTrack extends EventTarget {
  enabled = true;
  muted = false;
  readyState: MediaStreamTrackState = "live";
  onended: (() => void) | null = null;
  onunmute: (() => void) | null = null;
  constructor(readonly kind: "audio" | "video" = "audio") { super(); }
  stop = vi.fn(() => { this.readyState = "ended"; });
  clone = vi.fn((): FakeTrack => new FakeTrack(this.kind));
  end(): void { this.readyState = "ended"; this.onended?.(); this.dispatchEvent(new Event("ended")); }
}

export class FakeMediaStream extends EventTarget {
  constructor(private readonly tracks: FakeTrack[] = []) { super(); }
  getTracks(): FakeTrack[] { return [...this.tracks]; }
  getAudioTracks(): FakeTrack[] { return this.tracks.filter(t => t.kind === "audio"); }
  getVideoTracks(): FakeTrack[] { return this.tracks.filter(t => t.kind === "video"); }
  addTrack(track: FakeTrack): void { if (!this.tracks.includes(track)) this.tracks.push(track); }
  removeTrack(track: FakeTrack): void {
    const idx = this.tracks.indexOf(track);
    if (idx >= 0) this.tracks.splice(idx, 1);
  }
}

export function stream(video = true) {
  return new FakeMediaStream(video ? [new FakeTrack("audio"), new FakeTrack("video")] : [new FakeTrack()]);
}
export function delayed<T>() {
  let resolve!: (data: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
export const settle = () => vi.advanceTimersByTimeAsync(0);

export class FakeSender {
  constructor(public track?: FakeTrack) {}
  replaceTrack = vi.fn(async (track: FakeTrack) => { this.track = track; });
}

export class FakePeerConnection {
  static instances: FakePeerConnection[] = [];

  connectionState: RTCPeerConnectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate: RTCPeerConnection["onicecandidate"] = null;
  ontrack: RTCPeerConnection["ontrack"] = null;
  onconnectionstatechange: ((ev: Event) => void) | null = null;

  constructor() {
    FakePeerConnection.instances.push(this);
  }

  readonly senders: FakeSender[] = [];
  readonly transceiver = { receiver: { track: { kind: "video" } }, sender: new FakeSender(), direction: "recvonly" };
  getTransceivers = vi.fn(() => [this.transceiver]);
  addTransceiver = vi.fn((_kind: string, options: RTCRtpTransceiverInit) => {
    this.transceiver.direction = options.direction ?? "sendrecv";
    return this.transceiver;
  });
  addTrack = vi.fn((track: FakeTrack) => {
    const sender = new FakeSender(track);
    this.senders.push(sender);
    return sender;
  });
  close = vi.fn(() => {
    this.connectionState = "closed";
  });
  createOffer = vi.fn(async () => ({ type: "offer" as const, sdp: "offer" }));
  createAnswer = vi.fn(async () => ({ type: "answer" as const, sdp: "answer" }));
  setLocalDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
    this.localDescription = desc;
  });
  setRemoteDescription = vi.fn(async () => {});
  addIceCandidate = vi.fn(async () => {});

  setState(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.onconnectionstatechange?.(new Event("connectionstatechange"));
  }
}

export const setupManager = (self = "a") => {
  const events = {
    onRemoteStream: vi.fn(), onRemoteGone: vi.fn(), onMediaState: vi.fn(),
    onLocalStream: vi.fn(), onFailure: vi.fn(), onError: vi.fn(),
  };
  const sendSignal = vi.fn();
  const manager = new CallManager({ selfId: () => self, sendSignal, events });
  return { events, sendSignal, manager };
};
export function fakeMedia() {
  vi.useFakeTimers();
  FakePeerConnection.instances = [];
  vi.stubGlobal("MediaStream", FakeMediaStream);
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
  const capture = vi.fn(async (constraints: MediaStreamConstraints): Promise<FakeMediaStream> =>
    constraints.audio ? stream(!!constraints.video) : new FakeMediaStream([new FakeTrack("video")]));
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: capture } });
  const request = vi.fn(async (): Promise<{ ok: boolean; json(): Promise<unknown> }> =>
    ({ ok: true, json: async () => ({ enabled: false }) }));
  vi.stubGlobal("fetch", request);
  const preferences = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => preferences.get(key) ?? null,
    setItem: (key: string, value: string) => preferences.set(key, value),
  });
  return { capture, request, preferences };
}

export function clearMedia() {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}
