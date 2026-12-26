import type {
  CallAnswerC2S, CallCommand, CallDecisionS2C, CallEndedS2C, CallInviteC2S, CallJoinC2S, CallLeaveC2S,
  CallOffersC2S, CallOffersS2C, CallParticipantInfo, CallRingS2C, CallStartRoomC2S, CallStateS2C,
  RoomCallS2C, RtcCallKind, RtcSignalS2C,
} from "@pixeloffice/shared";
import type { CallManager } from "./call-manager";
import { CallOffers, type CallOffer } from "./call-offers";

/** A read-only view of the server-admitted seat. It is never inferred from
 * an outgoing request, a pending ring or media availability. */
export interface CallSnapshot {
  readonly current: {
    readonly callId: string;
    readonly kind: RtcCallKind;
    readonly membership: string;
    readonly participants: readonly Readonly<CallParticipantInfo>[];
    readonly pending: readonly Readonly<CallParticipantInfo>[];
    readonly roomName?: string;
  } | null;
  readonly waiting: boolean;
  readonly available: boolean;
}

export interface CallActions {
  explicitCalls?: boolean;
  sendInvite(payload: CallInviteC2S): void;
  sendAnswer(payload: CallAnswerC2S): void;
  sendLeave(payload: CallLeaveC2S): void;
  sendJoin(payload: CallJoinC2S): void;
  sendStart(payload: CallStartRoomC2S): void;
  requestOffers(payload: CallOffersC2S): void;
}

interface SessionEvents extends CallActions {
  selfId(): string;
  notice?(message: string): void;
  notify(offer: CallOffer): (() => void) | undefined;
  choices(offers: readonly CallOffer[], answering?: CallOffer, recovery?: "checking" | "retry"): void;
  changed(call: CallStateS2C | null, joined: boolean): void;
}

const OFFER_READ_DELAYS = [1_000, 2_000, 4_000];

interface Destination {
  kind: RtcCallKind;
  callId?: string;
  roomName?: string;
}

function roster(people: CallParticipantInfo[]) {
  return Object.freeze(people.map(person => Object.freeze({ ...person })));
}

/** One instance per office connection. Ordered receipts share a single
 * sequence. Only a matching admission can start an attempt to acquire media. */
export class CallSession {
  private active: CallStateS2C | null = null;
  private membership?: string;
  private sequence = 0;
  private readonly leaving = new Map<string, string>();
  private destroyed = false;
  private hidden = false;
  private generation = 1;
  private restoration?: { attempt: number; timer?: ReturnType<typeof setTimeout> };
  private operation = 0;
  private pending?: {
    id: number;
    timeout: ReturnType<typeof setTimeout>;
    destination: Destination | null;
    invitation?: CallOffer;
  };
  private readonly offers: CallOffers;
  private view: CallSnapshot;
  private readonly listeners = new Set<(snapshot: CallSnapshot) => void>();

  constructor(
    private readonly manager: Pick<CallManager, "join" | "leave" | "setPeers" | "handleSignal">,
    private readonly events: SessionEvents,
  ) {
    this.view = Object.freeze({ current: null, waiting: false, available: this.available() });
    this.offers = new CallOffers(events.notify, offer => {
      this.showChoices();
      this.events.notice?.("Invitation from " + offer.fromName + " expired.");
    });
  }

  snapshot(): CallSnapshot { return this.view; }

  subscribe(listener: (snapshot: CallSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.view);
    return () => { this.listeners.delete(listener); };
  }

  private publish(): void {
    const call = this.active;
    const current = call && this.membership ? Object.freeze({
      callId: call.callId, kind: call.kind, membership: this.membership,
      participants: roster(call.participants), pending: roster(call.pending), roomName: call.roomName,
    }) : null;
    this.view = Object.freeze({ current, waiting: !!this.pending, available: this.available() });
    for (const listener of this.listeners) listener(this.view);
    this.showChoices();
  }

  private showChoices(): void {
    const read = this.restoration;
    this.events.choices(this.offers.list(), this.pending?.invitation,
      !read ? undefined : read.timer === undefined ? "retry" : "checking");
  }

  suspend(): void {
    if (this.destroyed || this.hidden) return;
    this.hidden = true;
    this.stopReading();
    this.finishRequest();
    this.generation++;
    this.offers.clear();
    if (this.active) this.leave();
    else this.publish();
  }

