import { randomUUID } from "node:crypto";
import { MAX_CALL_OFFERS } from "@pixeloffice/shared";
import type {
  CallAnswerC2S, CallInviteC2S, CallJoinC2S, CallCommand, CallDecisionS2C, CallEndReason, CallPage, RtcCallKind, RtcSignalC2S, RtcSignalS2C,
} from "@pixeloffice/shared";

export const CALL_OFFER_LIFETIME_MS = 60_000;

interface Offer {
  id: string;
  from: string;
  sponsor: string;
  expiresAt: number;
}

export interface CallSession {
  id: string;
  readonly kind: RtcCallKind;
  /** Increment only when the admitted audience changes. */
  revision: number;
  /** Session to ephemeral membership. A new admission always gets a fresh ID. */
  participants: Map<string, string>;
  /** One private offer per recipient connection and destination. */
  invites: Map<string, Offer>;
  /** `${floorId}\u0000${roomName}` when this is an open meeting-room call, else null. */
  roomKey: string | null;
}

export interface CallEffect {
  /** Send S2C.CALL_RING to `to` for `callId`, originated by `from`. */
  ring: Array<{ to: string; callId: string; from: string }>;
  /** callIds whose roster changed: push S2C.CALL_STATE to admitted participants. */
  updated: string[];
  /** Send S2C.CALL_ENDED. */
  ended: Array<{ to: string; callId: string; reason: CallEndReason; membership?: string; offerId?: string; expired?: boolean }>;
  /** Send S2C.TOAST (the room renders the text, resolving `about` to a name). */
  notice: Array<{ to: string; kind: "declined" | "full" | "unavailable" | "merge" | "busy" | "stale" | "reload" | "limit"; about?: string }>;
  /** roomKeys whose bound call appeared/disappeared: refresh S2C.ROOM_CALL for occupants. */
  rooms: string[];
}

interface CallTransition {
  effect: CallEffect;
  admission?: CallPage;
  decision?: CallDecisionS2C;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export interface CallServiceDeps {
  /** Hard participant cap. LiveKit configured => 12, P2P mesh => 4. */
  maxParticipants?: number;
  /** Injected for deterministic tests; defaults to a process-wide opaque UUID. */
  newId?: () => string;
  /** Current welcomed, attached, unexpired human within this exact office room. */
  eligible?: (sessionId: string) => boolean;
}

function emptyEffect(): CallEffect {
  return { ring: [], updated: [], ended: [], notice: [], rooms: [] };
}

function mergeEffects(a: CallEffect, b: CallEffect): CallEffect {
  const updatedSet = new Set([...a.updated, ...b.updated]);
  const roomsSet = new Set([...a.rooms, ...b.rooms]);
  return {
    ring: [...a.ring, ...b.ring],
    updated: Array.from(updatedSet),
    ended: [...a.ended, ...b.ended],
    notice: [...a.notice, ...b.notice],
    rooms: Array.from(roomsSet),
  };
}

function notice(to: string, kind: CallEffect["notice"][number]["kind"]): CallEffect {
  return { ...emptyEffect(), notice: [{ to, kind }] };
}

export class CallService {
  /** Bounded by live connections. Old pages and duplicate operations cannot act twice. */
  private readonly last = new Map<string, { pageGeneration: number; operationId: number }>();
  private readonly maxParticipants: number;
  private readonly newIdFn: () => string;
  private readonly calls = new Map<string, CallSession>();
  private readonly eligible: (sessionId: string) => boolean;

  constructor(deps?: CallServiceDeps) {
    this.maxParticipants = deps?.maxParticipants ?? 4;
    this.newIdFn = deps?.newId ?? (() => `call_${randomUUID()}`);
    this.eligible = deps?.eligible ?? (() => true);
  }

  clear(): void { this.calls.clear(); this.last.clear(); }

  get(callId: string): CallSession | undefined {
    return this.calls.get(callId);
  }

  callOf(session: string): CallSession | undefined {
    for (const call of this.calls.values()) {
      if (call.participants.has(session)) {
        return call;
      }
    }
    return undefined;
  }

  private matches(session: string, expected: CallCommand["expected"]): boolean {
    const before = this.callOf(session);
    return before ? expected?.callId === before.id && expected.kind === before.kind &&
      expected.membership === before.participants.get(session) : expected === null;
  }

