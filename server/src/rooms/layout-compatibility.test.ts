import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Server } from "colyseus";
import { Client, type Room } from "colyseus.js";
import { expect, it, vi } from "vitest";
import { buildDefaultBuilding, ROOM_NAME, S2C, type WelcomePayload } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { transportLogger } from "../logging/logger";
import { VersionedLayouts } from "../maps/layout-repository";
import { LiveLayoutService } from "../maps/live-layout.service";
import { MemoryLayoutStore } from "../maps/memory-layout-store";
import { OfficeRoom } from "./office.room";

it("delivers the numeric refusal over the real socket and leaves the same room usable", async () => {
  await initContainer({});
  const repository = new VersionedLayouts(new MemoryLayoutStore());
  const live = new LiveLayoutService(
    repository, await repository.initialize(buildDefaultBuilding()), container.arrivals,
    () => container.events.holdDestinations(Date.now()), container.calls, vi.fn(), randomUUID(),
  );
  vi.spyOn(container, "layouts", "get").mockReturnValue(live);
  const auth = vi.spyOn(container.auth, "authenticate");
  const save = vi.spyOn(container.users, "save");
  const http = createServer();
  const game = new Server({
    logger: transportLogger, transport: new WebSocketTransport({ server: http }),
    gracefullyShutdown: false, greet: false,
  });
  const created = vi.spyOn(OfficeRoom.prototype, "onCreate");
  game.define(ROOM_NAME, OfficeRoom);
  const joined = new Set<Room>();
  try {
    await game.listen(0, "127.0.0.1");
    const client = new Client("ws://127.0.0.1:" + (http.address() as AddressInfo).port);
    const person = { name: "Visitor", department: "Design", avatarId: "ruby" };
    await expect(client.joinOrCreate(ROOM_NAME, person)).rejects.toMatchObject({ code: 4412 });
    expect(created).toHaveBeenCalledOnce();
    expect(auth).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    const member = await client.joinOrCreate(ROOM_NAME, { ...person, liveLayoutVersion: 1 });
    joined.add(member);
    expect(created).toHaveBeenCalledOnce();
    let welcome: WelcomePayload | undefined;
    member.onMessage("*", () => {});
    member.onMessage(S2C.WELCOME, value => { welcome = value; });
    await vi.waitFor(() => expect(welcome?.building?.storeId).toBe(live.publicationStoreId));
    const effects = vi.fn();
    member.onMessage(S2C.PLAYER_JOINED, effects);
    member.onMessage(S2C.PLAYER_LEFT, effects);
    for (const liveLayoutVersion of ["1", null, 2]) {
      await expect(client.joinById(member.roomId, { ...person, liveLayoutVersion }))
        .rejects.toMatchObject({ code: 4412 });
    }
    // Use the next successful join as a barrier on the observer's message stream.
    const peer = await client.joinById(member.roomId, { ...person, name: "Peer", liveLayoutVersion: 1 });
    joined.add(peer);
    peer.onMessage("*", () => {});
    await vi.waitFor(() => expect(effects).toHaveBeenCalledWith(
      expect.objectContaining({ player: expect.objectContaining({ sessionId: peer.sessionId }) }),
    ));
    expect(effects).toHaveBeenCalledOnce();
    expect(auth).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(2);
    expect(created).toHaveBeenCalledOnce();
  } finally {
    for (const room of joined) await room.leave().catch(() => {});
    await game.gracefullyShutdown(false);
    vi.restoreAllMocks();
  }
}, 10_000);
