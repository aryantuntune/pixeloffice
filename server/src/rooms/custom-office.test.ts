import express from "express";
import type { AddressInfo } from "node:net";
import type { Client } from "colyseus";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildDefaultBuilding, parseBuilding, S2C, type Building, type Floor, type WelcomePayload,
} from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { createAdminRouter } from "../http/admin.routes";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

function compact(desks: number): Building {
  const width = desks ? desks * 2 : 1;
  const floor: Floor = {
    id: "entry", name: "Small office", index: 0, width, height: desks ? 2 : 1,
    spawn: { x: desks ? 4 : 0, y: desks ? 1 : 0 },
    areas: [], anchors: {}, walls: [], portals: [],
    solid: desks ? [Array(width).fill(true), Array(width).fill(false)] : [[false]],
    desks: Array.from({ length: desks }, (_, i) => ({
      x: i * 2, y: 0, seatX: i * 2, seatY: 1, department: "Design",
    })),
    furniture: Array.from({ length: desks }, (_, i) => ({
      x: i * 2, y: 0, kind: "desk", w: 2, h: 1, solid: true,
    })),
  };
  return parseBuilding({
    schemaVersion: 1, id: "compact", name: "Compact", floors: [floor],
    entryFloorId: floor.id, arrivalPolicy: "reception-first",
  });
}

describe("custom office startup", () => {
  let room: OfficeRoom;
  const previous = container.registry.room;

  afterEach(() => {
    for (const client of room.clients) room.onLeave(client);
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
    container.registry.room = previous;
    vi.restoreAllMocks();
  });

  async function arrive(building: Building) {
    vi.spyOn(container.layouts, "active", "get").mockReturnValue({
      building, id: building.id, name: building.name, revision: 3, draftRevision: 7,
    });
    room = new OfficeRoom();
    room.setPatchRate(null);
    room.onCreate();
    const send = vi.fn();
    const client = { sessionId: "first", send } as unknown as Client;
    room.clients.push(client);
    await room.onJoin(client, { name: "First", department: "Design", avatarId: "ruby" });
    room.clock.tick();
    const welcome: WelcomePayload = send.mock.calls.find(([type]) => type === S2C.WELCOME)![1];
    return { client, welcome, send };
  }

  it("schedules and joins the selected floor when two renamed rooms have the same name", async () => {
    const plan = structuredClone(buildDefaultBuilding());
    const [, middle, top] = plan.floors;
    const name = "Atlas & Co";
    for (const [floor, old] of [[middle, "Cabin NW"], [top, "Meeting Room A"]] as const) {
      floor.areas.find(a => a.name === old)!.name = name;
      floor.anchors[name] = floor.anchors[old];
      delete floor.anchors[old];
    }
    const { client, welcome, send } = await arrive(parseBuilding(plan));
    expect(welcome.self.floorId).toBe(top.id);
    const app = express().use(express.json()).use("/api", createAdminRouter());
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>(resolve => server.once("listening", resolve));
      const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/meetings";
      const { rooms } = await (await fetch(base + "/rooms")).json();
      expect(rooms).toContainEqual(expect.objectContaining({ roomName: name, roomFloorId: middle.id, seats: 6 }));
      const schedule = (roomName: string, roomFloorId?: string) => fetch(base, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Planning", participantIds: [welcome.self.userId], roomName, roomFloorId }),
      });
      expect((await schedule("Meeting Room A")).status).toBe(400);
      expect((await schedule(name)).status).toBe(400);
      expect((await schedule(name, "missing")).status).toBe(400);
      const res = await schedule(name, middle.id);
      expect(res.status).toBe(201);
      const { meeting } = await res.json();
      expect(meeting).toMatchObject({ roomName: name, roomFloorId: middle.id });
      container.presence.tick(Date.now());
      expect(send).toHaveBeenCalledWith(S2C.MEETING_STARTED, { meeting });
      expect(send).not.toHaveBeenCalledWith(S2C.FLOOR_CHANGED, expect.anything());
      room["handleJoinMeeting"](client, { meetingId: meeting.id });
      expect(room["players"].get(client.sessionId)).toMatchObject({ floorId: middle.id, ...middle.anchors[name][0] });
      expect(send).toHaveBeenCalledWith(S2C.MEETING_SEAT, { meetingId: meeting.id, joined: true });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("admits the first person even when the entire office is one tile", async () => {
    const { welcome } = await arrive(compact(0));
    expect(welcome.self).toMatchObject({ x: 0, y: 0, floorId: "entry" });
    expect(welcome.players.filter(p => p.isNpc)).toEqual([]);
  });

  it("reserves both team desks and the entrance even when it overlaps the third desk seat", async () => {
    const { welcome } = await arrive(compact(4));
    expect(welcome.self).toMatchObject({ x: 4, y: 1, floorId: "entry" });
    expect(welcome.players.filter(p => p.isNpc)).toEqual([
      expect.objectContaining({ department: "Design", floorId: "entry", x: 6, y: 1 }),
    ]);
  });
});
