import type { Client, RoomException } from "colyseus";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { S2C } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

const rooms: OfficeRoom[] = [];
afterEach(() => {
  for (const room of rooms.splice(0)) {
    for (const client of room.clients) room.onLeave(client);
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
  }
  vi.restoreAllMocks();
});

function controlled(Room = OfficeRoom) {
  let elapsed = 37.5;
  let wall = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => wall);
  const room = new Room(undefined, () => elapsed);
  rooms.push(room);
  room.autoDispose = false;
  room.setPatchRate(null);
  const frame = (ms: number, change = 0) => {
    elapsed += ms;
    wall += change;
    room.broadcastPatch();
    return wall;
  };
  return { room, frame };
}

async function arrive(room: OfficeRoom) {
  const send = vi.fn();
  const client = { sessionId: "arriving", send } as unknown as Client;
  room.clients.push(client);
  await room.onJoin(client, { name: "Example", department: "Design", avatarId: "ruby" });
  return { client, welcomes: () => send.mock.calls.filter(([type]) => type === S2C.WELCOME) };
}

it("uses elapsed time by default, including when the framework restarts its clock", () => {
  let wall = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => wall);
  const room = new OfficeRoom();
  rooms.push(room);
  room.autoDispose = false;
  room.setPatchRate(null);
  const delivery = vi.fn();
  for (const count of [1, 2]) {
    if (count === 2) room.clock.start();
    room.clock.setTimeout(delivery, 0);
    wall -= 30_000;
    expect(delivery).toHaveBeenCalledTimes(count - 1);
    room.broadcastPatch();
    expect(delivery).toHaveBeenCalledTimes(count);
    expect(room.clock.deltaTime).toBeGreaterThanOrEqual(0);
  }
});

it.each([-30_000, -1, 0, 30_000])("delivers once on the next frame with a %i ms wall adjustment", async shift => {
  const { room, frame } = controlled();
  room.onCreate();
  const meeting = vi.spyOn(container.presence, "welcomeMeeting");
  const { client, welcomes } = await arrive(room);
  const timeout = vi.fn();
  room.clock.setTimeout(timeout, 1400);
  expect(welcomes()).toHaveLength(0);
  const wall = frame(0, shift);
  expect(welcomes()).toHaveLength(1);
  expect(meeting).toHaveBeenCalledWith(client.sessionId, wall);
  expect(timeout).not.toHaveBeenCalled();
  frame(1399.5);
  expect(timeout).not.toHaveBeenCalled();
  frame(0.5);
  frame(50);
  expect(timeout).toHaveBeenCalledOnce();
  expect(welcomes()).toHaveLength(1);
});

it("preserves the room's frame cadence, including late ticks, and samples wall time for office facts", () => {
  const { room, frame } = controlled();
  room.onCreate();
  const presence = vi.spyOn(container.presence, "tick");
  const events = vi.spyOn(container.events, "tick");
  frame(2999, 60_000);
  expect(presence).not.toHaveBeenCalled();
  expect(events).not.toHaveBeenCalled();
  const first = frame(1, -120_000);
  const late = frame(3700, 20_000);
  frame(2299);
  expect(events.mock.calls).toEqual([[first], [late]]);
  const next = frame(1, 1);
  expect(presence.mock.calls).toEqual([[first], [late], [next]]);
  expect(events.mock.calls).toEqual([[first], [late], [next]]);
});

it.each(["leave", "dispose"])("never welcomes a retired client after %s", async action => {
  const { room, frame } = controlled();
  room.onCreate();
  const { client, welcomes } = await arrive(room);
  if (action === "leave") room.onLeave(client);
  else room.onDispose();
  frame(20, -1000);
  frame(20, 1000);
  expect(welcomes()).toHaveLength(0);
});

it("preserves the SDK error handlers and cancellation on both timer types", () => {
  const caught: string[] = [];
  class HandledRoom extends OfficeRoom {
    override onUncaughtException(_error: RoomException<this>, method: string) {
      caught.push(method);
    }
  }
  const { room, frame } = controlled(HandledRoom);
  const fail = () => { throw new Error("fixture"); };
  const interval = room.clock.setInterval(fail, 100);
  room.clock.setTimeout(fail, 75);
  frame(75);
  expect(caught).toEqual(["setTimeout"]);
  frame(25);
  interval.clear();
  frame(100);
  expect(caught).toEqual(["setTimeout", "setInterval"]);
});
