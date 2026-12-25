import { randomUUID } from "node:crypto";
import type {
  CallAnswer, CallCommand, CallDecisionS2C, CallEndReason, CallPage, RtcCallKind, RtcSignalC2S, RtcSignalS2C,
} from "@pixeloffice/shared";

export interface CallSession {
  id: string;
  kind: RtcCallKind;
  /** Session to ephemeral membership. A new admission always gets a fresh ID. */
  participants: Map<string, string>;
  /** invitee sessionId -> inviter sessionId (pending rings). */
  invites: Map<string, string>;
  /** `${floorId}\u0000${roomName}` when this is an open meeting-room call, else null. */
  roomKey: string | null;
}

export interface CallEffect {
  /** Send S2C.CALL_RING to `to` for `callId`, originated by `from`. */
  ring: Array<{ to: string; callId: string; from: string }>;
  /** callIds whose roster changed: push S2C.CALL_STATE to participants + pending. */
  updated: string[];
  /** Send S2C.CALL_ENDED. */
  ended: Array<{ to: string; callId: string; reason: CallEndReason; membership?: string }>;
  /** Send S2C.TOAST (the room renders the text, resolving `about` to a name). */
  notice: Array<{ to: string; kind: "declined" | "full" | "unavailable"; about?: string }>;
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

export class CallService {
  private readonly maxParticipants: number;
  private readonly newIdFn: () => string;
  private readonly calls = new Map<string, CallSession>();
  private readonly eligible: (sessionId: string) => boolean;

  constructor(deps?: CallServiceDeps) {
    this.maxParticipants = deps?.maxParticipants ?? 4;
    this.newIdFn = deps?.newId ?? (() => `call_${randomUUID()}`);
    this.eligible = deps?.eligible ?? (() => true);
  }

  clear(): void { this.calls.clear(); }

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

