import { ClientState, type Client } from "colyseus";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { S2C, type FloorSyncCodePayload, type SetLocationSyncPayload } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { serveLocation } from "../http/location.routes.fixture";
import { EnvFloorLocationAdapter } from "../location/floor-location.adapter";
import { SessionFloorSync } from "../location/floor-sync.service";
import { DefaultSsidFloorResolver } from "../location/ssid-floor";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

let sync: SessionFloorSync;
let api: Awaited<ReturnType<typeof serveLocation>>;
let now: number;
const rooms: OfficeRoom[] = [];

beforeEach(async () => {
  now = Date.now();
  const wifi = new DefaultSsidFloorResolver("studio=ground,annex=floor-1,unbuilt=missing");
  sync = new SessionFloorSync(true, wifi, () => now);
  vi.spyOn(container.floorSync, "open").mockImplementation(sync.open.bind(sync));
  api = await serveLocation({
    sync, auth: { authRequired: false, jwt: container.authConfig.jwt }, trustProxy: false,
    networks: new EnvFloorLocationAdapter("127.0.0.1/32=ground", undefined),
  });
});

afterEach(async () => {
  await api.close();
  for (const room of rooms.splice(0)) {
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
  }
  vi.restoreAllMocks();
});

function office() {
  const room = new OfficeRoom();
  room.autoDispose = false;
  room.setPatchRate(null);
  room["wireServiceListeners"]();
  rooms.push(room);
  return room;
}

async function join(room: OfficeRoom, sessionId: string, userId = "same-user", options?: unknown) {
  if (!options) vi.spyOn(container.auth, "authenticate").mockResolvedValueOnce({
    userId, name: "Example", avatarId: "ruby", department: "Design", anonymousDev: true,
  });
  const send = vi.fn();
  const client = { sessionId, state: ClientState.JOINING, send } as unknown as Client;
  room.clients.push(client);
  await room.onJoin(client, options ?? {});
  room.clock.tick();
  send.mockClear();
  const snap = room["players"].get(sessionId)!;
  const toggle = (p: SetLocationSyncPayload) => room["handleSetLocationSync"](client, p);
  const notices = () => send.mock.calls.filter(([type]) => type === S2C.FLOOR_SYNC_CODE)
    .map(([, p]) => p as FloorSyncCodePayload);
  const enable = (request?: "network" | "pair", consentId = 1) => {
    toggle({ enabled: true, request, consentId });
    return notices().at(-1)!;
  };
  const pair = async () => {
    const { code } = enable("pair");
    const res = await api.post("pair", { code });
    expect(res.status).toBe(200);
    return res.body.token as string;
  };
  return { client, send, snap, toggle, notices, enable, pair };
}

function report(token: string, sequence: number, ssid: string | null) {
  return api.post("floor-report", ssid === null ? { sequence, unavailable: true } : { sequence, ssid }, token);
}

it("binds optional-auth JWT joins to the actual subject, ignoring a client-supplied dev flag", async () => {
  const jwt = container.authConfig.jwt;
  const room = office();
  const sign = (sub: string) => jwt.sign({ sub, name: "Example", role: "member", email: "example@example.invalid" });
  const token = sign("signed");
  const member = await join(room, "member", "signed", { token, anonymousDev: true });
  expect(member.snap.userId).toBe("signed");
  expect(member.snap).not.toHaveProperty("anonymousDev");
  const ticket = member.enable().networkTicket;
  expect((await api.post("network", { ticket })).status).toBe(409);
  expect((await api.post("network", { ticket }, sign("different"))).status).toBe(409);
  expect(member.snap.place).toBeUndefined();
  expect((await api.post("network", { ticket }, token)).status).toBe(200);
  expect(member.snap).toMatchObject({ place: "OFFICE", floorId: "ground" });
});

