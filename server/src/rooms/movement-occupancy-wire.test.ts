import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Server } from "colyseus";
import { Client, type Room } from "colyseus.js";
import { expect, it, vi } from "vitest";
import {
  C2S, ROOM_NAME, S2C, parseBuilding, type Direction, type MovePayload,
  type PlayerMovedPayload, type PlayerTeleportedPayload, type WelcomePayload,
} from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { transportLogger } from "../logging/logger";
import { VersionedLayouts } from "../maps/layout-repository";
import { MemoryLayoutStore } from "../maps/memory-layout-store";
import { LiveLayoutService } from "../maps/live-layout.service";
import { OfficeRoom } from "./office.room";

it("reconciles competing explicit steps over actual room sockets, including late stops and continuous walking", async () => {
  await initContainer({});
  const plan = parseBuilding({
    id: "movement-fixture", name: "Synthetic Office", schemaVersion: 1,
    entryFloorId: "entry", arrivalPolicy: "reception-first",
    floors: [{
      id: "entry", name: "Entry", index: 0, width: 7, height: 5, spawn: { x: 3, y: 2 },
      areas: [], anchors: {}, desks: [], furniture: [], portals: [], walls: [],
      solid: Array.from({ length: 5 }, () => Array(7).fill(false)),
    }],
  });
  const repository = new VersionedLayouts(new MemoryLayoutStore());
  const layouts = new LiveLayoutService(
    repository, await repository.initialize(plan), container.arrivals,
    () => container.events.holdDestinations(Date.now()), container.calls, () => {},
  );
  const override = vi.spyOn(container, "layouts", "get").mockReturnValue(layouts);
  const http = createServer();
  const game = new Server({
    logger: transportLogger, transport: new WebSocketTransport({ server: http }),
    gracefullyShutdown: false, greet: false,
  });
  game.define(ROOM_NAME, OfficeRoom);
  const rooms = new Set<Room>();
  const wait = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 15 });
  const position = (sessionId: string) => container.registry.room?.listPlayers()
    .find(p => !p.isNpc && p.sessionId === sessionId);

  async function connect(name: string, peer?: Room) {
    const client = new Client("ws://127.0.0.1:" + (http.address() as AddressInfo).port);
    const options = { name, department: "Design", avatarId: "ruby" };
    const room = peer ? await client.joinById(peer.roomId, options) : await client.create(ROOM_NAME, options);
    rooms.add(room);
    const moves: PlayerMovedPayload[] = [], corrections: PlayerTeleportedPayload[] = [];
    let welcome: WelcomePayload | undefined;
    room.onMessage("*", (type, payload) => {
      if (type === S2C.WELCOME) welcome = payload;
      if (type === S2C.PLAYER_MOVED) moves.push(payload);
      if (type === S2C.PLAYER_TELEPORTED) corrections.push(payload);
    });
    await wait(() => expect(welcome?.self.sessionId).toBe(room.sessionId));
    const send = (x: number, y: number, dir: Direction, moving = true) => {
      const payload: MovePayload = { x, y, dir, moving, floorId: "entry", layoutRevision: layouts.active.revision };
      room.send(C2S.MOVE, payload);
    };
    return { room, id: room.sessionId, send, moves, corrections };
  }

  try {
    await game.listen(0, "127.0.0.1");
    const a = await connect("Walker A");
    a.send(2, 2, "left");
    await wait(() => expect(position(a.id)).toMatchObject({ x: 2, y: 2 }));
    a.send(2, 2, "left", false);
    const b = await connect("Walker B", a.room);
    b.send(4, 2, "right");
    await wait(() => expect(position(b.id)).toMatchObject({ x: 4, y: 2 }));
    b.send(4, 2, "right", false);
    const observer = await connect("Observer", a.room);
    observer.send(3, 1, "up");
    await wait(() => expect(position(observer.id)).toMatchObject({ x: 3, y: 1 }));
    observer.send(3, 1, "up", false);

    // Use each independently committed client prediction in both acquisition
    // orders. The second packet represents the already committed input
    // arriving after its peer wins, not a fresh step after a roster update.
    for (const reverse of [false, true]) {
      const [winner, loser] = reverse ? [b, a] : [a, b];
      const winDirection = reverse ? "left" : "right";
      const loseDirection = reverse ? "right" : "left";
      const winHome = reverse ? 4 : 2, loseHome = reverse ? 2 : 4;
      const before = observer.moves.length, corrections = loser.corrections.length;

      winner.send(3, 2, winDirection);
      await wait(() => expect(observer.moves.slice(before)).toContainEqual({
        sessionId: winner.id, x: 3, y: 2, dir: winDirection, moving: true,
      }));
      loser.send(3, 2, loseDirection);
      await wait(() => expect(loser.corrections.length).toBe(corrections + 1));
      expect(loser.corrections.at(-1)).toEqual({ sessionId: loser.id, x: loseHome, y: 2 });
      expect(position(winner.id)).toMatchObject({ x: 3, y: 2 });
      expect(position(loser.id)).toMatchObject({ x: loseHome, y: 2 });
      expect(observer.moves.slice(before).filter(m => m.x === 3 && m.y === 2)).toEqual([
        { sessionId: winner.id, x: 3, y: 2, dir: winDirection, moving: true },
      ]);

      const back = winDirection === "left" ? "right" : "left";
      winner.send(winHome, 2, back);
      winner.send(winHome, 2, back, false);
      await wait(() => expect(observer.moves.slice(before)).toContainEqual({
        sessionId: winner.id, x: winHome, y: 2, dir: back, moving: false,
      }));
      loser.send(3, 2, loseDirection, false); // Its previous predicted tween completed late.
      await wait(() => expect(loser.corrections.length).toBe(corrections + 2));
      expect(position(loser.id)).toMatchObject({ x: loseHome, y: 2 });
      expect(observer.moves.slice(before).filter(m => m.sessionId === loser.id)).toEqual([]);

      // Only a newly committed input may claim the now-empty destination.
      loser.send(3, 2, loseDirection);
      await wait(() => expect(observer.moves.slice(before)).toContainEqual({
        sessionId: loser.id, x: 3, y: 2, dir: loseDirection, moving: true,
      }));
      const exit = loseDirection === "right" ? "left" : "right";
      loser.send(loseHome, 2, exit);
      loser.send(loseHome, 2, exit, false);
      await wait(() => expect(observer.moves.slice(before)).toContainEqual({
        sessionId: loser.id, x: loseHome, y: 2, dir: exit, moving: false,
      }));
    }

    // The losing input belonged to an ongoing walk. Its local correction
    // cancels the pending tween, so assume no later terminal stop is sent.
    const before = observer.moves.length, corrections = a.corrections.length;
    a.send(1, 2, "left"); a.send(2, 2, "right");
    await wait(() => expect(observer.moves.slice(before)).toContainEqual({
      sessionId: a.id, x: 2, y: 2, dir: "right", moving: true,
    }));
    b.send(3, 2, "left"); b.send(3, 2, "left", false);
    await wait(() => expect(observer.moves.slice(before)).toContainEqual({
      sessionId: b.id, x: 3, y: 2, dir: "left", moving: false,
    }));
    a.send(3, 2, "right"); a.send(3, 2, "right");
    await wait(() => expect(a.corrections.length).toBe(corrections + 2));
    await wait(() => expect(observer.moves.slice(before).filter(m => m.sessionId === a.id && !m.moving))
      .toEqual([{ sessionId: a.id, x: 2, y: 2, dir: "right", moving: false }]));
    expect(position(a.id)).toMatchObject({ x: 2, y: 2 });
    expect(observer.moves.slice(before).filter(m => m.sessionId === a.id && m.x === 3)).toEqual([]);
    expect(observer.corrections).toEqual([]);
  } finally {
    for (const room of rooms) await room.leave().catch(() => {});
    await game.gracefullyShutdown(false);
    await layouts.beginDrain();
    await layouts.releaseAfterDrain();
    override.mockRestore();
  }
}, 20_000);
