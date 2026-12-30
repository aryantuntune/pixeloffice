import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Server } from "colyseus";
import { Client, type Room } from "colyseus.js";
import { expect, it, vi } from "vitest";
import { C2S, ROOM_NAME, S2C, parseBuilding, type FloorChangedPayload } from "@pixeloffice/shared";
import { Store } from "../../../client/src/ui/state";
import { container, initContainer } from "../container";
import { transportLogger } from "../logging/logger";
import { VersionedLayouts } from "../maps/layout-repository";
import { LiveLayoutService } from "../maps/live-layout.service";
import { MemoryLayoutStore } from "../maps/memory-layout-store";
import { OfficeRoom } from "./office.room";

it("sends private Leave only to the member crossing the lift on three real sockets", async () => {
  await initContainer({});
  const plan = parseBuilding({
    id: "events", name: "Office", schemaVersion: 1, entryFloorId: "cafe",
    floors: ["cafe", "away"].map((id, index) => ({
      id, name: id, index, width: 5, height: 4, spawn: { x: 1, y: 1 }, desks: [], furniture: [], walls: [],
      solid: Array.from({ length: 4 }, () => Array(5).fill(false)),
      areas: index ? [] : [{ name: "Coffee Area", type: "COFFEE", x: 3, y: 1, w: 1, h: 1 }],
      anchors: index ? {} : { "Coffee Area": [{ x: 3, y: 1 }] },
      portals: [{ x: 2, y: 1, kind: "elevator", toFloorId: index ? "cafe" : "away", toX: 1, toY: 1 }],
    })),
  });
  const repo = new VersionedLayouts(new MemoryLayoutStore());
  const layouts = new LiveLayoutService(repo, await repo.initialize(plan), container.arrivals,
    () => container.events.holdDestinations(Date.now()), container.calls, () => {});
  const override = vi.spyOn(container, "layouts", "get").mockReturnValue(layouts);
  const http = createServer();
  const game = new Server({ logger: transportLogger, transport: new WebSocketTransport({ server: http }),
    gracefullyShutdown: false, greet: false });
  game.define(ROOM_NAME, OfficeRoom);
  const connected = new Set<Room>();
  const wait = (check: () => void) => vi.waitFor(check, { timeout: 4_000, interval: 15 });
  async function connect(name: string, peer?: Room) {
    const client = new Client("ws://127.0.0.1:" + (http.address() as AddressInfo).port);
    const profile = { name, department: "Design", avatarId: "ruby" };
    const room = peer ? await client.joinById(peer.roomId, profile) : await client.create(ROOM_NAME, profile);
    connected.add(room);
    const store = new Store(room.sessionId);
    const privateUpdates: unknown[] = [], counts: number[] = [];
    let crossing: FloorChangedPayload | undefined;
    room.onMessage("*", (kind, payload) => {
      if (kind === S2C.WELCOME) store.welcome(payload);
      if (kind === S2C.FLOOR_CHANGED) { crossing = payload; store.changeFloor(payload); }
      if (kind === S2C.EVENT_CREATED || kind === S2C.EVENT_UPDATED) {
        store.upsertEvent(payload.event);
        counts.push(payload.event.participantIds.length);
      }
      if (kind === S2C.JOINED_EVENTS) { privateUpdates.push(payload); store.setJoinedEvents(payload); }
      if (kind === S2C.PRESENCE) store.setPresence(payload.sessionId, payload.state, payload.source);
    });
    await wait(() => expect(store.selfFloorId()).toBe("cafe"));
    const takeLift = async (dir: "left" | "right") => {
      room.send(C2S.MOVE, { x: 2, y: 1, dir, moving: true });
      await wait(() => expect(crossing?.selfFloorId).toBe("away"));
      return crossing!;
    };
    return { room, store, takeLift, privateUpdates, counts };
  }

  try {
    await game.listen(0, "127.0.0.1");
    const away = await connect("Away");
    expect(await away.takeLift("right")).not.toHaveProperty("joinedEvents");
    const local = await connect("Local", away.room);
    const member = await connect("Member", away.room);
    const { id, title } = container.events.createEvent("COFFEE_BREAK", "Fresh coffee", 1, Date.now());
    const action = { eventId: id };
    member.room.send(C2S.JOIN_EVENT, action);
    await wait(() => expect(member.store.self()?.source).toBe("EVENT"));
    const crossing = await member.takeLift("left");
    expect(crossing.events).toEqual([]);
    expect(crossing.joinedEvents).toEqual([{ id, title }]);
    expect(member.store.get().events.get(id)).toEqual({ id, title, leaveOnly: true });
    expect(container.events.isInActiveEvent(member.room.sessionId, Date.now())).toBe(true);
    member.room.send(C2S.LEAVE_EVENT, action);
    member.room.send(C2S.LEAVE_EVENT, action);
    await wait(() => expect(member.store.self()?.source).toBe("SYSTEM"));
    await wait(() => expect(local.counts).toEqual([0, 1, 0]));
    expect(member.store.get().events.size).toBe(0);
    expect(member.store.selfFloorId()).toBe("away");
    expect(member.privateUpdates).toEqual([{ sessionId: member.room.sessionId, joinedEvents: [] }]);
    expect(local.privateUpdates).toEqual([]);
    expect(away.privateUpdates).toEqual([]);
    expect(away.counts).toEqual([]);
    expect(away.store.get().events.size).toBe(0);
  } finally {
    for (const room of connected) await room.leave().catch(() => {});
    await game.gracefullyShutdown(false);
    container.events.tick(Date.now() + 120_000);
    await layouts.beginDrain();
    await layouts.releaseAfterDrain();
    override.mockRestore();
  }
}, 15_000);
