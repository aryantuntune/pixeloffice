import { describe, it, expect, beforeEach } from "vitest";
import { CallService } from "./call.service";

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
    service.answer("b", "c1", "accept");
    service.answer("c", "c1", "accept");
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
    const effect = service.invite("alice", "bob", "video");
    expect(effect.ring).toEqual([{ to: "bob", callId: "c1", from: "alice" }]);
    expect(effect.updated).toEqual(["c1"]);

    const call = service.get("c1");
    expect(call).toBeDefined();
    expect(call?.kind).toBe("video");
    expect(call?.participants.has("alice")).toBe(true);
    expect(call?.invites.get("bob")).toBe("alice");
  });

  it("handles accept and allows inviting a third participant", () => {
    service.invite("alice", "bob", "audio");
    const acceptEffect = service.answer("bob", "c1", "accept");
    expect(acceptEffect.updated).toEqual(["c1"]);

    const call = service.get("c1");
    expect(call?.participants.has("alice")).toBe(true);
    expect(call?.participants.has("bob")).toBe(true);
    expect(call?.invites.size).toBe(0);

    const thirdEffect = service.invite("alice", "carol", "audio");
    expect(thirdEffect.ring).toEqual([{ to: "carol", callId: "c1", from: "alice" }]);
    expect(thirdEffect.updated).toEqual(["c1"]);

    service.answer("carol", "c1", "accept");
    expect(call?.participants.size).toBe(3);
    expect(call?.participants.has("carol")).toBe(true);
  });

  it("merges two calls into one when recipient answers with merge", () => {
    // Alice calls Bob (c1) -> Bob accepts
    service.invite("alice", "bob", "audio");
    service.answer("bob", "c1", "accept");

    // Carol calls Bob (c2, Carol is participant, Bob is invited)
    const carolEffect = service.invite("carol", "bob", "audio");
    expect(carolEffect.ring).toEqual([{ to: "bob", callId: "c2", from: "carol" }]);

    // Bob answers c2 with "merge" -> folds into c1
    const mergeEffect = service.answer("bob", "c2", "merge");
    expect(mergeEffect.updated).toEqual(["c1"]);
    expect(service.get("c2")).toBeUndefined();
    expect(mergeEffect.ended.find((e) => e.callId === "c2")).toBeUndefined();

    const surviving = service.get("c1");
    expect(surviving?.participants.has("alice")).toBe(true);
    expect(surviving?.participants.has("bob")).toBe(true);
    expect(surviving?.participants.has("carol")).toBe(true);
  });

  it("merges participants, cancels old and ambiguous dual offers, and keeps an independent valid survivor offer", () => {
    const survivor = service.invite("first", "actor", "audio").updated[0];
    service.answer("actor", survivor, "accept");
    service.invite("first", "dual", "audio");
    service.invite("first", "retained", "audio");
    const retired = service.invite("source", "actor", "video").updated[0];
    service.invite("source", "old-only", "video");
    service.invite("source", "dual", "video");

    const effect = service.answer("actor", retired, "merge");
    expect(effect.updated).toEqual([survivor]);
    expect(effect.ring).toEqual([]);
    expect(effect.ended).toEqual([
      { to: "old-only", callId: retired, reason: "cancelled" },
      { to: "dual", callId: retired, reason: "cancelled" },
      { to: "dual", callId: survivor, reason: "cancelled" },
    ]);
    expect(service.get(retired)).toBeUndefined();
    const remaining = service.get(survivor)!;
    expect([...remaining.participants.keys()]).toEqual(["first", "actor", "source"]);
    expect([...remaining.invites]).toEqual([["retained", "first"]]);
    expect(service.answer("old-only", retired, "accept").updated).toEqual([]);
    expect(service.answer("old-only", survivor, "accept").updated).toEqual([]);
    expect(service.answer("dual", survivor, "accept").updated).toEqual([]);
    expect(service.answer("retained", survivor, "accept").updated).toEqual([survivor]);
    expect(remaining.participants.size).toBe(4);
    expect(remaining.invites.size).toBe(0);
  });

  it("cancels survivor offers overflowing the merged participant cap in insertion order", () => {
    const survivor = service.invite("a", "actor", "audio").updated[0];
    service.answer("actor", survivor, "accept");
    service.invite("a", "first", "audio");
    service.invite("a", "last", "audio");
    const retired = service.invite("c", "actor", "video").updated[0];
    const effect = service.answer("actor", retired, "merge");
    expect(effect.ended).toEqual([{ to: "last", callId: survivor, reason: "cancelled" }]);
    const remaining = service.get(survivor)!;
    expect([...remaining.invites]).toEqual([["first", "a"]]);
    expect(remaining.participants.size + remaining.invites.size).toBe(4);
    expect(service.answer("last", survivor, "accept").updated).toEqual([]);
    expect(service.answer("first", survivor, "accept").updated).toEqual([survivor]);
  });

  it("resolves a moved participant's survivor ring without a same-ID cancellation of their new membership", () => {
    const survivor = service.invite("a", "actor", "audio").updated[0];
    service.answer("actor", survivor, "accept");
    service.invite("a", "c", "audio");
    const retired = service.invite("c", "actor", "video").updated[0];
    const prior = service.get(retired)!.participants.get("c");
    const effect = service.answer("actor", retired, "merge");
    expect(effect.ended).toEqual([]);
    expect(effect.updated).toEqual([survivor]);
    expect(service.get(survivor)!.invites.has("c")).toBe(false);
    expect(service.get(survivor)!.participants.get("c")).toBeDefined();
    expect(service.get(survivor)!.participants.get("c")).not.toBe(prior);
    expect(service.leave("c", retired, prior).ended).toEqual([]);
    expect(service.callOf("c")?.id).toBe(survivor);
  });

  it("does not retain a survivor offer to an expired invitee during merge", () => {
    const live = new Set(["a", "actor", "c", "stale"]);
    let seq = 0;
    const scoped = new CallService({ eligible: id => live.has(id), newId: () => "merge" + (++seq) });
    const survivor = scoped.invite("a", "actor", "audio").updated[0];
    scoped.answer("actor", survivor, "accept");
    scoped.invite("a", "stale", "audio");
    const retired = scoped.invite("c", "actor", "audio").updated[0];
    live.delete("stale");
    expect(scoped.answer("actor", retired, "merge").ended).toEqual([
      { to: "stale", callId: survivor, reason: "cancelled" },
    ]);
    expect(scoped.get(survivor)!.invites.size).toBe(0);
  });

  it("switches calls when recipient answers with switch", () => {
    // Alice calls Bob (c1) -> Bob accepts
    service.invite("alice", "bob", "audio");
    service.answer("bob", "c1", "accept");

    // Carol calls Bob (c2)
    service.invite("carol", "bob", "audio");

    // Bob answers c2 with "switch" -> leaves c1 (alice gets empty), joins c2
    const switchEffect = service.answer("bob", "c2", "switch");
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

    cappedService.invite("alice", "bob", "audio");
    cappedService.answer("bob", "c1", "accept");

    const fullEffect = cappedService.invite("alice", "carol", "audio");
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
    service.invite("x", "y", "audio");
    const badJoin = service.join("z", "c2");
    expect(badJoin.notice).toEqual([{ to: "z", kind: "unavailable" }]);

    // Teardown when all leave
    service.leave("alice", "c1");
    service.leave("dave", "c1");
    expect(service.roomCall(roomKey)).toBeUndefined();
  });

  it("verifies sharesCall gate correctly", () => {
    service.invite("alice", "bob", "audio");
    // Before Bob accepts:
    expect(service.sharesCall("alice", "bob")).toBe(false);

    service.answer("bob", "c1", "accept");
    // After Bob accepts:
    expect(service.sharesCall("alice", "bob")).toBe(true);
    expect(service.sharesCall("alice", "carol")).toBe(false);
  });

  it("disconnect destroys call and reports empty to remaining participant", () => {
    service.invite("alice", "bob", "audio");
    service.answer("bob", "c1", "accept");

    const dcEffect = service.disconnect("alice");
    expect(dcEffect.ended).toContainEqual({ to: "bob", callId: "c1", membership: expect.any(String), reason: "empty" });
    expect(service.get("c1")).toBeUndefined();
  });

  it("rejecting an invite notifies inviter and destroys empty call", () => {
    service.invite("alice", "bob", "audio");
    const rejectEffect = service.answer("bob", "c1", "reject");

    expect(rejectEffect.ended).toContainEqual({ to: "bob", callId: "c1", reason: "rejected" });
    expect(rejectEffect.ended).toContainEqual({ to: "alice", callId: "c1", membership: expect.any(String), reason: "empty" });
    expect(rejectEffect.notice).toEqual([{ to: "alice", kind: "declined", about: "bob" }]);
    expect(service.get("c1")).toBeUndefined();
  });
  it.each(["accept", "switch", "merge"] as const)("rechecks a full destination before %s and never retires the prior admission", answer => {
    const target = service.startRoomCall("host", "floor\0meeting", "audio", ["host", "invitee"]);
    const targetId = target.updated[0];
    // Explicit legitimate room joins fill the room after the invitation.
    for (const id of ["one", "two", "three"]) service.join(id, targetId);
    const room = service.get(targetId)!;
    const targetBefore = [...room.participants];
    let prior: { id: string; membership: string; people: [string, string][] } | undefined;
    if (answer !== "accept") {
      const original = service.invite("prior", "invitee", "video").updated[0];
      service.answer("invitee", original, "accept");
      const call = service.get(original)!;
      prior = { id: original, membership: call.participants.get("invitee")!, people: [...call.participants] };
    }
    const result = service.answer("invitee", targetId, answer);
    expect(result.notice).toEqual([{ to: "invitee", kind: "full" }]);
    expect(result.ended).toEqual([{ to: "invitee", callId: targetId, reason: "cancelled" }]);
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
    const a = service.invite("first", "actor", "video").updated[0];
    service.answer("actor", a, "accept");
    service.invite("first", "third", "video");
    service.answer("third", a, "accept");
    const b = service.invite("other", "peer", "audio").updated[0];
    service.answer("peer", b, "accept");
    service.invite("other", "actor", "audio");
    const beforeA = [...service.get(a)!.participants], beforeB = [...service.get(b)!.participants];
    const effect = service.answer("actor", b, "merge");
    expect(effect.notice).toEqual([{ to: "actor", kind: "full" }]);
    expect([...service.get(a)!.participants]).toEqual(beforeA);
    expect([...service.get(b)!.participants]).toEqual(beforeB);
    expect(service.callOf("actor")?.id).toBe(a);
  });

  it("cancels only the ordinary departing sponsor's pending invitations, leaving the healthy group intact", () => {
    const callId = service.invite("sponsor", "peer1", "audio").updated[0];
    service.answer("peer1", callId, "accept");
    service.invite("sponsor", "peer2", "audio"); service.answer("peer2", callId, "accept");
    service.invite("sponsor", "pending", "audio");
    const retained = service.get(callId)!.participants.get("peer1");
    const effect = service.leave("sponsor", callId);
    expect(effect.ended).toContainEqual({ to: "pending", callId, reason: "cancelled" });
    expect(service.get(callId)!.participants.get("peer1")).toBe(retained);
    expect(service.get(callId)!.participants.has("peer2")).toBe(true);
    expect(service.get(callId)!.invites.has("pending")).toBe(false);
    expect(service.answer("pending", callId, "accept").updated).toEqual([]);
    expect(service.invite("peer1", "pending", "audio").ring).toHaveLength(1);
  });

  it("does not accept an expired sponsor or ineligible recipient before the cleanup sweep", () => {
    const live = new Set(["sponsor", "peer", "invitee"]);
    const scoped = new CallService({ eligible: id => live.has(id), newId: () => "local" });
    scoped.invite("sponsor", "peer", "audio");
    scoped.answer("peer", "local", "accept");
    scoped.invite("sponsor", "invitee", "audio");
    live.delete("sponsor");
    expect(scoped.answer("invitee", "local", "accept").notice).toEqual([{ to: "invitee", kind: "unavailable" }]);
    expect(scoped.get("local")!.participants.has("invitee")).toBe(false);
    expect(scoped.relay("peer", { to: "sponsor", data: {} })).toBeUndefined();
    live.delete("invitee");
    expect(scoped.invite("peer", "invitee", "audio").ring).toEqual([]);
  });

  it("refuses room Join while a destination participant is expired but not swept", () => {
    const live = new Set(["room-host", "actor", "prior"]);
    let seq = 0;
    const scoped = new CallService({ eligible: id => live.has(id), newId: () => "room" + (++seq) });
    const oldCall = scoped.invite("prior", "actor", "video").updated[0];
    scoped.answer("actor", oldCall, "accept");
    const target = scoped.startRoomCall("room-host", "floor\0meeting", "audio", ["room-host", "actor"]).updated[0];
    const oldMembership = scoped.callOf("actor")!.participants.get("actor");
    live.delete("room-host");
    expect(scoped.join("actor", target).notice).toEqual([{ to: "actor", kind: "unavailable" }]);
    expect(scoped.callOf("actor")?.id).toBe(oldCall);
    expect(scoped.callOf("actor")?.participants.get("actor")).toBe(oldMembership);
    expect(scoped.get(target)?.participants.has("actor")).toBe(false);
  });

  it("rejects an invalid busy Accept instead of silently switching", () => {
    const a = service.invite("source", "actor", "video").updated[0];
    service.answer("actor", a, "accept");
    const old = service.callOf("actor")!.participants.get("actor");
    const b = service.invite("target", "actor", "audio").updated[0];
    expect(service.answer("actor", b, "accept").notice).toEqual([{ to: "actor", kind: "unavailable" }]);
    expect(service.callOf("actor")?.id).toBe(a);
    expect(service.callOf("actor")?.participants.get("actor")).toBe(old);
  });

});