it("supports an explicit network recheck and keeps a later elevator ride intact", async () => {
  const room = office();
  const person = await join(room, "retry");
  const land = vi.spyOn(container.arrivals, "land").mockReturnValueOnce(null);
  const check = (request?: "network") =>
    api.post("network", { ticket: person.enable(request).networkTicket });
  await check();
  expect(person.snap).toMatchObject({ place: "OFFICE", floorId: "floor-2" });
  expect(person.notices().at(-1)).toMatchObject({ status: "detected", paired: false, retryLanding: expect.any(Number) });
  expect(person.send).toHaveBeenCalledWith(S2C.TOAST, expect.objectContaining({ message: expect.stringContaining("full") }));
  await check("network");
  expect(person.snap.floorId).toBe("ground");
  expect(land).toHaveBeenCalledTimes(2);
  const lift = room["floors"].get("ground")!.portals[0];
  Object.assign(person.snap, { x: lift.x - 1, y: lift.y });
  room["handleMove"](person.client, { x: lift.x, y: lift.y, dir: "right", moving: true });
  expect(person.snap.floorId).toBe("floor-1");
  await check("network");
  expect(person.snap.floorId).toBe("floor-1");
  expect(land).toHaveBeenCalledTimes(3); // includes the elevator, no second sync
});

it("retries a full landing privately, using current occupancy and no new reading", async () => {
  const room = office();
  const person = await join(room, "poll");
  const peer = await join(room, "peer");
  const floor = structuredClone(room["floors"].get("ground")!);
  floor.solid = floor.solid.map(row => row.map(() => true));
  floor.solid[floor.spawn.y][floor.spawn.x] = false;
  room["floors"].set(floor.id, floor);
  const blocker = await join(room, "blocker");
  Object.assign(blocker.snap, { floorId: floor.id, ...floor.spawn });
  const land = vi.spyOn(container.arrivals, "land");
  person.enable();
  const token = await person.pair();
  await report(token, 1, "studio");
  const first = person.notices().at(-1)!;
  expect(first).toMatchObject({ status: "detected", paired: true, retryLanding: expect.any(Number) });
  expect(first).not.toHaveProperty("floorId");
  expect(peer.notices()).toEqual([]);
  expect(peer.send).toHaveBeenCalledWith(S2C.LOCATION, { sessionId: "poll", place: "OFFICE" });
  const retry = (attempt: number) => person.toggle({ enabled: true, consentId: 1, retryLanding: attempt });
  const activity = vi.spyOn(container.presence, "activity");
  person.send.mockClear();
  peer.send.mockClear();
  retry(first.retryLanding!);
  const next = person.notices().at(-1)!;
  expect(next.retryLanding).not.toBe(first.retryLanding);
  expect(person.snap.floorId).toBe("floor-2");
  room.onLeave(blocker.client);
  person.send.mockClear();
  await report(token, 2, "studio");
  retry(first.retryLanding!);
  expect(land).toHaveBeenCalledTimes(2);
  expect(person.snap.floorId).toBe("floor-2");
  expect(person.send).not.toHaveBeenCalled();
  retry(next.retryLanding!);
  retry(next.retryLanding!);
  expect(land).toHaveBeenCalledTimes(3);
  expect(person.snap).toMatchObject({ place: "OFFICE", floorId: "ground", ...floor.spawn });
  expect(person.send.mock.calls.filter(([type]) => type === S2C.FLOOR_CHANGED)).toHaveLength(1);
  expect(person.notices()).toHaveLength(1);
  expect(person.notices()[0]).not.toHaveProperty("retryLanding");
  expect(peer.notices()).toEqual([]);
  expect(peer.send).not.toHaveBeenCalledWith(S2C.LOCATION, expect.anything());
  expect(person.send).not.toHaveBeenCalledWith(S2C.LOCATION, expect.anything());
  expect(activity).not.toHaveBeenCalled();
});

it("accepts only a current consent and attempt, even if a caller supplies a destination", async () => {
  const room = office();
  const person = await join(room, "network");
  const land = vi.spyOn(container.arrivals, "land").mockReturnValueOnce(null);
  await api.post("network", { ticket: person.enable().networkTicket });
  const retryLanding = person.notices().at(-1)!.retryLanding!;
  const request = { enabled: true, consentId: 1, retryLanding };
  person.toggle({ ...request, consentId: 2 });
  person.toggle({ ...request, request: "network" });
  person.toggle({ ...request, retryLanding: 0 });
  person.toggle({ ...request, retryLanding: retryLanding + 1 });
  expect(land).toHaveBeenCalledTimes(1);
  const rate = vi.spyOn(room["actionBuckets"].get("network")!, "tryRemove").mockReturnValueOnce(false);
  person.toggle(request);
  expect(person.notices().at(-1)).toMatchObject({ status: "busy", retryLanding });
  rate.mockRestore();
  const extra = { ...request, floorId: "floor-1" };
  person.toggle(extra);
  expect(person.snap.floorId).toBe("ground");
  expect(land).toHaveBeenCalledTimes(2);
  expect(person.notices().at(-1)).not.toHaveProperty("networkTicket");
  person.toggle({ enabled: false });
  person.toggle(request);
  expect(room["floorConsents"].has("network")).toBe(false);
  expect(person.snap.place).toBeUndefined();
});