  /** Every action, including the first page, is conditional on the exact
   * admission. Only a new seat acknowledges permission to start media. */
  perform(session: string, input: CallCommand, action: () => CallEffect): CallTransition {
    if (!this.eligible(session)) return { effect: emptyEffect() };
    const { operationId, pageGeneration, expected } = input;
    const merge = "answer" in input && input.answer === "merge";
    if (!positive(operationId) || !positive(pageGeneration)) {
      return { effect: notice(session, merge ? "merge" : "reload") };
    }
    const page = { operationId, pageGeneration };
    const last = this.last.get(session);
    if (last && (pageGeneration < last.pageGeneration ||
        (pageGeneration === last.pageGeneration && operationId <= last.operationId))) {
      return { effect: emptyEffect(), decision: { ...page, outcome: "rejected" } };
    }
    this.last.set(session, page);
    if (merge) return { effect: notice(session, "merge"), decision: { ...page, outcome: "rejected" } };
    const before = this.callOf(session);
    const prior = before?.participants.get(session);
    if (!this.matches(session, expected)) {
      return { effect: notice(session, "stale"), decision: {
        ...page, outcome: "stale", ...(before && prior && { current: { callId: before.id, membership: prior } }),
      } };
    }
    const effect = action();
    const after = this.callOf(session);
    const current = after?.participants.get(session);
    if (current && current !== prior && after && effect.updated.includes(after.id)) {
      return { effect, admission: page };
    }
    const ok = effect.ring.length || effect.ended.some(e => e.to === session && e.reason === "rejected") ||
      (after && after.id === before?.id && !effect.notice.length);
    return { effect, decision: { ...page, outcome: ok ? "unchanged" : "rejected" } };
  }

  recipientPage(session: string): number {
    return this.last.get(session)?.pageGeneration ?? 1;
  }

  /** A current page may repeat a lost read. Never reset its spent operations. */
  restore(session: string, pageGeneration: number): boolean {
    if (!this.eligible(session) || !positive(pageGeneration)) return false;
    const page = this.last.get(session);
    if (page && pageGeneration <= page.pageGeneration) return pageGeneration === page.pageGeneration;
    this.last.set(session, { pageGeneration, operationId: 0 });
    return true;
  }

  sharesCall(a: string, b: string): boolean {
    if (!a || !b || a === b || !this.eligible(a) || !this.eligible(b)) return false;
    for (const call of this.calls.values()) {
      if (call.participants.has(a) && call.participants.has(b)) {
        return true;
      }
    }
    return false;
  }

  /** Legacy signaling can only prove current co-membership. A modern signal
   * must match both admissions, including when a session rejoins the same call. */
  relay(from: string, message: RtcSignalC2S): RtcSignalS2C | undefined {
    if (!from || from === message.to || !message.to || !this.eligible(from) || !this.eligible(message.to)) return;
    const call = this.callOf(from);
    if (!call || (message.callId !== undefined && call.id !== message.callId)) return;
    const sender = call.participants.get(from);
    const receiver = call.participants.get(message.to);
    if (!sender || !receiver) return;
    if ((message.fromMembership !== undefined || message.toMembership !== undefined) &&
        (message.fromMembership !== sender || message.toMembership !== receiver)) return;
    return { from, data: message.data, callId: call.id, fromMembership: sender, toMembership: receiver };
  }

  /** Calls keep their room binding even when everyone walks away. Return
   * destinations only, without copying participant or invitation records. */
  roomDestinations(): Array<{ floorId: string; areaName: string }> {
    const destinations = [];
    for (const call of this.calls.values()) {
      if (!call.roomKey) continue;
      const [floorId, areaName] = call.roomKey.split("\u0000");
      destinations.push({ floorId, areaName });
    }
    return destinations;
  }

  roomCall(roomKey: string): CallSession | undefined {
    if (!roomKey) return undefined;
    for (const call of this.calls.values()) {
      if (call.roomKey === roomKey) {
        return call;
      }
    }
    return undefined;
  }

  /** Opaque ID and deadline survive audience refreshes. The roster revision
   * changes instead, so a click on any older card is harmless. */
  private issue(call: CallSession, from: string, to: string, now: number): void {
    call.invites.set(to, {
      id: randomUUID(), from, sponsor: call.participants.get(from)!,
      expiresAt: now + CALL_OFFER_LIFETIME_MS,
    });
  }

  private live(call: CallSession, to: string, offer: Offer, now: number): boolean {
    return offer.expiresAt > now && this.eligible(to) && this.eligible(offer.from) &&
      call.participants.get(offer.from) === offer.sponsor;
  }

