import type {
  CallCommand, CallDecisionS2C, CallEndedS2C, CallLeaveC2S, CallRingS2C, CallStateS2C, RtcSignalS2C,
} from "@pixeloffice/shared";
import type { CallManager } from "./call-manager";

interface SessionEvents {
  selfId(): string;
  notice?(message: string): void;
  answered?(invitation: CallRingS2C, retry: boolean): void;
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
  private operation = 0;
  private pending?: { id: number; timeout: ReturnType<typeof setTimeout>; invitation?: CallRingS2C };

  constructor(
    private readonly manager: Pick<CallManager, "join" | "leave" | "setPeers" | "handleSignal">,
    private readonly events: SessionEvents,
  ) {}

  suspend(): void {
    if (this.destroyed || this.hidden) return;
    this.hidden = true;
    this.finishRequest();
    this.generation++;
    this.leave();
  }

  restore(): void {
    this.hidden = false; // No implicit rejoin, even if the socket survived.
  }

  available(): boolean {
    return !this.destroyed && !this.hidden;
  }

  answering(invitation: CallRingS2C): boolean {
    return this.pending?.invitation === invitation;
  }

  dismiss(invitation: CallRingS2C): void {
    if (this.answering(invitation)) this.finishRequest();
  }

  request(send: (command: CallCommand) => void, invitation?: CallRingS2C): boolean {
    if (!this.available()) return false;
    if (!this.generation) {
      send({});
      return true;
    }
    // A restored page must never credit another decision to this click.
    if (this.pending) {
      this.events.notice?.("Wait for the current call request to finish.");
      return false;
    }
    const id = ++this.operation;
    const timeout = setTimeout(() => {
      if (this.pending?.id !== id) return;
      this.finishRequest();
      if (invitation) this.events.answered?.(invitation, true);
      this.events.notice?.("Call request timed out. Try again.");
    }, 10_000);
    this.pending = { id, timeout, invitation };
    const expected = this.active && this.membership ?
      { callId: this.active.callId, kind: this.active.kind, membership: this.membership } : null;
    send({ pageGeneration: this.generation, operationId: id, expected });
    return true;
  }

  private finishRequest(): void {
    clearTimeout(this.pending?.timeout);
    this.pending = undefined;
  }

  decision(message: CallDecisionS2C): void {
    if (!this.available() || !this.pending || this.generation !== message.pageGeneration ||
        this.pending.id !== message.operationId) return;
    const { invitation } = this.pending;
    this.finishRequest();
    if (message.outcome === "stale") {
      const current = message.current;
      const known = current && this.active?.callId === current.callId && this.membership === current.membership;
      if (!known && this.active) this.clear();
      if (current && !known && this.leaving.get(current.callId) !== current.membership) {
        this.retire(current.callId, current.membership);
      }
    }
    // The previous seat is released before re-enabling any choice. A fresh
    // click still goes through the service's current invitation checks.
    if (invitation) {
      const retry = message.retry;
      this.events.answered?.(invitation, message.outcome === "stale" && retry?.callId === invitation.callId &&
        retry.from === invitation.from && retry.kind === invitation.kind);
    }
    if (message.outcome !== "unchanged") this.events.notice?.("Call changed. Check your invitation or try again.");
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
        (!this.pending || !self.membership || next.operationId !== this.pending.id ||
         next.pageGeneration !== this.generation)))) {
      this.retire(next.callId, self.membership);
      return;
    }
    if (joined) this.finishRequest();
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
    this.finishRequest();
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
    this.finishRequest();
    this.leave();
    this.leaving.clear();
  }
}
