import { describe, it, expect, beforeEach } from "vitest";
import { MAX_CALL_OFFERS, type CallAnswer, type CallAnswerC2S, type RtcCallKind } from "@pixeloffice/shared";
import { CALL_OFFER_LIFETIME_MS, CallService } from "./call.service";

function seat(service: CallService, who: string) {
  const call = service.callOf(who);
  return call ? { callId: call.id, membership: call.participants.get(who)!, kind: call.kind } : null;
}

function invite(service: CallService, from: string, to: string, kind: RtcCallKind, now = 0) {
  const expected = seat(service, from);
  return service.invite(from, { kind, to, expected, intent: expected ? "invite" : "start" }, now);
}

function choice(service: CallService, who: string, callId: string, answer: CallAnswer): CallAnswerC2S {
  const target = service.get(callId)!;
  return {
    answer, callId, expected: seat(service, who), kind: target.kind,
    offerId: target.invites.get(who)?.id, rosterRevision: target.revision,
  };
}

function respond(service: CallService, who: string, callId: string, action: CallAnswer, now = 0) {
  return service.answer(who, choice(service, who, callId, action), now);
}

describe("CallService", () => {
  let callIdCounter = 0;
  let service: CallService;

  beforeEach(() => {
    callIdCounter = 0;
    service = new CallService({
      maxParticipants: 4,
      newId: () => `c${++callIdCounter}`,
    });
  });

  it("fences both ends of a signal and a delayed departure across same-call reentry", () => {
    service.startRoomCall("a", "floor\0studio", "video", ["a", "b", "c"]);
    respond(service, "b", "c1", "accept");
    respond(service, "c", "c1", "accept");
    const members = service.get("c1")!.participants;
    const first = { callId: "c1", fromMembership: members.get("a"), toMembership: members.get("b") };
    const send = { to: "b", data: { candidate: {} }, ...first };
    expect(service.relay("a", send)).toEqual({ from: "a", data: send.data, ...first });
    expect(service.relay("a", { ...send, callId: "other" })).toBeUndefined();
    expect(service.relay("a", { ...send, toMembership: undefined })).toBeUndefined();
    expect(service.relay("b", send)).toBeUndefined();
    expect(service.relay("outsider", send)).toBeUndefined();
    expect(service.join("b", "c1").updated).toEqual([]);
    expect(members.get("b")).toBe(first.toMembership);

    const end = service.leave("b", "c1", first.toMembership);
    expect(end.ended[0]).toMatchObject({ to: "b", membership: first.toMembership });
    expect(service.relay("a", send)).toBeUndefined();
    service.join("b", "c1");
    expect(members.get("b")).not.toBe(first.toMembership);
    expect(service.relay("a", send)).toBeUndefined();
    expect(service.relay("b", { ...send, to: "a", toMembership: first.fromMembership,
      fromMembership: first.toMembership })).toBeUndefined();
    expect(service.leave("b", "c1", first.toMembership).ended).toEqual([]);
    expect(members.size).toBe(3);
    // Old clients can only prove co-membership at relay time.
    expect(service.relay("a", { to: "b", data: {} })).toMatchObject({
      callId: "c1", fromMembership: first.fromMembership, toMembership: members.get("b"),
    });
  });

  it("creates a call on invite and rings the target", () => {
    const effect = invite(service, "alice", "bob", "video");
    expect(effect.ring).toEqual([{ to: "bob", callId: "c1", from: "alice" }]);
    expect(effect.updated).toEqual(["c1"]);

    const call = service.get("c1");
    expect(call).toBeDefined();
    expect(call?.kind).toBe("video");
    expect(call?.participants.has("alice")).toBe(true);
    expect(call?.invites.get("bob")).toMatchObject({ from: "alice", sponsor: call?.participants.get("alice") });
  });

  it("handles accept and allows inviting a third participant", () => {
    invite(service, "alice", "bob", "audio");
    const acceptEffect = respond(service, "bob", "c1", "accept");
    expect(acceptEffect.updated).toEqual(["c1"]);

    const call = service.get("c1");
    expect(call?.participants.has("alice")).toBe(true);
    expect(call?.participants.has("bob")).toBe(true);
    expect(call?.invites.size).toBe(0);

    const thirdEffect = invite(service, "alice", "carol", "audio");
    expect(thirdEffect.ring).toEqual([{ to: "carol", callId: "c1", from: "alice" }]);
    expect(thirdEffect.updated).toEqual(["c1"]);

    respond(service, "carol", "c1", "accept");
    expect(call?.participants.size).toBe(3);
    expect(call?.participants.has("carol")).toBe(true);
  });

  it("switches calls when recipient answers with switch", () => {
    // Alice calls Bob (c1) -> Bob accepts
    invite(service, "alice", "bob", "audio");
    respond(service, "bob", "c1", "accept");

    // Carol calls Bob (c2)
    invite(service, "carol", "bob", "audio");

    // Bob answers c2 with "switch" -> leaves c1 (alice gets empty), joins c2
    const switchEffect = respond(service, "bob", "c2", "switch");
    expect(switchEffect.ended).toContainEqual({ to: "alice", callId: "c1", membership: expect.any(String), reason: "empty" });
    expect(switchEffect.updated).toContain("c2");

    expect(service.get("c1")).toBeUndefined();
    const c2 = service.get("c2");
    expect(c2?.participants.has("bob")).toBe(true);
    expect(c2?.participants.has("carol")).toBe(true);
  });

  it("enforces participant cap", () => {
    const cappedService = new CallService({
      maxParticipants: 2,
      newId: () => `c${++callIdCounter}`,
    });

    invite(cappedService, "alice", "bob", "audio");
    respond(cappedService, "bob", "c1", "accept");

    const fullEffect = invite(cappedService, "alice", "carol", "audio");
    expect(fullEffect.notice).toEqual([{ to: "alice", kind: "full" }]);
    expect(fullEffect.ring).toEqual([]);
  });

  it("handles room call start, join, and teardown", () => {
    const roomKey = "f1\u0000Meeting Room A";
    const startEffect = service.startRoomCall("alice", roomKey, "audio", ["alice", "bob", "carol"]);

    expect(startEffect.ring).toEqual([
      { to: "bob", callId: "c1", from: "alice" },
      { to: "carol", callId: "c1", from: "alice" },
    ]);
    expect(startEffect.rooms).toEqual([roomKey]);
    expect(service.roomCall(roomKey)?.id).toBe("c1");

    // Joining open room call
    const joinEffect = service.join("dave", "c1");
    expect(joinEffect.updated).toEqual(["c1"]);
    expect(service.get("c1")?.participants.has("dave")).toBe(true);

    // Join non-room call should fail
    invite(service, "x", "y", "audio");
    const badJoin = service.join("z", "c2");
    expect(badJoin.notice).toEqual([{ to: "z", kind: "unavailable" }]);

    // Teardown when all leave
    service.leave("alice", "c1");
    service.leave("dave", "c1");
    expect(service.roomCall(roomKey)).toBeUndefined();
  });

  it("verifies sharesCall gate correctly", () => {
    invite(service, "alice", "bob", "audio");
    // Before Bob accepts:
    expect(service.sharesCall("alice", "bob")).toBe(false);

    respond(service, "bob", "c1", "accept");
    // After Bob accepts:
    expect(service.sharesCall("alice", "bob")).toBe(true);
    expect(service.sharesCall("alice", "carol")).toBe(false);
  });

  it("disconnect destroys call and reports empty to remaining participant", () => {
    invite(service, "alice", "bob", "audio");
    respond(service, "bob", "c1", "accept");

    const dcEffect = service.disconnect("alice");
    expect(dcEffect.ended).toContainEqual({ to: "bob", callId: "c1", membership: expect.any(String), reason: "empty" });
    expect(service.get("c1")).toBeUndefined();
  });

  it("rejecting an invite notifies inviter and destroys empty call", () => {
    invite(service, "alice", "bob", "audio");
    const rejectEffect = respond(service, "bob", "c1", "reject");

    expect(rejectEffect.ended).toContainEqual({ to: "bob", callId: "c1", reason: "rejected", offerId: expect.any(String) });
    expect(rejectEffect.ended).toContainEqual({ to: "alice", callId: "c1", membership: expect.any(String), reason: "empty" });
    expect(rejectEffect.notice).toEqual([{ to: "alice", kind: "declined", about: "bob" }]);
    expect(service.get("c1")).toBeUndefined();
  });
  it.each(["accept", "switch", "merge"] as const)("rechecks a full destination before %s and never retires the prior admission", answer => {
    const target = service.startRoomCall("host", "floor\0meeting", "audio", ["host", "invitee"]);
    const targetId = target.updated[0];
    // Explicit legitimate room joins fill the room after the invitation.
    for (const id of ["one", "two"]) service.join(id, targetId);
    const proof = choice(service, "invitee", targetId, answer);
    const filled = service.join("three", targetId);
    expect(filled.notice).toContainEqual({ to: "invitee", kind: "full" });
    expect(filled.ended).toContainEqual({ to: "invitee", callId: targetId, reason: "cancelled", offerId: proof.offerId });
    const room = service.get(targetId)!;
    const targetBefore = [...room.participants];
    let prior: { id: string; membership: string; people: [string, string][] } | undefined;
    if (answer !== "accept") {
      const original = invite(service, "prior", "invitee", "video").updated[0];
      respond(service, "invitee", original, "accept");
      const call = service.get(original)!;
      prior = { id: original, membership: call.participants.get("invitee")!, people: [...call.participants] };
    }
    const result = service.answer("invitee", { ...proof, expected: seat(service, "invitee") }, 0);
    expect(result.notice).toEqual([{ to: "invitee", kind: answer === "merge" ? "merge" : "stale" }]);
    expect(result.ended).toEqual([]);
    expect([...room.participants]).toEqual(targetBefore);
    expect(room.participants.size).toBe(4);
    expect(room.invites.has("invitee")).toBe(false);
    if (prior) {
      expect(service.callOf("invitee")?.id).toBe(prior.id);
      expect([...service.get(prior.id)!.participants]).toEqual(prior.people);
      expect(service.callOf("invitee")?.participants.get("invitee")).toBe(prior.membership);
    } else expect(service.callOf("invitee")).toBeUndefined();
  });

  it("refuses an over-capacity merge without converting it into a switch", () => {
    const a = invite(service, "first", "actor", "video").updated[0];
    respond(service, "actor", a, "accept");
    invite(service, "first", "third", "video");
    respond(service, "third", a, "accept");
    const b = invite(service, "other", "peer", "audio").updated[0];
    respond(service, "peer", b, "accept");
    invite(service, "other", "actor", "audio");
    const beforeA = [...service.get(a)!.participants], beforeB = [...service.get(b)!.participants];
    const effect = respond(service, "actor", b, "merge");
    expect(effect.notice).toEqual([{ to: "actor", kind: "merge" }]);
    expect([...service.get(a)!.participants]).toEqual(beforeA);
    expect([...service.get(b)!.participants]).toEqual(beforeB);
    expect(service.callOf("actor")?.id).toBe(a);
  });

  it("cancels only the ordinary departing sponsor's pending invitations, leaving the healthy group intact", () => {
    const callId = invite(service, "sponsor", "peer1", "audio").updated[0];
    respond(service, "peer1", callId, "accept");
    invite(service, "sponsor", "peer2", "audio"); respond(service, "peer2", callId, "accept");
    invite(service, "sponsor", "pending", "audio");
    const retained = service.get(callId)!.participants.get("peer1");
    const effect = service.leave("sponsor", callId);
    expect(effect.ended).toContainEqual({ to: "pending", callId, reason: "cancelled", offerId: expect.any(String) });
    expect(service.get(callId)!.participants.get("peer1")).toBe(retained);
    expect(service.get(callId)!.participants.has("peer2")).toBe(true);
    expect(service.get(callId)!.invites.has("pending")).toBe(false);
    expect(respond(service, "pending", callId, "accept").updated).toEqual([]);
    expect(invite(service, "peer1", "pending", "audio").ring).toHaveLength(1);
  });

  it("does not accept an expired sponsor or ineligible recipient before the cleanup sweep", () => {
    const live = new Set(["sponsor", "peer", "invitee"]);
    const scoped = new CallService({ eligible: id => live.has(id), newId: () => "local" });
    invite(scoped, "sponsor", "peer", "audio");
    respond(scoped, "peer", "local", "accept");
    invite(scoped, "sponsor", "invitee", "audio");
    live.delete("sponsor");
    expect(respond(scoped, "invitee", "local", "accept").notice).toEqual([{ to: "invitee", kind: "unavailable" }]);
    expect(scoped.get("local")!.participants.has("invitee")).toBe(false);
    expect(scoped.relay("peer", { to: "sponsor", data: {} })).toBeUndefined();
    live.delete("invitee");
    expect(invite(scoped, "peer", "invitee", "audio").ring).toEqual([]);
  });

  it("refuses room Join while a destination participant is expired but not swept", () => {
    const live = new Set(["room-host", "actor", "prior"]);
    let seq = 0;
    const scoped = new CallService({ eligible: id => live.has(id), newId: () => "room" + (++seq) });
    const oldCall = invite(scoped, "prior", "actor", "video").updated[0];
    respond(scoped, "actor", oldCall, "accept");
    const target = scoped.startRoomCall("room-host", "floor\0meeting", "audio", ["room-host", "actor"]).updated[0];
    const oldMembership = scoped.callOf("actor")!.participants.get("actor");
    live.delete("room-host");
    expect(scoped.join("actor", target).notice).toEqual([{ to: "actor", kind: "busy" }]);
    live.add("idle");
    expect(scoped.join("idle", target).notice).toEqual([{ to: "idle", kind: "unavailable" }]);
    expect(scoped.callOf("actor")?.id).toBe(oldCall);
    expect(scoped.callOf("actor")?.participants.get("actor")).toBe(oldMembership);
    expect(scoped.get(target)?.participants.has("actor")).toBe(false);
  });

  it("rejects an invalid busy Accept instead of silently switching", () => {
    const a = invite(service, "source", "actor", "video").updated[0];
    respond(service, "actor", a, "accept");
    const old = service.callOf("actor")!.participants.get("actor");
    const b = invite(service, "target", "actor", "audio").updated[0];
    expect(respond(service, "actor", b, "accept").notice).toEqual([{ to: "actor", kind: "stale" }]);
    expect(service.offers("actor", 0)).toHaveLength(1);
    expect(service.callOf("actor")?.id).toBe(a);
    expect(service.callOf("actor")?.participants.get("actor")).toBe(old);
  });

  for (const limit of [4, 12]) for (const original of ["audio", "video"] as const) {
    for (const incoming of ["audio", "video"] as const) {
      it("rejects legacy Merge and transfers just the actor on explicit Switch " + original + " → " + incoming + " at cap " + limit, () => {
        const calls = new CallService({ maxParticipants: limit });
        const source = calls.startRoomCall("host", "f\0A", original, ["actor", "friend", "pending"]).updated[0];
        respond(calls, "actor", source, "accept");
        respond(calls, "friend", source, "accept");
        const target = invite(calls, "other", "peer", incoming).updated[0];
        respond(calls, "peer", target, "accept");
        invite(calls, "other", "actor", incoming);
        invite(calls, "other", "pending", incoming);
        const snapshot = () => structuredClone([calls.get(source), calls.get(target)]);
        const before = snapshot();
        const command = choice(calls, "actor", target, "switch");
        for (const invalid of ["merge", "accept"] as const) {
          const result = calls.answer("actor", { ...command, answer: invalid }, 0);
          expect(result).toMatchObject({ updated: [], ended: [], ring: [], rooms: [] });
          expect(result.notice[0].kind).toBe(invalid === "merge" ? "merge" : "stale");
          expect(snapshot()).toEqual(before);
        }
        const result = calls.answer("actor", command, 1);
        expect(result.ended).toEqual([{ to: "actor", callId: source, membership: command.expected!.membership, reason: "left" }]);
        expect(calls.roomCall("f\0A")?.id).toBe(source);
        for (const previous of before) {
          const current = calls.get(previous!.id)!;
          expect(current.kind).toBe(previous!.kind);
          for (const [who, token] of previous!.participants) {
            if (who !== "actor") expect(current.participants.get(who)).toBe(token);
          }
          expect(current.invites.get("pending")).toEqual(previous!.invites.get("pending"));
        }
        expect(calls.offers("pending", 1)).toHaveLength(2);
        expect(calls.callOf("actor")?.id).toBe(target);
        expect(calls.answer("actor", command, 2).updated).toEqual([]);
      });
    }
  }

  it("binds stale Start, add, busy room controls and Switch to the current admission, including reentry", () => {
    const start = { to: "new", kind: "video", intent: "start", expected: null } as const;
    const id = service.startRoomCall("host", "f\0office", "audio", ["actor", "other"]).updated[0];
    respond(service, "actor", id, "accept");
    respond(service, "other", id, "accept");
    const target = service.startRoomCall("next", "f\0other", "video", ["actor"]).updated[0];
    const stale = choice(service, "actor", target, "switch");
    const add = { to: "new", kind: "audio", intent: "invite", expected: stale.expected } as const;
    expect(service.startRoomCall("actor", "f\0elsewhere", "video", ["new"]).notice[0].kind).toBe("busy");
    expect(service.join("actor", id).updated).toEqual([]);
    expect(service.join("actor", target).notice[0].kind).toBe("busy");
    expect(service.invite("actor", start, 0).ring).toEqual([]);
    expect(service.invite("actor", { ...add, kind: "video" }, 0).ring).toEqual([]);
    service.leave("actor", id);
    expect(service.invite("actor", add, 1).ring).toEqual([]);
    expect(service.answer("actor", { ...stale, expected: null }, 1).updated).toEqual([]);
    service.join("actor", id);
    const current = seat(service, "actor");
    expect(current!.membership).not.toBe(stale.expected!.membership);
    expect(service.invite("actor", add, 2).ring).toEqual([]);
    expect(service.answer("actor", stale, 2).updated).toEqual([]);
    expect(seat(service, "actor")).toEqual(current);
    expect(service.offers("actor", 2)).toHaveLength(1);
    expect(service.offers("new", 2)).toHaveLength(0);
  });

  it("requires a fresh click on a changed audience and never extends an offer deadline", () => {
    const id = service.startRoomCall("host", "f\0A", "video", ["one", "two", "three"], 10).updated[0];
    const second = choice(service, "two", id, "accept");
    const result = respond(service, "one", id, "accept", 50);
    expect(result.ring.map(r => r.to)).toEqual(["two", "three"]);
    const renewed = choice(service, "two", id, "accept");
    expect(renewed.offerId).toBe(second.offerId);
    expect(renewed.rosterRevision!).toBeGreaterThan(second.rosterRevision!);
    for (const answer of ["accept", "reject"] as const) {
      expect(service.answer("two", { ...second, answer }, 51).updated).toEqual([]);
    }
    expect(service.answer("two", renewed, 55).updated).toEqual([id]);
    expect(service.expire(9 + CALL_OFFER_LIFETIME_MS).ended).toEqual([]);
    const expired = service.expire(10 + CALL_OFFER_LIFETIME_MS);
    expect(expired.ended).toMatchObject([{ to: "three", reason: "cancelled", expired: true }]);
    expect(invite(service, "host", "three", "video", 70_000).ring).toHaveLength(1);
  });

  it("uses a fresh ID after decline and rejects a delayed response or a different recipient", () => {
    const id = invite(service, "host", "peer", "audio").updated[0];
    respond(service, "peer", id, "accept");
    invite(service, "host", "actor", "audio");
    const first = choice(service, "actor", id, "reject");
    service.answer("actor", first, 1);
    invite(service, "host", "actor", "audio", 2);
    const fresh = choice(service, "actor", id, "accept");
    expect(fresh.offerId).not.toBe(first.offerId);
    expect(fresh.rosterRevision).toBe(first.rosterRevision);
    expect(service.answer("actor", first, 3).updated).toEqual([]);
    expect(service.answer("stranger", fresh, 3).updated).toEqual([]);
    expect(service.answer("actor", { ...fresh, kind: "video" }, 3).updated).toEqual([]);
    expect(service.answer("actor", fresh, 4).updated).toEqual([id]);
  });

  it.each([5, 100, 0])("commits an exact Switch only while the offer has time remaining (%i ms)", remaining => {
    const source = invite(service, "prior", "actor", "audio").updated[0];
    respond(service, "actor", source, "accept");
    const old = seat(service, "actor");
    const target = invite(service, "host", "actor", "video").updated[0];
    const command = { ...choice(service, "actor", target, "switch"), pageGeneration: 1, operationId: 2 };
    const now = CALL_OFFER_LIFETIME_MS - remaining;
    service.expire(now);
    const result = service.perform("actor", command, () => service.answer("actor", command, now));
    service.expire(CALL_OFFER_LIFETIME_MS + 1);
    if (remaining > 0) {
      expect(result.admission).toEqual({ pageGeneration: 1, operationId: 2 });
      expect(seat(service, "actor")).toMatchObject({ callId: target, kind: "video" });
    } else {
      expect(result.admission).toBeUndefined();
      expect(seat(service, "actor")).toEqual(old);
    }
  });

  it("expires a Switch target with no effect on the source and rejects a late answer at capacity two", () => {
    const calls = new CallService({ maxParticipants: 2 });
    const original = invite(calls, "prior", "actor", "video").updated[0];
    respond(calls, "actor", original, "accept");
    const old = seat(calls, "actor");
    const target = calls.startRoomCall("host", "f\0A", "audio", ["actor"]).updated[0];
    const late = choice(calls, "actor", target, "switch");
    expect(calls.join("other", target).notice).toContainEqual({ to: "actor", kind: "full" });
    expect(calls.answer("actor", late, 1).updated).toEqual([]);
    expect(calls.get(target)?.participants.size).toBe(2);
    const expiring = invite(calls, "new", "actor", "audio").updated[0];
    expect(respond(calls, "actor", expiring, "switch", CALL_OFFER_LIFETIME_MS).notice[0].kind).toBe("unavailable");
    expect(seat(calls, "actor")).toEqual(old);
  });

  it("bounds live offers and removes only the exact retiring sponsor's invitations on switch or disconnect", () => {
    const ids = Array.from({ length: MAX_CALL_OFFERS }, (_, i) => invite(service, "s" + i, "actor", "video").updated[0]);
    expect(invite(service, "extra", "actor", "audio").notice[0].kind).toBe("limit");
    expect(service.callOf("extra")).toBeUndefined();
    const other = invite(service, "extra", "s0", "video").updated[0];
    const first = choice(service, "actor", ids[0], "accept");
    const transferred = respond(service, "s0", other, "switch");
    expect(transferred.ended).toContainEqual({ to: "actor", callId: ids[0], offerId: first.offerId, reason: "cancelled" });
    expect(service.offers("actor", 1).map(c => c.id)).toEqual(ids.slice(1));
    expect(invite(service, "extra", "actor", "video", 1).ring).toHaveLength(1);
    service.disconnect("s1");
    expect(service.offers("actor", 1)).toHaveLength(MAX_CALL_OFFERS - 1);
    service.disconnect("actor");
    expect(service.offers("actor", 1)).toHaveLength(0);
  });

  it("rejects unstamped or replayed decisions and stale pages without dispatching them", () => {
    const command = { pageGeneration: 1, operationId: 1, expected: null };
    const run = () => invite(service, "actor", "target", "video");
    expect(service.perform("actor", {}, run).effect.notice[0].kind).toBe("reload");
    const admitted = service.perform("actor", command, run);
    expect(admitted.admission).toEqual({ pageGeneration: 1, operationId: 1 });
    service.leave("actor", admitted.effect.updated[0]);
    expect(service.perform("actor", command, run).decision?.outcome).toBe("rejected");
    expect(service.restore("actor", 2)).toBe(true);
    expect(service.restore("actor", 2)).toBe(true);
    const action = { ...command, operationId: 3, pageGeneration: 2 };
    expect(service.perform("actor", action, run).admission).toEqual({ pageGeneration: 2, operationId: 3 });
    service.leave("actor", service.callOf("actor")!.id);
    // A repeated read can recover a lost reply, never reopen a spent operation.
    expect(service.restore("actor", 2)).toBe(true);
    expect(service.restore("actor", 1)).toBe(false);
    expect(service.perform("actor", action, run).decision?.outcome).toBe("rejected");
    expect(service.perform("actor", { ...command, operationId: 2 }, run).decision?.outcome).toBe("rejected");
    expect(service.callOf("actor")).toBeUndefined();
  });
});
