import { ClientState, type Client } from "colyseus";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { S2C, type MovePayload, type PlayerSnapshot } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));
const rooms: OfficeRoom[] = [];

function office() {
  const room = new OfficeRoom();
  room.autoDispose = false;
  room.setPatchRate(null);
  room["wireServiceListeners"]();
  rooms.push(room);
  return room;
}

afterEach(() => {
  for (const room of rooms.splice(0)) {
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
  }
  vi.restoreAllMocks();
});

async function join(room: OfficeRoom, id: string) {
  vi.spyOn(container.auth, "authenticate").mockResolvedValueOnce({
    userId: id, name: id, department: "Design", avatarId: "ruby",
  });
  const send = vi.fn();
  const client = { sessionId: id, state: ClientState.JOINING, send } as unknown as Client;
  room.clients.push(client);
  await room.onJoin(client, {});
  room.clock.tick();
  const snap = room["players"].get(id)!;
  expect(send).toHaveBeenCalledWith(S2C.WELCOME, expect.anything());
  snap.floorId = room["mainOfficeFloorId"];
  const move = (payload: MovePayload) => room["handleMove"](client, payload);
  return { client, send, snap, move };
}

const step = (x: number, y: number, dir: MovePayload["dir"] = "right", moving = true): MovePayload =>
  ({ x, y, dir, moving });

function position(snap: PlayerSnapshot, x: number, y: number) {
  Object.assign(snap, { x, y });
}
function npc(room: OfficeRoom, snap: PlayerSnapshot, x: number, y: number, floorId = snap.floorId) {
  room["players"].set("npc", { ...snap, sessionId: "npc", userId: "npc", isNpc: true, x, y, floorId });
}

it.each([false, true])("commits only the first competing step (reverse=%s); rejects a later stale idle before activity", async reverse => {
  const room = office();
  const a = await join(room, "a");
  const b = await join(room, "b");
  const observer = await join(room, "observer");
  position(a.snap, 41, 20); position(b.snap, 43, 20); position(observer.snap, 41, 19);
  const [winner, loser] = reverse ? [b, a] : [a, b];
  const winnerStep = step(42, 20, reverse ? "left" : "right");
  const loserStep = step(42, 20, reverse ? "right" : "left");
  const loserStart = { x: loser.snap.x, y: loser.snap.y };
  const activity = vi.spyOn(container.presence, "activity");
  const refresh = vi.spyOn(room, "refreshRoom" as never);
  for (const p of [a, b, observer]) p.send.mockClear();

  winner.move(winnerStep);
  loser.move(loserStep);
  expect(winner.snap).toMatchObject({ x: 42, y: 20 });
  expect(loser.snap).toMatchObject(loserStart);
  expect(loser.send).toHaveBeenCalledWith(S2C.PLAYER_TELEPORTED, {
    sessionId: loser.client.sessionId, ...loserStart,
  });
  expect(observer.send.mock.calls).toEqual([[S2C.PLAYER_MOVED, {
    sessionId: winner.client.sessionId, ...winnerStep,
  }]]);
  expect(activity).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledOnce();

  winner.move(step(reverse ? 43 : 41, 20, reverse ? "right" : "left"));
  observer.send.mockClear(); loser.send.mockClear(); activity.mockClear(); refresh.mockClear();
  loser.move({ ...loserStep, moving: false });
  expect(loser.snap).toMatchObject(loserStart);
  expect(loser.send.mock.calls).toEqual([[S2C.PLAYER_TELEPORTED, {
    sessionId: loser.client.sessionId, ...loserStart,
  }]]);
  expect(observer.send).not.toHaveBeenCalled();
  expect(activity).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();

  loser.move(loserStep); // A new explicit step, not a deferred arrival.
  expect(loser.snap).toMatchObject({ x: 42, y: 20 });
  expect(observer.send.mock.calls).toEqual([[S2C.PLAYER_MOVED, {
    sessionId: loser.client.sessionId, ...loserStep,
  }]]);
});

it("settles observers once at a previously walking loser's confirmed tile without treating the denial as activity", async () => {
  const room = office();
  const walker = await join(room, "walker");
  const blocker = await join(room, "blocker");
  const observer = await join(room, "observer");
  position(walker.snap, 40, 20); position(blocker.snap, 42, 20); position(observer.snap, 41, 19);
  walker.move(step(41, 20));
  expect(walker.snap).toMatchObject({ x: 41, y: 20 });
  expect(room["walking"].has("walker")).toBe(true);
  for (const p of [walker, blocker, observer]) p.send.mockClear();
  const activity = vi.spyOn(container.presence, "activity");
  const refresh = vi.spyOn(room, "refreshRoom" as never);

  walker.move(step(42, 20));
  walker.move(step(42, 20));
  walker.move(step(42, 20, "right", false));
  expect(walker.snap).toMatchObject({ x: 41, y: 20, dir: "right" });
  expect(walker.send.mock.calls).toEqual(Array.from({ length: 3 }, () =>
    [S2C.PLAYER_TELEPORTED, { sessionId: "walker", x: 41, y: 20 }]));
  for (const peer of [observer, blocker]) expect(peer.send.mock.calls).toEqual([[
    S2C.PLAYER_MOVED, { sessionId: "walker", x: 41, y: 20, dir: "right", moving: false },
  ]]);
  expect(room["walking"].has("walker")).toBe(false);
  expect(activity).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});

