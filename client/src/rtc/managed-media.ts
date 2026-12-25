import { Room, RoomEvent, Track, type RemoteParticipant } from "livekit-client";
import type { MediaOwner, MediaTransport, Roster } from "./transport";

type Sender = {
  copy?: MediaStreamTrack;
  published?: MediaStreamTrack;
  pending?: Promise<void>;
  timeout?: ReturnType<typeof setTimeout>;
};

interface Remote {
  participant: RemoteParticipant;
  membership?: string;
  stream?: MediaStream;
}

/** Loaded only for configured calls. The SDK receives disposable copies of
 * already-authorized media, never permission to capture on our behalf. */
export class ManagedMedia implements MediaTransport {
  // Tiles use MediaStream.srcObject. Adaptive mode requires SDK attach()
  // visibility observers and can otherwise keep the video paused forever.
  private readonly room = new Room({ adaptiveStream: false, dynacast: true });
  private readonly remote = new Map<string, Remote>();
  private readonly retired = new WeakSet<RemoteParticipant>();
  private readonly senders = new Map<MediaStreamTrack, Sender>();
  private connected = false;

  constructor(private readonly owner: MediaOwner) {}

  async start(url: string, token: string): Promise<void> {
    const { room, owner } = this;
    room.on(RoomEvent.Disconnected, this.disconnected);
    room.on(RoomEvent.ParticipantConnected, this.refresh);
    room.on(RoomEvent.TrackPublished, this.refresh);
    room.on(RoomEvent.TrackSubscribed, this.refresh);
    room.on(RoomEvent.TrackUnsubscribed, this.refresh);
    room.on(RoomEvent.ParticipantDisconnected, this.departed);
    try {
      await room.connect(url, token, { autoSubscribe: false });
      if (!owner.current()) return;
      this.connected = true;
      this.reconcile(owner.roster);
      await Promise.all(owner.local.getTracks().map(track => this.sync(track)));
    } finally {
      // A provider can finish connecting after a disconnect request.
      if (!owner.current()) this.disconnect();
    }
  }

  private disconnected = () => {
    if (this.owner.current()) this.owner.fail("The call service disconnected.");
  };
  private refresh = () => {
    if (this.owner.current()) this.reconcile(this.owner.roster);
  };
  private departed = (participant: RemoteParticipant) => {
    if (!this.owner.current()) return;
    this.retired.add(participant);
    const active = this.remote.get(participant.identity);
    if (active?.participant === participant) this.retire(participant.identity, active);
  };

  private retire(id: string, entry: Remote): void {
    this.retired.add(entry.participant);
    this.remote.delete(id);
    if (entry.stream) this.owner.gone(id);
  }

  reconcile(roster: Roster): void {
    if (!this.owner.current()) return;
    // A provider instance is bound even if no track has been published.
    // Never reassign it to someone returning under the same office session.
    for (const [id, entry] of this.remote) {
      if (this.room.remoteParticipants.get(id) !== entry.participant ||
          !roster.has(id) || roster.get(id) !== entry.membership) this.retire(id, entry);
    }
    for (const [id, participant] of this.room.remoteParticipants) {
      let entry = this.remote.get(id);
      if (!entry && roster.has(id) && !this.retired.has(participant)) {
        entry = { participant, membership: roster.get(id) };
        this.remote.set(id, entry);
      }
      if (!this.connected) continue;
      const tracks = new Set<MediaStreamTrack>();
      for (const pub of participant.trackPublications.values()) {
        if (pub.isDesired !== !!entry) pub.setSubscribed(!!entry);
        const track = pub.track?.mediaStreamTrack;
        if (entry && track && track.readyState !== "ended") tracks.add(track);
      }
      if (!entry) continue;
      if (!tracks.size) {
        if (entry.stream) {
          entry.stream = undefined;
          this.owner.gone(id);
        }
        continue;
      }
      const stream = entry.stream ?? new MediaStream();
      const old = stream.getTracks();
      for (const t of old) if (!tracks.has(t)) stream.removeTrack(t);
      for (const t of tracks) if (!old.includes(t)) stream.addTrack(t);
      if (!entry.stream) {
        entry.stream = stream;
        this.owner.remote(id, stream);
      }
    }
  }

  ready(track: MediaStreamTrack): boolean {
    const sender = this.senders.get(track);
    return !!sender?.copy && sender.copy === sender.published && sender.copy.readyState !== "ended";
  }

  addCamera(track: MediaStreamTrack): Promise<void> {
    return this.sync(track);
  }

  /** Mute takes effect synchronously, even while publish is awaiting the SFU.
   * Coalesce rapid changes into one serialized publisher per source. */
  async sync(track: MediaStreamTrack): Promise<void> {
    if (!this.connected) return;
    const sender: Sender = this.senders.get(track) ?? {};
    this.senders.set(track, sender);
    if (!track.enabled) {
      sender.copy?.stop();
      sender.copy = undefined;
    }
    if (sender.pending) return sender.pending;
    sender.timeout = setTimeout(() => {
      if (this.owner.current()) this.owner.fail("The call service did not confirm a media change.");
    }, 15_000);
    sender.pending = Promise.resolve().then(() => this.update(track, sender)).finally(() => {
      clearTimeout(sender.timeout);
      sender.pending = undefined;
      if (track.readyState === "ended" && !sender.copy) this.senders.delete(track);
    });
    return sender.pending;
  }

  private async update(track: MediaStreamTrack, sender: Sender): Promise<void> {
    const local = this.room.localParticipant;
    while (this.owner.current()) {
      if (sender.published && sender.published !== sender.copy) {
        await local.unpublishTrack(sender.published);
        sender.published = undefined;
      } else if (track.enabled && track.readyState !== "ended" && !sender.copy) {
        const copy = sender.copy = track.clone();
        try {
          await local.publishTrack(copy, {
            source: copy.kind === "audio" ? Track.Source.Microphone : Track.Source.Camera,
          });
          sender.published = copy;
        } catch {
          copy.stop();
          if (sender.copy === copy) {
            sender.copy = undefined;
            throw new Error("Publication failed");
          }
        } finally {
          if (!this.owner.current()) {
            copy.stop();
            this.disconnect();
          }
        }
      } else return;
    }
  }

  private disconnect(): void {
    void this.room.disconnect().catch(() => { /* nothing left locally to release */ });
  }

  close(): void {
    this.connected = false;
    const { room } = this;
    room.off(RoomEvent.Disconnected, this.disconnected);
    room.off(RoomEvent.ParticipantConnected, this.refresh);
    room.off(RoomEvent.TrackPublished, this.refresh);
    room.off(RoomEvent.TrackSubscribed, this.refresh);
    room.off(RoomEvent.TrackUnsubscribed, this.refresh);
    room.off(RoomEvent.ParticipantDisconnected, this.departed);
    for (const sender of this.senders.values()) {
      clearTimeout(sender.timeout);
      sender.copy?.stop();
    }
    this.senders.clear();
    this.remote.clear();
    this.disconnect();
  }
}
