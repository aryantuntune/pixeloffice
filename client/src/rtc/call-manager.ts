import { mediaServerUrl, type CallParticipantInfo, RtcCallKind, RtcMembership } from "@pixeloffice/shared";
import { Mesh } from "./mesh";
import { stopTracks, type MediaOwner, type MediaTransport } from "./transport";

const SETUP_LIMIT_MS = 45_000;
const EARLY_LIMIT = 64;

export interface SwitchSettings {
  readonly mic: boolean;
  readonly cam: boolean;
}

export interface CallManagerEvents {
  onRemoteStream(peerId: string, stream: MediaStream): void;
  onRemoteGone(peerId: string): void;
  onLocalStream(stream: MediaStream, kind: RtcCallKind): void;
  onMediaState(state: { mic: boolean; cam: boolean }): void;
  onError(message: string): void;
  /** The current admission failed. The session owns the single Leave. */
  onFailure?(): void;
}

export interface CallManagerDeps {
  selfId(): string;
  fetchBase?: string;
  sendSignal(to: string, data: unknown, stamp: RtcMembership): void;
  events: CallManagerEvents;
}

interface Signal {
  from: string;
  data: unknown;
  stamp: RtcMembership;
}

interface Attempt {
  callId: string;
  self: string;
  membership?: string;
  kind: RtcCallKind;
  controller: AbortController;
  roster: Map<string, string | undefined>;
  hasRoster: boolean;
  early: Signal[];
  transport?: MediaTransport;
  local?: MediaStream;
  timeout?: ReturnType<typeof setTimeout>;
  cameraTimeout?: ReturnType<typeof setTimeout>;
  ready: boolean;
  mic: boolean;
  cam: boolean;
}

function preference(key: "mic" | "camera"): boolean {
  try { return localStorage.getItem("pixeloffice." + key + ".enabled") !== "false"; }
  catch { return true; }
}

function remember(key: "mic" | "camera", value: boolean): void {
  try { localStorage.setItem("pixeloffice." + key + ".enabled", String(value)); }
  catch { /* private browsing */ }
}

function matches(a: Attempt, { from, stamp }: Signal): boolean {
  if (stamp.callId !== undefined && stamp.callId !== a.callId) return false;
  if (stamp.toMembership !== a.membership || !a.roster.has(from)) return false;
  return stamp.fromMembership === a.roster.get(from);
}

/** Only this layer can acquire device tracks. Every continuation belongs to
 * an attempt object. A reused call ID is never an ownership check. */
export class CallManager {
  private active?: Attempt;
  constructor(private readonly deps: CallManagerDeps) {}

  currentCallId(): string | null { return this.active?.callId ?? null; }
  failedPeer(id: string): boolean { return this.active?.transport?.failedPeer?.(id) ?? false; }
  wantsMic(): boolean { return !!this.active?.mic; }
  wantsCamera(): boolean { return !!this.active?.cam; }
  isMicEnabled(): boolean { return this.enabled(this.active?.local?.getAudioTracks()[0]); }
  isCamEnabled(): boolean {
    return !this.active?.cameraTimeout && this.enabled(this.active?.local?.getVideoTracks()[0]);
  }

  private enabled(track?: MediaStreamTrack): boolean {
    return !!(this.active?.ready && track?.enabled && track.readyState !== "ended" &&
      (this.active.transport?.ready?.(track) ?? true));
  }

  private changed(a: Attempt): void {
    if (this.active === a) this.deps.events.onMediaState({ mic: this.isMicEnabled(), cam: this.isCamEnabled() });
  }

