import type { MediaOwner, MediaTransport, Roster } from "./transport";

const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];
const QUEUE_LIMIT = 64;
const DISCONNECT_GRACE_MS = 5_000;
const SETUP_LIMIT_MS = 60_000;

interface Peer {
  id: string;
  membership?: string;
  pc: RTCPeerConnection;
  stream: MediaStream;
  waiting: Set<MediaStreamTrack>;
  video?: RTCRtpSender;
  remote: boolean;
  ice: RTCIceCandidateInit[];
  work: Promise<void>;
  queued: number;
  setup?: ReturnType<typeof setTimeout>;
  grace?: ReturnType<typeof setTimeout>;
}

/** One negotiation per roster entry. A new admission gets a new connection
 * even when the call and the two office sessions have the same IDs. */
export class Mesh implements MediaTransport {
  private readonly peers = new Map<string, Peer>();
  // An established counterpart cannot answer a unilateral new offer. A
  // failed pair stays closed until one side has a fresh admission.
  private readonly unavailable = new Map<string, string | undefined>();

  failedPeer(id: string): boolean {
    return this.unavailable.has(id);
  }

  constructor(private readonly owner: MediaOwner) {}

  private current(p: Peer): boolean {
    return this.owner.current() && this.peers.get(p.id) === p;
  }

  reconcile(roster: Roster): void {
    for (const p of this.peers.values()) {
      if (!roster.has(p.id) || roster.get(p.id) !== p.membership) this.remove(p);
    }
    for (const [id, membership] of this.unavailable) {
      if (!roster.has(id) || roster.get(id) !== membership) this.unavailable.delete(id);
    }
    for (const [id, membership] of roster) {
      if (!this.peers.has(id) && !this.unavailable.has(id)) this.open(id, membership);
    }
  }

  private open(id: string, membership?: string): void {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const p: Peer = {
      id, membership, pc, stream: new MediaStream(), waiting: new Set(), remote: false, ice: [],
      work: Promise.resolve(), queued: 0,
    };
    this.peers.set(id, p);
    p.setup = setTimeout(() => this.failed(p), SETUP_LIMIT_MS);
    pc.onicecandidate = event => {
      if (event.candidate && this.current(p)) this.send(p, { candidate: event.candidate.toJSON() });
    };
    pc.ontrack = event => {
      if (!this.current(p)) return;
      // A negotiated but unused camera can stay muted indefinitely. Adding it
      // to srcObject now stalls playback of the working microphone in Chrome.
      const track = event.track;
      const attach = () => {
        p.waiting.delete(track);
        track.onunmute = null;
        if (!this.current(p) || track.readyState === "ended") return;
        p.stream.addTrack(track);
        this.owner.remote(id, p.stream);
      };
      if (track.muted) {
        p.waiting.add(track);
        track.onunmute = attach;
      } else attach();
    };
    pc.onconnectionstatechange = () => {
      if (!this.current(p)) return;
      switch (pc.connectionState) {
        case "connected":
          clearTimeout(p.setup);
          clearTimeout(p.grace);
          p.grace = undefined;
          break;
        case "disconnected":
          p.grace ??= setTimeout(() => {
            p.grace = undefined;
            if (pc.connectionState === "disconnected") this.failed(p);
          }, DISCONNECT_GRACE_MS);
          break;
        case "closed":
        case "failed":
          this.failed(p);
      }
    };

    const { local, self, kind } = this.owner;
    for (const track of local.getTracks()) {
      const sender = pc.addTrack(track, local);
      if (track.kind === "video") p.video = sender;
    }
    if (self < id) {
      // Reserve a negotiated sender without opening the camera. An answerer
      // must reuse the offered transceiver after applying the remote SDP.
      if (kind === "video" && !p.video) {
        p.video = pc.addTransceiver("video", { direction: "sendrecv", streams: [local] }).sender;
      }
      this.enqueue(p, () => this.describe(p, "offer"));
    }
  }

  private send(p: Peer, data: unknown): void {
    if (this.current(p)) this.owner.send(p.id, data, {
      callId: this.owner.callId, fromMembership: this.owner.membership, toMembership: p.membership,
    });
  }

  private async describe(p: Peer, type: "answer" | "offer"): Promise<void> {
    const sdp = type === "offer" ? await p.pc.createOffer() : await p.pc.createAnswer();
    if (!this.current(p)) return;
    await p.pc.setLocalDescription(sdp);
    this.send(p, { sdp: p.pc.localDescription });
  }

  private enqueue(p: Peer, run: () => Promise<void>): void {
    if (p.queued >= QUEUE_LIMIT) return;
    p.queued++;
    p.work = p.work.then(async () => {
      if (this.current(p)) await run();
    }).catch(() => this.failed(p)).finally(() => { p.queued--; });
  }

  receive(id: string, data: unknown): void {
    const p = this.peers.get(id);
    if (!p || !data || typeof data !== "object") return;
    const { sdp, candidate } = data as { sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit };
    if (sdp) {
      const type = this.owner.self < id ? "answer" : "offer";
      if (sdp.type !== type || typeof sdp.sdp !== "string" || p.remote) return;
      this.enqueue(p, async () => {
        if (p.remote) return;
        await p.pc.setRemoteDescription(sdp);
        if (!this.current(p)) return;
        p.remote = true;
        if (type === "offer") {
          if (this.owner.kind === "video" && !p.video) {
            const video = p.pc.getTransceivers().find(t => t.receiver.track.kind === "video");
            if (video) {
              video.direction = "sendrecv";
              p.video = video.sender;
              const [track] = this.owner.local.getVideoTracks();
              if (track) await p.video.replaceTrack(track);
              if (!this.current(p)) return;
            }
          }
          await this.describe(p, "answer");
        }
        for (const entry of p.ice.splice(0)) {
          if (!this.current(p)) return;
          await this.candidate(p, entry);
        }
      });
    } else if (typeof candidate?.candidate === "string") {
      this.enqueue(p, async () => {
        if (p.remote) await this.candidate(p, candidate);
        else if (p.ice.length < QUEUE_LIMIT) p.ice.push(candidate);
      });
    }
  }

  private async candidate(p: Peer, candidate: RTCIceCandidateInit): Promise<void> {
    try { await p.pc.addIceCandidate(candidate); } catch { /* other ICE paths may still work */ }
  }

  async addCamera(track: MediaStreamTrack): Promise<void> {
    await Promise.all(Array.from(this.peers.values(), async p => {
      if (!p.video && !p.remote) return; // attached when handling the offer
      try {
        if (!p.video) throw new Error();
        await p.video.replaceTrack(track);
      } catch {
        if (this.current(p)) throw new Error("Camera unavailable");
      }
    }));
  }

  private failed(p: Peer): void {
    if (!this.current(p)) return;
    this.unavailable.set(p.id, p.membership);
    this.remove(p);
    if (this.peers.size) this.owner.error("One participant disconnected. Leave and rejoin to reconnect with them.");
    else this.owner.fail("Media connection lost. Please start a new call.");
  }

  private remove(p: Peer): void {
    this.peers.delete(p.id);
    clearTimeout(p.setup);
    clearTimeout(p.grace);
    p.ice.length = 0;
    for (const track of p.waiting) track.onunmute = null;
    p.waiting.clear();
    p.pc.ontrack = p.pc.onicecandidate = p.pc.onconnectionstatechange = null;
    p.pc.close();
    if (this.owner.current()) this.owner.gone(p.id);
  }

  close(): void {
    this.unavailable.clear();
    for (const p of this.peers.values()) this.remove(p);
  }
}