it("uses current same-floor human/NPC occupancy, not a different room/floor; permits a stationary overlap or its exit", async () => {
  const room = office();
  const elsewhere = office();
  const mover = await join(room, "mover");
  const peer = await join(room, "peer");
  const other = await join(elsewhere, "other");
  position(mover.snap, 41, 20); position(peer.snap, 42, 20); position(other.snap, 42, 20);
  mover.move(step(42, 20));
  expect(mover.snap).toMatchObject({ x: 41, y: 20 });
  peer.snap.floorId = "floor-1";
  npc(room, mover.snap, 42, 20);
  mover.move(step(42, 20));
  expect(mover.snap).toMatchObject({ x: 41, y: 20 });
  room["players"].get("npc")!.floorId = "floor-1";
  mover.move(step(42, 20));
  expect(mover.snap).toMatchObject({ x: 42, y: 20 });

  // An ambient move can create existing co-location. None of the human
  // rule, stationary turn or ordinary exit can move the other person/NPC.
  peer.snap.floorId = mover.snap.floorId;
  npc(room, mover.snap, 42, 20);
  mover.move(step(42, 20, "up", false));
  expect(mover.snap).toMatchObject({ x: 42, y: 20, dir: "up" });
  mover.move(step(43, 20));
  expect(mover.snap).toMatchObject({ x: 43, y: 20 });
  expect(peer.snap).toMatchObject({ x: 42, y: 20 });
  expect(room["players"].get("npc")).toMatchObject({ x: 42, y: 20 });
});

it("rejects occupied portal origin or an idle report before landing work, then crosses only on fresh explicit walking", async () => {
  const room = office();
  const rider = await join(room, "rider");
  const floor = room["floors"].get(rider.snap.floorId!)!;
  const lift = floor.portals[0];
  const start = { x: lift.x - 1, y: lift.y };
  position(rider.snap, start.x, start.y);
  npc(room, rider.snap, lift.x, lift.y);
  const land = vi.spyOn(container.arrivals, "land");
  const activity = vi.spyOn(container.presence, "activity");
  rider.send.mockClear();
  rider.move(step(lift.x, lift.y));
  expect(rider.snap).toMatchObject({ ...start, floorId: floor.id });
  expect(land).not.toHaveBeenCalled();
  expect(activity).not.toHaveBeenCalled();
  expect(rider.send.mock.calls).toEqual([[S2C.PLAYER_TELEPORTED, { sessionId: "rider", ...start }]]);
  room["players"].delete("npc");
  rider.move(step(lift.x, lift.y, "right", false));
  expect(land).not.toHaveBeenCalled();
  expect(activity).not.toHaveBeenCalled();
  rider.move(step(lift.x, lift.y));
  expect(land).toHaveBeenCalledOnce();
  expect(rider.snap.floorId).toBe(lift.toFloorId);
  expect(rider.send.mock.calls.filter(([type]) => type === S2C.FLOOR_CHANGED)).toHaveLength(1);
});

it("does not bypass stale/paused/foreign socket or exhausted rate-budget gates", async () => {
  const room = office();
  const mover = await join(room, "mover");
  const observer = await join(room, "observer");
  position(mover.snap, 40, 20); position(observer.snap, 42, 20);
  mover.move(step(41, 20));
  const floorId = mover.snap.floorId!;
  const revision = room["layout"].revision;
  const blocked = { ...step(42, 20), floorId, layoutRevision: revision };
  const activity = vi.spyOn(container.presence, "activity");
  mover.send.mockClear(); observer.send.mockClear();
  mover.move({ ...blocked, layoutRevision: revision + 1 });
  expect(mover.send.mock.calls).toEqual([[S2C.PLAYER_TELEPORTED, {
    sessionId: "mover", x: 41, y: 20, supersededBy: { revision, floorId },
  }]]);
  expect(observer.send).not.toHaveBeenCalled();
  vi.spyOn(container.layouts, "paused", "get").mockReturnValueOnce(true);
  mover.move(blocked);
  expect(observer.send).not.toHaveBeenCalled();
  expect(room["walking"].has("mover")).toBe(true);
  mover.send.mockClear();
  room["handleMove"]({ ...mover.client } as Client, blocked);
  vi.spyOn(room["moveBuckets"].get("mover")!, "tryRemove").mockReturnValueOnce(false);
  mover.move(blocked);
  expect(mover.send).not.toHaveBeenCalled();
  expect(observer.send).not.toHaveBeenCalled();
  expect(activity).not.toHaveBeenCalled();
  expect(mover.snap).toMatchObject({ x: 41, y: 20 });
});

it("retires the transient advertised walk on normal idle, instant relocation, layout reset and departure", async () => {
  const room = office();
  const mover = await join(room, "mover");
  position(mover.snap, 40, 20);
  const floorId = mover.snap.floorId!;
  mover.move(step(41, 20));
  mover.move(step(41, 20, "right", false));
  expect(room["walking"].size).toBe(0);
  mover.move(step(42, 20));
  room["moveTo"](mover.client, mover.snap, { floorId, x: 41, y: 20 });
  expect(room["walking"].size).toBe(0);
  mover.move(step(42, 20));
  room["stageLayout"](container.layouts.active).apply();
  expect(room["walking"].size).toBe(0);
  mover.move(step(43, 20));
  expect(room["walking"].size).toBe(1);
  room.onLeave(mover.client);
  expect(room["walking"].size).toBe(0);
});
