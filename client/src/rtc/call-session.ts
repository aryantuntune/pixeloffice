import type { CallEndedS2C, CallLeaveC2S, CallPage, CallStateS2C, RtcSignalS2C } from "@pixeloffice/shared";
import type { CallManager } from "./call-manager";

interface SessionEvents {
  selfId(): string;
  sendLeave(payload: CallLeaveC2S): void;
  changed(call: CallStateS2C | null, joined: boolean): void;
}

/** One instance per office connection. Pending invitees never acquire media.
 * Ordered socket delivery also lets old servers acknowledge Leave without a stamp. */
export class CallSession {
  private active: CallStateS2C | null = null;
  private membership?: string;
  private sequence = 0;
  private readonly leaving = new Map<string, string | undefined>();
  private destroyed = false;
  private hidden = false;
  private generation = 0;
  private requested = false;

  constructor(
    private readonly manager: Pick<CallManager, "join" | "leave" | "setPeers" | "handleSignal">,
    private readonly events: SessionEvents,
  ) {}

  suspend(): void {
    if (this.destroyed || this.hidden) return;
    this.hidden = true;
    this.requested = false;
    this.generation++;
    this.leave();
  }

  restore(): void {
    this.hidden = false; // No implicit rejoin, even if the socket survived.
  }

  available(): boolean {
    return !this.destroyed && !this.hidden;
  }

  request(send: (page: CallPage) => void): void {
    if (!this.available()) return;
    this.requested = true;
    send(this.generation ? { pageGeneration: this.generation } : {});
  }

  private accept(sequence: number | undefined): boolean {
    if (this.destroyed) return false;
    if (sequence === undefined) return this.sequence === 0;
    if (!Number.isSafeInteger(sequence) || sequence <= this.sequence) return false;
    this.sequence = sequence;
    return true;
  }

  state(next: CallStateS2C): void {
    if (!this.accept(next.sequence)) return;
    const self = next.participants.find(p => p.sessionId === this.events.selfId());
    if (!self) {
      if (next.callId === this.active?.callId) this.clear();
      return;
    }
    if (this.leaving.has(next.callId) && this.leaving.get(next.callId) === self.membership) return;

    const joined = this.active?.callId !== next.callId || self.membership !== this.membership;
    if (joined && this.active) this.clear();
    // Leave the exact late admission even if the first roster arrived while
    // frozen, on pageshow or after a different explicit request.
    if (joined && (this.hidden || (this.generation > 0 &&
        (!this.requested || next.pageGeneration !== this.generation)))) {
      this.retire(next.callId, self.membership);
      return;
    }
    if (joined) this.requested = false;
    this.active = next;
    this.membership = self.membership;
    if (joined) void this.manager.join(next.callId, next.kind, self.membership);
    void this.manager.setPeers(next.participants);
    if (this.active === next) this.events.changed(next, joined);
  }

  /** Return false for a delayed end, including an acknowledgement after local Leave. */
  ended(event: CallEndedS2C): boolean {
    if (!this.accept(event.sequence)) return false;
    if (this.leaving.has(event.callId) && this.leaving.get(event.callId) === event.membership) {
      this.leaving.delete(event.callId);
      return false;
    }
    if (event.callId !== this.active?.callId) return event.membership === undefined;
    if (event.membership !== this.membership) return false;
    this.clear();
    return true;
  }

  signal(event: RtcSignalS2C): void {
    if (this.active) void this.manager.handleSignal(event.from, event.data, event);
  }

  leave(expected: CallStateS2C | null = this.active): void {
    if (!this.active || this.active !== expected) return;
    const { callId } = this.active;
    const membership = this.membership;
    this.clear();
    this.retire(callId, membership);
  }

  private retire(callId: string, membership?: string): void {
    this.leaving.set(callId, membership);
    if (this.leaving.size > 16) this.leaving.delete(this.leaving.keys().next().value!);
    this.events.sendLeave(membership ? { callId, membership } : { callId });
  }

  private clear(): void {
    this.active = null;
    this.membership = undefined;
    this.manager.leave();
    this.events.changed(null, false);
  }

  destroy(): void {
    this.destroyed = true;
    this.leave();
    this.leaving.clear();
  }
}