  /** Match a restored page's expectation before the action can alter any
   * roster. Only an actual new admission may acknowledge permission to capture.
   * Existing members adding someone to a call receive a decision instead. */
  perform(session: string, input: CallCommand, action: () => CallEffect, answering?: string): CallTransition {
    if (!this.eligible(session)) return { effect: emptyEffect() };
    const { operationId, pageGeneration, expected } = input;
    if (operationId === undefined) {
      const prior = this.callOf(session)?.participants.get(session);
      const effect = action();
      const current = this.callOf(session)?.participants.get(session);
      return { effect, admission: current && current !== prior && positive(pageGeneration) ? { pageGeneration } : undefined };
    }
    if (!positive(operationId) || !positive(pageGeneration)) return { effect: emptyEffect() };

    const page = { operationId, pageGeneration };
    const before = this.callOf(session);
    const prior = before?.participants.get(session);
    const matches = before ? expected?.callId === before.id && expected.kind === before.kind &&
      expected.membership === prior : expected === null;
    if (!matches) {
      const destination = answering && this.calls.get(answering);
      const from = destination && destination.invites.get(session);
      const retry = destination && from && destination.participants.has(from) && this.eligible(from)
        ? { callId: destination.id, kind: destination.kind, from } : undefined;
      return { effect: emptyEffect(), decision: {
        ...(retry && { retry }),
        ...page, outcome: "stale", ...(before && prior && { current: { callId: before.id, membership: prior } }),
      } };
    }
    const effect = action();
    const after = this.callOf(session);
    const current = after?.participants.get(session);
    if (current && current !== prior && after && effect.updated.includes(after.id)) {
      return { effect, admission: page };
    }
    const unchanged = after && current === prior && effect.updated.includes(after.id);
    return { effect, decision: { ...page, outcome: unchanged ? "unchanged" : "rejected" } };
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

  invite(from: string, to: string, kind: RtcCallKind): CallEffect {
    if (!from || !to || from === to || !this.eligible(from)) return emptyEffect();
    if (!this.eligible(to)) return { ...emptyEffect(), notice: [{ to: from, kind: "unavailable" }] };

    const existingCall = this.callOf(from);
    if (existingCall) {
      if (existingCall.participants.has(to) || existingCall.invites.has(to)) {
        return emptyEffect();
      }
      if (existingCall.participants.size + existingCall.invites.size >= this.maxParticipants) {
        return { ...emptyEffect(), notice: [{ to: from, kind: "full" }] };
      }
      existingCall.invites.set(to, from);
      return {
        ...emptyEffect(),
        ring: [{ to, callId: existingCall.id, from }],
        updated: [existingCall.id],
      };
    }

    if (this.maxParticipants < 2) {
      return { ...emptyEffect(), notice: [{ to: from, kind: "full" }] };
    }

    const newCall: CallSession = {
      id: this.newIdFn(),
      kind,
      participants: new Map([[from, randomUUID()]]),
      invites: new Map([[to, from]]),
      roomKey: null,
    };
    this.calls.set(newCall.id, newCall);

    return {
      ...emptyEffect(),
      ring: [{ to, callId: newCall.id, from }],
      updated: [newCall.id],
    };
  }

  answer(session: string, callId: string, answer: CallAnswer): CallEffect {
    const call = this.calls.get(callId);
    if (!call || !call.invites.has(session) || !this.eligible(session)) {
      return emptyEffect();
    }

    if (answer === "reject") {
      const inviter = call.invites.get(session)!;
      call.invites.delete(session);
      let effect: CallEffect = {
        ...emptyEffect(),
        ended: [{ to: session, callId, reason: "rejected" }],
        notice: [{ to: inviter, kind: "declined", about: session }],
      };
      if (call.participants.size > 0 || call.invites.size > 0) {
        effect.updated.push(callId);
      }
      const teardown = this.checkTeardown(call);
      return mergeEffects(effect, teardown);
    }

    // Refuse stale sponsorship and a full destination before altering any
    // existing seat. Room joins can consume pending invitations' capacity.
    const inviter = call.invites.get(session)!;
    if (!call.participants.has(inviter) ||
        [...call.participants.keys()].some(id => !this.eligible(id))) {
      return this.cancelInvite(call, session, "unavailable");
    }
    const currentCall = this.callOf(session);
    if (currentCall === call) return emptyEffect(); // no replacement admission
    if (call.participants.size >= this.maxParticipants) {
      return this.cancelInvite(call, session, "full");
    }

    if (answer === "switch") {
      let effect = emptyEffect();
      if (currentCall) {
        effect = mergeEffects(effect, this.leave(session, currentCall.id));
      }
      call.invites.delete(session);
      call.participants.set(session, randomUUID());
      return mergeEffects(effect, { ...emptyEffect(), updated: [callId] });
    }

    if (answer === "merge") {
      // The successful legacy direct-call merge is still a separate consent
      // problem (#96). Never turn an invalid/over-capacity merge into Accept or
      // Switch, or transfer an already-retired connection.
      if (!currentCall) return this.cancelInvite(call, session, "unavailable");
      const merged = new Set([...currentCall.participants.keys(), ...call.participants.keys()]);
      if (merged.size > this.maxParticipants) return this.cancelInvite(call, session, "full");
      if ([...merged].some(id => !this.eligible(id))) return this.cancelInvite(call, session, "unavailable");

      // Merge actual participants only: an offer to the retiring call's
      // audience is not an invitation to the surviving call. Cancel each old
      // ring using the original ID; a fresh invitation must be explicit.
      call.invites.delete(session);
      const effect = emptyEffect();
      for (const invitee of call.invites.keys()) {
        effect.ended.push({ to: invitee, callId: call.id, reason: "cancelled" });
      }
      for (const p of call.participants.keys()) {
        // A moved real participant receives the new membership via state, not
        // a same-ID cancellation of their resolved survivor invitation.
        currentCall.invites.delete(p);
        currentCall.participants.set(p, randomUUID());
      }
      // Preserve only independent, live survivor offers that still fit. A
      // recipient offered both IDs has ambiguous visible ring ownership (the
      // legacy UI displays one); cancel both rather than silently re-ring.
      let free = this.maxParticipants - currentCall.participants.size;
      for (const [invitee, sponsor] of currentCall.invites) {
        if (call.invites.has(invitee) || !this.eligible(invitee) ||
            !currentCall.participants.has(sponsor) || !this.eligible(sponsor) || free <= 0) {
          currentCall.invites.delete(invitee);
          effect.ended.push({ to: invitee, callId: currentCall.id, reason: "cancelled" });
        } else {
          free--;
        }
      }

      this.calls.delete(call.id);
      effect.updated.push(currentCall.id);
      if (call.roomKey) effect.rooms.push(call.roomKey);
      return effect;
    }

    // Accept is valid only while idle; only an explicit Switch can retire
    // the old seat. Modern stale expectations are handled by perform().
    if (currentCall) return this.cancelInvite(call, session, "unavailable");

    call.invites.delete(session);
    call.participants.set(session, randomUUID());
    return {
      ...emptyEffect(),
      updated: [callId],
    };
  }

  private cancelInvite(call: CallSession, session: string, reason: "full" | "unavailable"): CallEffect {
    // Clear a declined stale/full offer so the inviter can issue a new one.
    // Never retire the requesting actor's prior admission; ordinary empty
    // destination-call cleanup still applies.
    call.invites.delete(session);
    const effect: CallEffect = {
      ...emptyEffect(), updated: [call.id],
      ended: [{ to: session, callId: call.id, reason: "cancelled" }],
      notice: [{ to: session, kind: reason }],
    };
    return mergeEffects(effect, this.checkTeardown(call));
  }

  join(session: string, callId: string): CallEffect {
    if (!this.eligible(session)) return emptyEffect();
    const call = this.calls.get(callId);
    if (!call || call.roomKey === null) {
      return { ...emptyEffect(), notice: [{ to: session, kind: "unavailable" }] };
    }

    if (call.participants.has(session)) return emptyEffect();
    // Do not admit into a stale room call before the normal expiry/leave
    // sweep has reconciled its membership. The session's current call stays.
    if ([...call.participants.keys()].some(id => !this.eligible(id))) {
      return { ...emptyEffect(), notice: [{ to: session, kind: "unavailable" }] };
    }
    if (call.participants.size >= this.maxParticipants) {
      return { ...emptyEffect(), notice: [{ to: session, kind: "full" }] };
    }

    let effect = emptyEffect();
    const currentCall = this.callOf(session);
    if (currentCall) {
      effect = mergeEffects(effect, this.leave(session, currentCall.id));
    }

    call.invites.delete(session);
    call.participants.set(session, randomUUID());

    return mergeEffects(effect, {
      ...emptyEffect(),
      updated: [callId],
      rooms: call.roomKey ? [call.roomKey] : [],
    });
  }

  startRoomCall(session: string, roomKey: string, kind: RtcCallKind, occupants: string[]): CallEffect {
    if (!this.eligible(session)) return emptyEffect();
    if (this.maxParticipants < 2) return { ...emptyEffect(), notice: [{ to: session, kind: "full" }] };
    if (this.roomCall(roomKey)) {
      return { ...emptyEffect(), notice: [{ to: session, kind: "unavailable" }] };
    }

    const targets = [...new Set(occupants.filter(id => id !== session && this.eligible(id)))];
    if (targets.length === 0) {
      return { ...emptyEffect(), notice: [{ to: session, kind: "unavailable" }] };
    }

    let effect = emptyEffect();
    const currentCall = this.callOf(session);
    if (currentCall) {
      effect = mergeEffects(effect, this.leave(session, currentCall.id));
    }

    const newCall: CallSession = {
      id: this.newIdFn(),
      kind,
      participants: new Map([[session, randomUUID()]]),
      invites: new Map(),
      roomKey,
    };

    const allowedTargets = targets.slice(0, this.maxParticipants - 1);
    for (const target of allowedTargets) {
      newCall.invites.set(target, session);
    }
    this.calls.set(newCall.id, newCall);

    const roomEffect: CallEffect = {
      ...emptyEffect(),
      ring: allowedTargets.map((to) => ({ to, callId: newCall.id, from: session })),
      updated: [newCall.id],
      rooms: [roomKey],
      notice: targets.length > allowedTargets.length ? [{ to: session, kind: "full" }] : [],
    };

    return mergeEffects(effect, roomEffect);
  }

  leave(session: string, callId: string, membership?: string): CallEffect {
    const call = this.calls.get(callId);
    if (!call) return emptyEffect();

    const current = call.participants.get(session);
    if (membership !== undefined && current !== membership) return emptyEffect();
    const wasInvited = call.invites.has(session);
    if (!current && !wasInvited) return emptyEffect();

    call.participants.delete(session);
    call.invites.delete(session);

    let effect: CallEffect = {
      ...emptyEffect(),
      ended: [{ to: session, callId, reason: "left", membership: current }],
    };
    // A sponsor's ordinary Leave or Switch invalidates their pending offers
    // just as disconnect does; never keep a ring after its admission retires.
    for (const [invitee, sponsor] of call.invites) {
      if (sponsor !== session) continue;
      call.invites.delete(invitee);
      effect.ended.push({ to: invitee, callId, reason: "cancelled" });
    }

    if (call.participants.size > 0 || call.invites.size > 0) {
      effect.updated.push(callId);
    }

    const teardown = this.checkTeardown(call);
    return mergeEffects(effect, teardown);
  }

  disconnect(session: string): CallEffect {
    let combined = emptyEffect();

    // 1. Leave current call if participating
    const currentCall = this.callOf(session);
    if (currentCall) {
      combined = mergeEffects(combined, this.leave(session, currentCall.id));
    }

    // 2. Remove any pending invites where session was invited or inviter
    for (const call of Array.from(this.calls.values())) {
      let changed = false;
      if (call.invites.has(session)) {
        call.invites.delete(session);
        changed = true;
      }
      for (const [invitee, inviter] of Array.from(call.invites.entries())) {
        if (inviter === session) {
          call.invites.delete(invitee);
          combined.ended.push({ to: invitee, callId: call.id, reason: "cancelled" });
          changed = true;
        }
      }
      if (changed) {
        if (call.participants.size > 0 || call.invites.size > 0) {
          combined.updated.push(call.id);
        }
        combined = mergeEffects(combined, this.checkTeardown(call));
      }
    }

    // Departed session should not receive messages
    return {
      ring: combined.ring.filter((r) => r.to !== session),
      updated: combined.updated,
      ended: combined.ended.filter((e) => e.to !== session),
      notice: combined.notice.filter((n) => n.to !== session),
      rooms: combined.rooms,
    };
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
      for (const invitee of call.invites.keys()) {
        effect.ended.push({ to: invitee, callId: call.id, reason: "cancelled" });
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