  restore(): void {
    if (this.destroyed || !this.hidden) return;
    this.hidden = false;
    this.publish();
    if (this.available()) this.readOffers();
  }

  /** Reconcile only this generation's inbox. Never repeat a call command. */
  private readOffers(): void {
    const read = this.restoration ??= { attempt: 0 };
    const delay = OFFER_READ_DELAYS[read.attempt++];
    read.timer = setTimeout(() => {
      if (this.restoration !== read) return;
      read.timer = undefined;
      if (read.attempt < OFFER_READ_DELAYS.length) this.readOffers();
      else this.showChoices();
    }, delay);
    this.events.requestOffers({ pageGeneration: this.generation });
    this.showChoices();
  }

  retryOffers(): void {
    if (!this.available() || !this.restoration || this.restoration.timer !== undefined) return;
    this.stopReading();
    this.readOffers();
  }

  private stopReading(): void {
    clearTimeout(this.restoration?.timer);
    this.restoration = undefined;
  }

  reconcile(snapshot: CallOffersS2C): void {
    if (!this.available() || !this.restoration || snapshot.pageGeneration !== this.generation ||
        !this.accept(snapshot.sequence)) return;
    this.stopReading();
    const { current } = snapshot;
    if (current && !this.active) this.retire(current.callId, current.membership);
    // Preserve the exact objects, timers and notifications of newer rings
    // already received while waiting for this read.
    for (const offer of this.offers.list()) {
      if (!snapshot.offers.some(o => o.callId === offer.callId && o.offerId === offer.offerId)) {
        this.offers.remove(offer.callId, offer.offerId);
      }
    }
    for (const ring of snapshot.offers) this.offers.put(ring);
    this.showChoices();
  }

  ring(ring: CallRingS2C): void {
    if (!this.available() || (ring.pageGeneration ?? 1) !== this.generation ||
        !this.accept(ring.sequence) || ring.callId === this.active?.callId) return;
    this.offers.put(ring);
    this.showChoices();
  }

  available(): boolean {
    return this.events.explicitCalls === true && !this.destroyed && !this.hidden;
  }

  invite(to: string, requested: RtcCallKind, shown: CallSnapshot): boolean {
    const current = shown.current;
    if (to === this.events.selfId() || current?.participants.some(p => p.sessionId === to) ||
        current?.pending.some(p => p.sessionId === to)) return false;
    const kind = current?.kind ?? requested;
    return this.request(shown, current ? null : { kind }, command => {
      this.events.sendInvite({ ...command, intent: current ? "invite" : "start", to, kind });
    });
  }

  room(room: RoomCallS2C, kind: RtcCallKind, shown: CallSnapshot): boolean {
    if (shown.current || !room.roomName || !room.floorId || room.joined) return false;
    const { roomName, floorId, callId, rosterRevision } = room;
    if (callId && (kind !== room.kind || !rosterRevision)) return false;
    return this.request(shown, { kind, callId: callId ?? undefined, roomName }, command => {
      if (callId) this.events.sendJoin({ ...command, callId, kind, rosterRevision });
      else this.events.sendStart({ ...command, roomName, floorId, kind });
    });
  }

  answer(invitation: CallOffer, answer: Exclude<CallAnswerC2S["answer"], "merge">, shown: CallSnapshot): boolean {
    if (!this.offers.has(invitation) || (answer === "switch" && !shown.current) ||
        (answer === "accept" && shown.current)) return false;
    const { callId, kind, offerId, rosterRevision } = invitation;
    return this.request(shown, answer === "reject" ? null : { callId, kind }, command => {
      this.events.sendAnswer({ ...command, callId, kind, answer, offerId, rosterRevision });
    }, invitation);
  }

  private request(shown: CallSnapshot, destination: Destination | null,
                  send: (command: CallCommand) => void, invitation?: CallOffer): boolean {
    if (!this.available() || shown !== this.view || this.pending) return false;
    const id = ++this.operation;
    const timeout = setTimeout(() => {
      if (this.pending?.id !== id) return;
      this.finishRequest();
      this.publish();
      this.events.notice?.("Call request timed out. Check the call before trying again.");
    }, 10_000);
    this.pending = { id, timeout, invitation, destination };
    const expected = this.active && this.membership ?
      { callId: this.active.callId, kind: this.active.kind, membership: this.membership } : null;
    this.publish();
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
    this.finishRequest();
    // Never retire a usable local seat on a rejected action. An unseen
    // admission on a restored page must be left before the next click.
    if (message.outcome === "stale" && message.current && !this.active) {
      this.retire(message.current.callId, message.current.membership);
    }
    this.publish();
  }

