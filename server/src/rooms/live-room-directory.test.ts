import { describe, expect, it, vi } from "vitest";
import { PresenceState, type PlayerSnapshot } from "@pixeloffice/shared";
import { gracefulShutdown } from "../lifecycle/shutdown";
import { LiveRoomDirectory, type LiveRoomAdapter } from "./live-room-directory";

const revision = 4;
const notice = { kind: "broadcast", message: "Synthetic announcement" } as const;
const person = (sessionId: string, userId = sessionId, isNpc = false): PlayerSnapshot => ({
  sessionId, userId, name: "Fixture", department: "Engineering", avatarId: "ruby",
  x: 1, y: 1, dir: "down", presence: PresenceState.AVAILABLE, source: "SYSTEM", ...(isNpc && { isNpc: true }),
});
const adapter = (players: PlayerSnapshot[], accepted = players.filter(p => !p.isNpc).length) => ({
  officeSnapshot: vi.fn(() => ({ revision, players })),
  enqueueOfficeToast: vi.fn(() => ({ attempted: players.filter(p => !p.isNpc).length, accepted })),
});

describe("live room directory", () => {
  it("keeps all registrations independent and uses the exact disposer on re-registration", () => {
    const dir = new LiveRoomDirectory(), a = adapter([person("a")]), b = adapter([person("b")]);
    expect(dir.roster(revision)).toEqual([]);
    const disposeA = dir.register(a);
    expect(dir.roster(revision)?.map(row => row.player.sessionId)).toEqual(["a"]);
    const disposeB = dir.register(b);
    expect(dir.roster(revision)?.map(row => row.player.sessionId)).toEqual(["a", "b"]);
    const replaceA = dir.register(a);
    disposeA(); disposeA();
    expect(dir.roster(revision)?.map(row => row.player.sessionId)).toEqual(["a", "b"]);
    disposeB();
    expect(dir.roster(revision)?.map(row => row.player.sessionId)).toEqual(["a"]);
    replaceA();
    expect(dir.roster(revision)).toEqual([]);
    expect(dir.enqueueToast(notice)).toEqual({ attempted: 0, accepted: 0, partial: false });
  });

  it("preserves all human sessions, distinguishes NPC rooms, rejects ambiguous/expired/unknown IDs", () => {
    const dir = new LiveRoomDirectory(), a = adapter([person("one", "user"), person("npc-1", "npc-1", true)]),
      b = adapter([person("two", "user"), person("npc-1", "npc-1", true), person("shared", "different")]);
    const removeA = dir.register(a), removeB = dir.register(b);
    expect(dir.roster(revision)?.filter(row => row.player.isNpc).map(row => row.roomKey)).toEqual([1, 2]);
    expect(dir.roster(revision)?.filter(row => row.player.userId === "user")).toHaveLength(2);
    expect(dir.human("one", revision)?.userId).toBe("user");
    expect(dir.human("two", revision)?.userId).toBe("user");
    expect(dir.human("npc-1", revision)).toBeNull();
    a.officeSnapshot.mockReturnValue({ revision, players: [person("shared", "other")] });
    expect(dir.human("shared", revision)).toBeNull();
    expect(dir.human("one", revision)).toBeNull();
    removeB();
    expect(dir.human("shared", revision)?.userId).toBe("other");
    removeA();
    expect(dir.human("shared", revision)).toBeNull();
  });

  it("does not widen the legacy Calendar session-ID-only lookup", () => {
    const dir = new LiveRoomDirectory(), a = adapter([person("a")]), b = adapter([person("b")]);
    dir.register(a);
    expect(dir.legacyCalendarHuman("a", revision)?.userId).toBe("a");
    const removeB = dir.register(b);
    expect(dir.legacyCalendarHuman("a", revision)).toBeNull();
    expect(dir.human("a", revision)?.userId).toBe("a"); // JWT-bound HR can resolve.
    expect(dir.legacyCalendarHuman("b", revision)?.userId).toBe("b");
    removeB();
    // Preserve prior scope (newest registration or none) until #120.
    expect(dir.legacyCalendarHuman("a", revision)).toBeNull();
    expect(dir.human("a", revision)?.userId).toBe("a");
  });

  it("fails closed for a failed snapshot or an incompletely installed revision", () => {
    const dir = new LiveRoomDirectory(), a = adapter([person("a")]), b = adapter([person("b")]);
    dir.register(a); const removeB = dir.register(b);
    b.officeSnapshot.mockImplementation(() => { throw new Error("fixture"); });
    expect(dir.roster(revision)).toBeNull();
    expect(dir.human("a", revision)).toBeNull();
    b.officeSnapshot.mockReturnValue({ revision: revision - 1, players: [person("b")] });
    expect(dir.roster(revision)).toBeNull();
    removeB();
    expect(dir.human("a", revision)?.userId).toBe("a");
  });

  it("filters retired entries during a snapshot and refuses newly registered unsampled rooms", () => {
    const dir = new LiveRoomDirectory(), a = adapter([person("a")]), b = adapter([person("b")]);
    const removeA = dir.register(a);
    dir.register(b);
    b.officeSnapshot.mockImplementation(() => { removeA(); return { revision, players: [person("b")] }; });
    expect(dir.roster(revision)?.map(row => row.player.sessionId)).toEqual(["b"]);
    const c = adapter([person("c")]);
    b.officeSnapshot.mockImplementationOnce(() => { dir.register(c); return { revision, players: [person("b")] }; });
    expect(dir.roster(revision)).toBeNull();
    expect(dir.roster(revision)?.map(row => row.player.sessionId)).toEqual(["b", "c"]);
  });

  it("fans out once, counts acceptance not delivery, isolates failed rooms and ignores NPC-only rooms", () => {
    const dir = new LiveRoomDirectory();
    const first = adapter([person("a"), person("b")], 1);
    const broken: LiveRoomAdapter = { officeSnapshot: () => ({ revision, players: [] }),
      enqueueOfficeToast: vi.fn(() => { throw Error("fixture"); }) };
    const last = adapter([person("c")]), npcs = adapter([person("npc-1", "npc-1", true)]);
    dir.register(first); dir.register(broken); dir.register(last); dir.register(npcs);
    expect(dir.enqueueToast(notice)).toEqual({ attempted: 3, accepted: 2, partial: true });
    for (const a of [first, broken, last, npcs]) {
      expect(a.enqueueOfficeToast).toHaveBeenCalledOnce(); expect(a.enqueueOfficeToast).toHaveBeenCalledWith(notice);
    }
  });

  it("does not claim acceptance for a malformed adapter tally", () => {
    const dir = new LiveRoomDirectory();
    for (const result of [{ attempted: 0, accepted: 1 }, { attempted: 1, accepted: NaN },
      { attempted: -1, accepted: 0 }]) {
      dir.register({ officeSnapshot: () => ({ revision, players: [] }), enqueueOfficeToast: () => result });
    }
    expect(dir.enqueueToast(notice)).toEqual({ attempted: 0, accepted: 0, partial: true });
  });

  it("same directory fans out restart before drain, even with a throwing room", async () => {
    const dir = new LiveRoomDirectory(), order: string[] = [];
    const adapter = (label: string): LiveRoomAdapter => ({
      officeSnapshot: () => ({ revision, players: [] }),
      enqueueOfficeToast: toast => {
        expect(toast.kind).toBe("broadcast");
        order.push(label);
        if (label === "broken") throw Error("fixture");
        return { attempted: 1, accepted: 1 };
      },
    });
    for (const room of ["room1", "broken", "room2"]) dir.register(adapter(room));
    const exit = vi.fn();
    await gracefulShutdown({
      enqueueRestartToast: toast => dir.enqueueToast(toast),
      layouts: { async beginDrain() { order.push("quiesce"); }, transportDrained: () => true,
        async releaseAfterDrain() { order.push("release"); } },
      gameServer: { async gracefullyShutdown() { order.push("drain"); } },
      httpServer: { close(cb) { cb?.(); } }, exit,
      setTimer: () => ({}), logger: { log() {}, error() {} },
    });
    expect(order).toEqual(["quiesce", "room1", "broken", "room2", "drain", "release"]);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