it.each(["step", "elevator", "event"] as const)("retires a blocked choice after successful %s navigation", async mode => {
  const room = office();
  const person = await join(room, "walker");
  const land = vi.spyOn(container.arrivals, "land").mockReturnValueOnce(null);
  person.enable();
  const token = await person.pair();
  await report(token, 1, "studio");
  const retryLanding = person.notices().at(-1)!.retryLanding!;
  const lift = room["floors"].get("floor-2")!.portals[0];
  Object.assign(person.snap, { x: lift.x - 1, y: lift.y });
  room["handleMove"](person.client, { x: person.snap.x, y: person.snap.y, dir: "right", moving: false });
  expect(person.notices().at(-1)!.retryLanding).toBe(retryLanding);
  if (mode === "event") {
    const event = container.events.createEvent("COFFEE_BREAK", "Tea", 1, now);
    room["handleJoinEvent"](person.client, { eventId: event.id });
    expect(event.participantIds).toContain("walker");
    container.events.tick(event.endTime);
  } else {
    const x = mode === "step" ? lift.x - 2 : lift.x;
    room["handleMove"](person.client, { x, y: lift.y, dir: mode === "step" ? "left" : "right", moving: true });
    expect(person.snap.floorId).toBe(mode === "step" ? "floor-2" : lift.toFloorId);
    if (mode === "step") expect(person.snap.x).toBe(x);
  }
  expect(person.notices().at(-1)).not.toHaveProperty("retryLanding");
  const after = { ...person.snap };
  const calls = land.mock.calls.length;
  person.toggle({ enabled: true, consentId: 1, retryLanding });
  await report(token, 2, "studio");
  expect(land).toHaveBeenCalledTimes(calls);
  expect(person.snap).toEqual(after);
  expect(person.notices().at(-1)).not.toHaveProperty("retryLanding");
});

it("targets only the issuing tab in its own room even with a shared address, other tabs and coworkers", async () => {
  const first = office();
  const selected = await join(first, "selected");
  const peer = await join(first, "peer", "other-user");
  const otherRoom = office();
  const sibling = await join(otherRoom, "sibling");
  const ticket = selected.enable().networkTicket!;
  const old = sync.claim(ticket)!;
  peer.enable();
  sibling.enable();
  const token = await selected.pair();
  expect((await report(token, 1, "annex")).status).toBe(200);
  expect(old({ place: "OFFICE", floorId: "ground" })).toBe(false);
  expect(selected.snap).toMatchObject({ floorId: "floor-1", place: "OFFICE" });
  for (const other of [peer, sibling]) {
    expect(other.snap.floorId).toBe("floor-2");
    expect(other.snap.place).toBeUndefined();
    expect(other.notices().map(p => p.status)).toEqual(["checking"]);
    expect(other.send).not.toHaveBeenCalledWith(S2C.LOCATION, expect.anything());
  }
  expect(JSON.stringify(first.listPlayers())).not.toContain(ticket);
  expect(JSON.stringify(first.listPlayers())).not.toContain(token);
  const peerTicket = peer.notices()[0].networkTicket;
  expect((await api.post("network", { ticket: peerTicket })).status).toBe(200);
  expect(peer.snap).toMatchObject({ floorId: "ground", place: "OFFICE" });
  expect(selected.snap.floorId).toBe("floor-1");
});

