import type { RtcCallKind, RtcMembership } from "@pixeloffice/shared";

export type Roster = ReadonlyMap<string, string | undefined>;
export interface MediaTransport {
  reconcile(roster: Roster): void;
  receive?(peer: string, data: unknown): void;
  /** Install a newly captured camera on a call that started without one. */
  addCamera(track: MediaStreamTrack): Promise<void>;
  /** Synchronously revoke every transport-owned copy of this camera. */
  revokeCamera?(track: MediaStreamTrack): void;
  sync?(track: MediaStreamTrack): Promise<void>;
  ready?(track: MediaStreamTrack): boolean;
  failedPeer?(id: string): boolean;
  close(): void;
}

export interface MediaOwner {
  readonly self: string;
  readonly callId: string;
  readonly membership?: string;
  readonly kind: RtcCallKind;
  readonly local: MediaStream;
  readonly roster: Roster;
  current(): boolean;
  send(to: string, data: unknown, stamp: RtcMembership): void;
  remote(peer: string, stream: MediaStream): void;
  gone(peer: string): void;
  error(message: string): void;
  cameraFailed(track: MediaStreamTrack): void;
  fail(message: string): void;
}

export function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    track.enabled = false;
    track.stop();
  }
}