  offers(session: string, now: number): CallSession[] {
    const result: CallSession[] = [];
    for (const call of this.calls.values()) {
      const offer = call.invites.get(session);
      if (offer && this.live(call, session, offer, now)) result.push(call);
    }
    return result;
  }

  /** Run on the room tick and before actions or restoration. An offer never
   * outlives its original deadline, connection or sponsoring admission. */
  expire(now: number): CallEffect {
    let effect = emptyEffect();
    for (const call of this.calls.values()) {
      let changed = false;
      for (const [to, offer] of call.invites) {
        if (this.live(call, to, offer, now)) continue;
        changed = true;
        call.invites.delete(to);
        effect.ended.push({ to, callId: call.id, offerId: offer.id, reason: "cancelled",
          ...(offer.expiresAt <= now && { expired: true }) });
      }
      if (changed) {
        effect.updated.push(call.id);
        effect = mergeEffects(effect, this.checkTeardown(call));
      }
    }
    return effect;
  }

  private create(session: string, kind: RtcCallKind, roomKey: string | null): CallSession {
    const call: CallSession = {
      id: this.newIdFn(), kind, roomKey, revision: 1,
      participants: new Map([[session, randomUUID()]]),
      invites: new Map(),
    };
    this.calls.set(call.id, call);
    return call;
  }

  invite(from: string, command: CallInviteC2S, now: number): CallEffect {
    const { to, kind, intent, expected } = command;
    if (!from || !to || from === to || !this.eligible(from) || !this.eligible(to)) return notice(from, "unavailable");
    if (intent !== "start" && intent !== "invite") return notice(from, "reload");
    const current = this.callOf(from);
    if (!this.matches(from, expected) || (intent === "start" ? !!current : current?.kind !== kind)) {
      return notice(from, "stale");
    }
    if (current?.participants.has(to) || current?.invites.has(to)) return notice(from, "unavailable");
    if (this.offers(to, now).length >= MAX_CALL_OFFERS) return notice(from, "limit");
    if ((current ? current.participants.size + current.invites.size : 1) >= this.maxParticipants) {
      return notice(from, "full");
    }
    const call = current ?? this.create(from, kind, null);
    this.issue(call, from, to, now);
    return { ...emptyEffect(), ring: [{ to, callId: call.id, from }], updated: [call.id] };
  }

  answer(session: string, command: CallAnswerC2S, now: number): CallEffect {
    const { callId, answer, offerId, rosterRevision, kind, expected } = command;
    if (answer === "merge") return notice(session, "merge");
    const call = this.calls.get(callId);
    const offer = call?.invites.get(session);
    if (!offerId || !rosterRevision || !kind) return notice(session, "reload");
    if (!call || !offer || offer.id !== offerId || call.revision !== rosterRevision || call.kind !== kind ||
        !this.matches(session, expected)) return notice(session, "stale");
    if (!this.live(call, session, offer, now)) return this.cancelInvite(call, session, "unavailable");

    if (answer === "reject") {
      call.invites.delete(session);
      return mergeEffects({
        ...emptyEffect(), updated: [callId],
        ended: [{ to: session, callId, offerId, reason: "rejected" }],
        notice: [{ to: offer.from, kind: "declined", about: session }],
      }, this.checkTeardown(call));
    }

    const current = this.callOf(session);
    if (current === call || (current ? answer !== "switch" : answer !== "accept")) return notice(session, "stale");
    if ([...call.participants.keys()].some(id => !this.eligible(id))) return notice(session, "unavailable");
    if (call.participants.size >= this.maxParticipants) return this.cancelInvite(call, session, "full");

    // No async work or transport calls between the checks and the transfer.
    // Never migrate peers, their pending invitations or a room binding.
    const departing = current ? this.leave(session, current.id, expected!.membership) : emptyEffect();
    return mergeEffects(departing, this.admit(call, session));
  }

  private cancelInvite(call: CallSession, session: string, reason: "full" | "unavailable"): CallEffect {
    const offer = call.invites.get(session)!;
    call.invites.delete(session);
    return mergeEffects({
      ...notice(session, reason), updated: [call.id],
      ended: [{ to: session, callId: call.id, offerId: offer.id, reason: "cancelled" }],
    }, this.checkTeardown(call));
  }

  private admit(call: CallSession, session: string): CallEffect {
    call.invites.delete(session);
    call.participants.set(session, randomUUID());
    return this.rosterChanged(call);
  }