it("leaves a voluntary elevator ride alone through repeat, unknown, stale and Remote readings", async () => {
  const room = office();
  const person = await join(room, "rider");
  person.enable();
  const token = await person.pair();
  await report(token, 1, "studio");
  const lift = room["floors"].get("ground")!.portals[0];
  Object.assign(person.snap, { x: lift.x - 1, y: lift.y });
  room["handleMove"](person.client, { x: lift.x, y: lift.y, dir: "right", moving: true });
  expect(person.snap.floorId).toBe("floor-1");
  person.send.mockClear();
  await report(token, 3, "studio");
  await report(token, 2, "offsite");
  expect(person.send).not.toHaveBeenCalled();
  await report(token, 4, "unbuilt");
  await report(token, 5, null);
  expect(person.notices().at(-1)?.status).toBe("unavailable");
  expect(person.snap).toMatchObject({ place: "OFFICE", floorId: "floor-1" });
  await report(token, 6, "offsite");
  expect(person.snap).toMatchObject({ place: "REMOTE", floorId: "floor-1" });
  await report(token, 7, "studio");
  expect(person.snap).toMatchObject({ place: "OFFICE", floorId: "ground" });
  const replacement = await person.pair();
  expect((await report(token, 8, "annex")).status).toBe(401);
  expect((await report(replacement, 1, "annex")).status).toBe(200);
  expect(person.snap.floorId).toBe("floor-1");
});

it("withdraws immediately despite throttling, clears only the current floor and ignores a stale retry", async () => {
  const room = office();
  const person = await join(room, "person");
  const witness = await join(room, "witness");
  const distant = await join(room, "distant");
  witness.enable();
  await report(await witness.pair(), 1, "studio");
  person.enable();
  const token = await person.pair();
  await report(token, 1, "studio");
  vi.spyOn(room["actionBuckets"].get("person")!, "tryRemove").mockReturnValue(false);
  witness.send.mockClear();
  distant.send.mockClear();
  expect(person.enable("pair").status).toBe("busy");
  person.toggle({ enabled: false });
  expect(person.snap.place).toBeUndefined();
  expect(person.snap.floorId).toBe("ground");
  expect(witness.send).toHaveBeenCalledWith(S2C.LOCATION, {
    sessionId: "person", place: "REMOTE", cleared: true,
  });
  expect(distant.send).not.toHaveBeenCalledWith(S2C.LOCATION, expect.anything());
  expect((await report(token, 2, "annex")).status).toBe(401);
  expect(person.enable("network").status).toBe("denied");
  expect(room["floorConsents"].has("person")).toBe(false);
});

it("cannot complete a delayed check after opt-out and re-enabling", async () => {
  const person = await join(office(), "recheck");
  const old = sync.claim(person.enable().networkTicket!)!;
  person.toggle({ enabled: false });
  const ticket = person.enable(undefined, 2).networkTicket;
  expect(old({ place: "OFFICE", floorId: "ground" })).toBe(false);
  expect(person.snap.place).toBeUndefined();
  expect(person.enable("pair", 1).status).toBe("denied");
  expect((await api.post("network", { ticket })).status).toBe(200);
  expect(person.snap.floorId).toBe("ground");
});

it.each(["leave", "dispose", "identity", "closing", "expiry"])("invalidates a paired run on %s", async end => {
  const room = office();
  const person = await join(room, "session");
  person.enable();
  const token = await person.pair();
  if (end === "leave") room.onLeave(person.client);
  if (end === "dispose") room.onDispose();
  if (end === "identity") room["sessionUser"].set("session", { userId: "changed", anonymousDev: true });
  if (end === "closing") person.client.state = ClientState.LEAVING;
  if (end === "expiry") {
    now += 86_400_000;
    sync.prune();
    expect(person.notices().at(-1)?.status).toBe("expired");
  }
  expect((await report(token, 1, "studio")).status).toBe(401);
  expect(person.snap.place).toBeUndefined();
});

it("does not transfer a code, tag or consent to a replacement socket", async () => {
  const room = office();
  const old = await join(room, "reused");
  old.enable();
  const { code } = old.enable("pair");
  room.onLeave(old.client);
  const fresh = await join(room, "reused");
  expect(fresh.snap.place).toBeUndefined();
  expect((await api.post("pair", { code })).status).toBe(401);
  expect(fresh.enable("pair").status).toBe("denied");
  const { networkTicket } = fresh.enable();
  old.toggle({ enabled: false });
  expect((await api.post("network", { ticket: networkTicket })).status).toBe(200);
  expect(fresh.snap).toMatchObject({ floorId: "ground", place: "OFFICE" });
});