  private accept(sequence: number | undefined): boolean {
    if (this.destroyed || !sequence || !Number.isSafeInteger(sequence) || sequence <= this.sequence) return false;
    this.sequence = sequence;
    return true;
  }

  state(next: CallStateS2C): void {
    if (!this.events.explicitCalls || !this.accept(next.sequence)) return;
    const self = next.participants.find(p => p.sessionId === this.events.selfId());
    if (!self) {
      // An authoritative roster removing this seat also retires its media.
      // A pending roster for another conversation has no such authority.
      if (this.active?.callId === next.callId) this.clear();
      return;
    }
    if (!self.membership || this.leaving.get(next.callId) === self.membership) return;
    const joined = this.active?.callId !== next.callId || self.membership !== this.membership;
    if (!joined && next.kind !== this.active?.kind) return;
    if (joined) {
      const target = this.pending?.destination;
      const invitation = this.pending?.invitation;
      const superseded = invitation && !this.offers.has(invitation);
      if (this.hidden || !target || superseded || next.operationId !== this.pending?.id ||
          next.pageGeneration !== this.generation || next.kind !== target.kind ||
          (target.callId && target.callId !== next.callId) ||
          (target.roomName && target.roomName !== next.roomName)) {
        this.retire(next.callId, self.membership);
        if (superseded && next.operationId === this.pending?.id && next.pageGeneration === this.generation) {
          this.finishRequest();
          this.publish();
        }
        return;
      }
      this.finishRequest();
      // Taking a direct offer or joining its room resolves only that call.
      const resolved = this.offers.list().find(o => o.callId === next.callId);
      if (resolved) this.offers.remove(next.callId, resolved.offerId);
    }
    this.active = next;
    this.membership = self.membership;
    // The manager retires the previous transport synchronously on Switch
    // and carries the actor's live mic/camera choices to the next attempt.
    if (joined) void this.manager.join(next.callId, next.kind, self.membership);
    void this.manager.setPeers(next.participants);
    if (this.active === next) {
      this.events.changed(next, joined);
      this.publish();
    }
  }

  /** False for a delayed end, including the acknowledgement after local Leave. */
  ended(event: CallEndedS2C): boolean {
    if (!this.accept(event.sequence)) return false;
    if (event.offerId) {
      const retired = this.offers.remove(event.callId, event.offerId);
      if (!retired) return false;
      this.showChoices();
      const outcome = event.expired ? " expired." : event.reason === "rejected" ? " declined." : " cancelled.";
      this.events.notice?.("Invitation from " + retired.fromName + outcome);
      return true;
    }
    if (event.membership && this.leaving.get(event.callId) === event.membership) {
      this.leaving.delete(event.callId);
      return false;
    }
    if (event.callId !== this.active?.callId || event.membership !== this.membership) return false;
    this.clear();
    return true;
  }

  signal(event: RtcSignalS2C): void {
    if (this.active) void this.manager.handleSignal(event.from, event.data, event);
  }

  leave(expected: CallStateS2C | null = this.active): void {
    if (!this.active || this.active !== expected || !this.membership) return;
    this.finishRequest();
    const { callId } = this.active;
    const membership = this.membership;
    this.clear();
    this.retire(callId, membership);
  }

  private retire(callId: string, membership: string): void {
    if (this.leaving.get(callId) === membership) return;
    this.leaving.set(callId, membership);
    if (this.leaving.size > 16) this.leaving.delete(this.leaving.keys().next().value!);
    this.events.sendLeave({ callId, membership });
  }

  private clear(): void {
    this.active = null;
    this.membership = undefined;
    this.manager.leave();
    this.events.changed(null, false);
    this.publish();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stopReading();
    this.finishRequest();
    this.offers.clear();
    if (this.active) this.leave();
    else this.publish();
    this.listeners.clear();
    this.leaving.clear();
  }
}