  private rosterChanged(call: CallSession): CallEffect {
    call.revision++;
    const effect = emptyEffect();
    effect.updated.push(call.id);
    if (call.roomKey) effect.rooms.push(call.roomKey);
    for (const [to, offer] of call.invites) {
      // Room Join takes priority over a pending offer. Once full, release
      // impossible offers immediately. Their owners keep any current seat.
      const full = call.participants.size >= this.maxParticipants;
      if (full || call.participants.get(offer.from) !== offer.sponsor) {
        call.invites.delete(to);
        effect.ended.push({ to, callId: call.id, offerId: offer.id, reason: "cancelled" });
        if (full) effect.notice.push({ to, kind: "full" });
      } else {
        effect.ring.push({ to, callId: call.id, from: offer.from });
      }
    }
    return mergeEffects(effect, this.checkTeardown(call));
  }

  join(session: string, callId: string, room?: { key?: string | null; target: CallJoinC2S }): CallEffect {
    if (!this.eligible(session)) return emptyEffect();
    const call = this.calls.get(callId);
    if (!call?.roomKey || (room && call.roomKey !== room.key)) return notice(session, "unavailable");
    if (call.participants.has(session)) return emptyEffect();
    if (this.callOf(session)) return notice(session, "busy");
    if (room && (room.target.kind !== call.kind || room.target.rosterRevision !== call.revision)) {
      return notice(session, "stale");
    }
    if ([...call.participants.keys()].some(id => !this.eligible(id))) return notice(session, "unavailable");
    if (call.participants.size >= this.maxParticipants) return notice(session, "full");
    return this.admit(call, session);
  }

  startRoomCall(session: string, roomKey: string | null, kind: RtcCallKind, occupants: string[], now = 0): CallEffect {
    if (!this.eligible(session)) return emptyEffect();
    if (this.callOf(session)) return notice(session, "busy");
    if (this.maxParticipants < 2) return notice(session, "full");
    if (!roomKey || this.roomCall(roomKey)) return notice(session, "unavailable");
    const targets = [...new Set(occupants.filter(id => id !== session && this.eligible(id)))];
    if (!targets.length) return notice(session, "unavailable");
    const available = targets.filter(id => this.offers(id, now).length < MAX_CALL_OFFERS);
    if (!available.length) return notice(session, "limit");
    const allowed = available.slice(0, this.maxParticipants - 1);
    const call = this.create(session, kind, roomKey);
    for (const to of allowed) this.issue(call, session, to, now);
    return {
      ...emptyEffect(),
      ring: allowed.map(to => ({ to, callId: call.id, from: session })),
      updated: [call.id],
      rooms: [roomKey],
      notice: available.length > allowed.length ? [{ to: session, kind: "full" }] :
        targets.length > available.length ? [{ to: session, kind: "limit" }] : [],
    };
  }

  leave(session: string, callId: string, membership?: string): CallEffect {
    const call = this.calls.get(callId);
    const current = call?.participants.get(session);
    if (!call || !current || (membership !== undefined && current !== membership)) return emptyEffect();
    call.participants.delete(session);
    const effect = this.rosterChanged(call);
    effect.ended.unshift({ to: session, callId, reason: "left", membership: current });
    return effect;
  }

  disconnect(session: string): CallEffect {
    this.last.delete(session);
    const current = this.callOf(session);
    let combined = current ? this.leave(session, current.id) : emptyEffect();
    for (const call of this.calls.values()) {
      if (!call.invites.delete(session)) continue;
      combined.updated.push(call.id);
      combined = mergeEffects(combined, this.checkTeardown(call));
    }
    combined.ended = combined.ended.filter(e => e.to !== session);
    return combined;
  }

  private checkTeardown(call: CallSession): CallEffect {
    // Teardown rule:
    // 1. If 0 participants: destroy call, cancel any remaining invites.
    // 2. If 1 participant and 0 invites: notify last participant with "empty" and destroy call.
    if (call.participants.size === 0 || (call.participants.size === 1 && call.invites.size === 0)) {
      const effect = emptyEffect();
      if (call.participants.size === 1) {
        const [[lastParticipant, membership]] = call.participants;
        effect.ended.push({ to: lastParticipant, callId: call.id, membership, reason: "empty" });
      }
      for (const [invitee, offer] of call.invites) {
        effect.ended.push({ to: invitee, callId: call.id, offerId: offer.id, reason: "cancelled" });
      }
      if (call.roomKey) {
        effect.rooms.push(call.roomKey);
      }
      this.calls.delete(call.id);
      return effect;
    }
    return emptyEffect();
  }
}
