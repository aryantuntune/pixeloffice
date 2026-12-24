import type { Client } from "colyseus";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PresenceState, S2C, type PlayerSnapshot } from "@pixeloffice/shared";
import { OfficeRoom } from "./office.room";

// Exercise the actual room. Replace only the transport and seed the connected
// snapshots so these tests do not require a listening socket or a real IdP.
describe("companion reports", () => {
  let room: OfficeRoom;
  const ip = "192.0.2.1";

  beforeEach(() => {
    room = new OfficeRoom();
    room.autoDispose = false;
    room.setPatchRate(null);
  });

  afterEach(() => {
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
  });

  function connect(id: string, optedIn = true, address = ip, isNpc = false) {
    const send = vi.fn();
    const player: PlayerSnapshot = {
      sessionId: id, userId: id, name: "Test", department: "Design", avatarId: "ruby",
      dir: "up", x: 31, y: 31, presence: PresenceState.AVAILABLE, source: "SYSTEM",
      floorId: "floor-2", isNpc,
    };
    const client = { sessionId: id, send } as unknown as Client;
    room.clients.push(client);
    if (!isNpc) room["sessionClients"].set(id, client);
    room["players"].set(id, player);
    room["locationSync"].set(id, optedIn);
    room["sessionIp"].set(client, address);
    return { player, send };
  }

  it("applies a floor once and only broadcasts the tag for a repeat", () => {
    const { player, send } = connect("one");
    expect(room.applyFloorReport(ip, "ground")).toBe(1);
    expect(player).toMatchObject({ floorId: "ground", place: "OFFICE" });
    expect(send).toHaveBeenCalledWith(S2C.FLOOR_CHANGED, expect.objectContaining({ selfFloorId: "ground" }));
    send.mockClear();
    expect(room.applyFloorReportBySession("one", "ground")).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(S2C.LOCATION, { sessionId: "one", place: "OFFICE" });
  });

  it("returns to Remote without changing position or publishing outside this floor", () => {
    const { player, send } = connect("one");
    const other = connect("two", true, "192.0.2.2");
    expect(room.applyFloorReportBySession("one", "ground")).toBe(1);
    const onGround = { ...player };
    send.mockClear();
    other.send.mockClear();
    expect(room.applyRemoteReportBySession("one")).toBe(1);
    expect(player).toEqual({ ...onGround, place: "REMOTE" });
    expect(send.mock.calls).toEqual([[S2C.LOCATION, { sessionId: "one", place: "REMOTE" }]]);
    expect(other.send).not.toHaveBeenCalled();
    expect(other.player.place).toBeUndefined();
  });

  it("changes Office to Remote by IP and broadcasts the tag only to this floor", () => {
    const { player, send } = connect("one");
    const observer = connect("observer", false, "192.0.2.2");
    const absent = connect("elsewhere", true, "192.0.2.3");
    absent.player.floorId = "ground";
    expect(room.applyFloorReport(ip, "floor-2")).toBe(1);
    expect(player.place).toBe("OFFICE");
    const before = { ...player };
    for (const spy of [send, observer.send, absent.send]) spy.mockClear();

    expect(room.applyRemoteReport(ip)).toBe(1);
    expect(player).toEqual({ ...before, place: "REMOTE" });
    const messages = [[S2C.LOCATION, { sessionId: "one", place: "REMOTE" }]];
    expect(send.mock.calls).toEqual(messages);
    expect(observer.send.mock.calls).toEqual(messages);
    expect(absent.send).not.toHaveBeenCalled();
    expect(observer.player.place).toBeUndefined();
  });

  it("ignores absent targets, opted-out people and NPCs for both places", () => {
    const off = connect("off", false);
    const npc = connect("npc", true, ip, true);
    for (const id of ["off", "npc", "unknown"]) {
      expect(room.applyFloorReportBySession(id, "ground")).toBe(0);
      expect(room.applyRemoteReportBySession(id)).toBe(0);
    }
    expect(room.applyFloorReport(ip, "ground")).toBe(0);
    expect(room.applyRemoteReport(ip)).toBe(0);
    expect(off.send).not.toHaveBeenCalled();
    expect(npc.send).not.toHaveBeenCalled();
  });

  it("requires a valid floor and an identified session", () => {
    const { send } = connect("one");
    expect(room.applyFloorReportBySession("one", "missing")).toBe(0);
    expect(room.applyFloorReport(ip, "missing")).toBe(0);
    expect(room.applyFloorReport(undefined, "ground")).toBe(0);
    expect(room.applyRemoteReport(undefined)).toBe(0);
    expect(room.applyFloorReport("192.0.2.2", "ground")).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
});