  async join(callId: string, kind: RtcCallKind, membership?: string, source?: SwitchSettings): Promise<void> {
    if (this.active?.callId === callId && this.active.membership === membership) return;
    // Prefer the live controls. If the previous transport already ended,
    // keep the submitted Switch choices instead of reading another tab's settings.
    const mic = this.active?.mic ?? source?.mic ?? preference("mic");
    const cam = kind === "video" && (this.active?.cam ?? source?.cam ?? preference("camera"));
    this.leave();
    const a: Attempt = {
      callId, membership, kind, self: this.deps.selfId(), controller: new AbortController(),
      roster: new Map(), hasRoster: false, early: [], ready: false,
      mic, cam,
    };
    this.active = a;
    a.timeout = setTimeout(() => this.fail(a, "Call setup timed out. Please try again."), SETUP_LIMIT_MS);
    try {
      const config = await this.request(a, "/config");
      if (a !== this.active) return;
      const url = mediaServerUrl(config?.url);
      if (!(config?.enabled === false && config.url === undefined) && !(config?.enabled === true && url)) {
        throw new Error();
      }
      let auth: { token: string; url: string } | undefined;
      if (url) {
        const result = await this.request(a, "/token", { room: "call-" + callId, identity: a.self });
        if (a !== this.active) return;
        if (mediaServerUrl(result?.url) !== url || typeof result.token !== "string" || !result.token.trim()) throw new Error();
        auth = { token: result.token, url };
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        this.fail(a, "Calls require microphone access over HTTPS or localhost.");
        return;
      }
      const local = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: a.cam,
      });
      if (a !== this.active) return stopTracks(local);
      a.local = local;
      if (!local.getAudioTracks().some(t => t.readyState !== "ended")) throw new Error();
      for (const track of local.getTracks()) this.own(a, track);
      const owner = this.owner(a, local);
      if (auth) {
        const { ManagedMedia } = await import("./managed-media");
        if (!owner.current()) return;
        const transport = a.transport = new ManagedMedia(owner);
        await transport.start(auth.url, auth.token);
        if (!owner.current()) return;
      } else {
        a.transport = new Mesh(owner);
        a.transport.reconcile(a.roster);
      }
      this.flush(a);
      clearTimeout(a.timeout);
      a.ready = true;
      this.deps.events.onLocalStream(local, kind);
      this.changed(a);
      if (a.cam && !local.getVideoTracks().length) void this.acquireCamera(a);
    } catch (err) {
      this.fail(a, mediaError(err));
    }
  }

  private owner(a: Attempt, local: MediaStream): MediaOwner {
    const { events } = this.deps;
    return {
      self: a.self, callId: a.callId, membership: a.membership, kind: a.kind, local, roster: a.roster,
      current: () => this.active === a,
      send: (to, data, stamp) => this.deps.sendSignal(to, data, stamp),
      remote: (id, stream) => events.onRemoteStream(id, stream),
      gone: id => events.onRemoteGone(id),
      error: message => events.onError(message),
      cameraFailed: track => this.cameraLost(a, track, "Camera unavailable. You can keep talking."),
      fail: message => this.fail(a, message),
    };
  }

  private async request(a: Attempt, path: string, body?: object): Promise<Record<string, unknown>> {
    const response = await fetch((this.deps.fetchBase ?? "") + "/api/livekit" + path, {
      signal: a.controller.signal, cache: "no-store",
      ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!response.ok || a !== this.active) throw new Error();
    return response.json();
  }

  private flush(a: Attempt): void {
    if (!a.transport || !a.hasRoster) return;
    for (const entry of a.early.splice(0)) {
      if (matches(a, entry)) a.transport.receive?.(entry.from, entry.data);
    }
  }

  setPeers(peers: readonly (string | CallParticipantInfo)[]): void {
    const a = this.active;
    if (!a) return;
    a.roster.clear();
    a.hasRoster = true;
    for (const peer of peers) {
      const id = typeof peer === "string" ? peer : peer.sessionId;
      if (id && id !== a.self) a.roster.set(id, typeof peer === "string" ? undefined : peer.membership);
    }
    a.early = a.early.filter(entry => matches(a, entry));
    try {
      a.transport?.reconcile(a.roster);
      this.flush(a);
    } catch { this.fail(a, "Could not set up the media connection."); }
  }

  handleSignal(from: string, data: unknown, stamp: RtcMembership = {}): void {
    const a = this.active;
    if (!a || !from || from === a.self || !data || typeof data !== "object") return;
    const entry = { from, data, stamp };
    if (a.hasRoster && !matches(a, entry)) return;
    if (!a.transport || !a.hasRoster) {
      if (a.early.length < EARLY_LIMIT) a.early.push(entry);
      return;
    }
    a.transport.receive?.(from, data);
  }

  private own(a: Attempt, track: MediaStreamTrack): void {
    const audio = track.kind === "audio";
    track.enabled = audio ? a.mic : a.cam;
    track.onended = () => {
      if (a !== this.active) return;
      if (audio) return this.fail(a, "Microphone disconnected.");
      this.cameraLost(a, track, "Camera disconnected.");
    };
  }

  private releaseCamera(a: Attempt, track: MediaStreamTrack): void {
    track.onended = null;
    track.enabled = false;
    a.transport?.revokeCamera?.(track);
    if (track.readyState !== "ended") track.stop();
    a.local?.removeTrack(track);
  }

  private cameraLost(a: Attempt, track: MediaStreamTrack, message: string): void {
    if (a !== this.active || !a.local?.getVideoTracks().includes(track)) return;
    a.cam = false;
    this.releaseCamera(a, track);
    this.changed(a);
    this.deps.events.onError(message);
  }

  setMicEnabled(on: boolean): void {
    const a = this.active;
    if (!a) return;
    remember("mic", a.mic = on);
    this.apply(a, a.local?.getAudioTracks()[0]);
  }

  setCamEnabled(on: boolean): void {
    const a = this.active;
    if (!a || a.kind !== "video") return;
    remember("camera", a.cam = on);
    const track = a.local?.getVideoTracks()[0];
    if (!on && track && a.transport?.revokeCamera) {
      this.releaseCamera(a, track);
      return this.changed(a);
    }
    this.apply(a, track);
    if (on && !track && a.ready) void this.acquireCamera(a);
  }

  private apply(a: Attempt, track?: MediaStreamTrack): void {
    if (track) {
      track.enabled = track.kind === "audio" ? a.mic : a.cam;
      if (a.transport?.sync) {
        void a.transport.sync(track).then(() => this.changed(a), () => this.fail(a, "Could not update call media."));
      }
    }
    this.changed(a);
  }

  private async acquireCamera(a: Attempt): Promise<void> {
    if (a !== this.active || !a.local || !a.transport || a.cameraTimeout) return;
    let camera: MediaStream | undefined;
    const releaseCamera = () => {
      if (!camera) return;
      for (const track of camera.getTracks()) this.releaseCamera(a, track);
      camera = undefined;
    };
    const timeout = a.cameraTimeout = setTimeout(() => {
      if (this.active !== a || a.cameraTimeout !== timeout) return;
      releaseCamera();
      a.cameraTimeout = undefined;
      if (a.cam) {
        a.cam = false;
        this.deps.events.onError("Camera access timed out. You can keep talking.");
        this.changed(a);
      }
    }, SETUP_LIMIT_MS);
    try {
      camera = await navigator.mediaDevices.getUserMedia({ video: true });
      if (a !== this.active || a.cameraTimeout !== timeout || !a.cam) return stopTracks(camera);
      const [track] = camera.getVideoTracks();
      if (!track || track.readyState === "ended") throw new Error();
      this.own(a, track);
      a.local.addTrack(track);
      await a.transport.addCamera(track);
      if (a === this.active && a.cameraTimeout === timeout && a.cam && track.readyState === "live") {
        this.deps.events.onLocalStream(a.local, a.kind);
      }
    } catch {
      releaseCamera();
      if (a === this.active && a.cameraTimeout === timeout && a.cam) {
        a.cam = false;
        this.deps.events.onError("Camera unavailable. Check permissions and try again.");
      }
    } finally {
      if (a.cameraTimeout === timeout) {
        clearTimeout(timeout);
        a.cameraTimeout = undefined;
        this.changed(a);
        // Device loss clears cam and removes the track. Only a fresh click
        // during the pending replacement can set cam again in this state.
        if (this.active === a && a.cam && !a.local.getVideoTracks().length) {
          void this.acquireCamera(a);
        }
      }
    }
  }

  private fail(a: Attempt, message: string): void {
    if (a !== this.active) return;
    this.leave();
    this.deps.events.onFailure?.();
    this.deps.events.onError(message);
  }

  leave(): void {
    const a = this.active;
    if (!a) return;
    this.active = undefined;
    clearTimeout(a.timeout);
    clearTimeout(a.cameraTimeout);
    a.controller.abort();
    a.early.length = 0;
    a.roster.clear();
    if (a.local) {
      for (const track of a.local.getTracks()) track.onended = null;
      stopTracks(a.local);
    }
    a.transport?.close();
  }
}

function mediaError(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "Microphone or camera permission denied.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone or camera found.";
  return "Could not start the call. Please try again.";
}
