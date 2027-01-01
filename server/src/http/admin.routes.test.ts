import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express, { type RequestHandler } from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  parseBuilding, presenceFromWire, PresenceState, validateLayout,
  type AreaType, type MeetingInfo, type PlayerSnapshot,
} from "@pixeloffice/shared";
import type { GoogleCreateMeetingInput } from "../integrations/calendar/google-calendar.adapter";
import { createAdminRouter } from "./admin.routes";
import { createOfficeRateLimiter } from "./rate-limit";
import { container, initContainer } from "../container";
import { createDeploymentReadiness, type DeploymentReadiness } from "../deployment/readiness";

beforeAll(() => initContainer({}));

function externalMeeting(created: MeetingInfo) {
  const delivered = vi.fn((_input: Partial<GoogleCreateMeetingInput> & { attendeeEmails: readonly string[] }) => created);
  const createMeeting = async ({ resolveAttendeeEmails, ...input }: GoogleCreateMeetingInput) =>
    delivered({ ...input, attendeeEmails: await resolveAttendeeEmails() });
  (container as unknown as { googleCalendar: unknown }).googleCalendar = { createMeeting };
  return delivered;
}

async function boot(deployment?: DeploymentReadiness, limiter?: RequestHandler): Promise<{ server: Server; base: string }> {
  const app = express();
  if (limiter) app.use("/api", limiter);
  app.use(express.json());
  app.use("/api", createAdminRouter(deployment));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
}

describe("admin/user meeting routes", () => {
  let server: Server | null = null;
  const originalGoogle = container.googleCalendar;
  const originalConfigured = container.googleCalConfigured;
  const originalAuthRequired = container.authConfig.authRequired;
  const unregister: (() => void)[] = [];
  const register = (listPlayers: () => PlayerSnapshot[]) => unregister.push(container.registry.register({
    officeSnapshot: () => ({ revision: container.layouts.active.revision, players: listPlayers() }),
    enqueueOfficeToast: () => ({ attempted: 0, accepted: 0 }),
  }));

  afterEach(() => {
    server?.close();
    server = null;
    (container as unknown as { googleCalendar: unknown }).googleCalendar = originalGoogle;
    (container as unknown as { googleCalConfigured: boolean }).googleCalConfigured = originalConfigured;
    container.authConfig.authRequired = originalAuthRequired;
    for (const remove of unregister.splice(0)) remove();
    vi.restoreAllMocks();
  });

  it("protects the roster and broadcast routes and rejects invalid or empty-human requests", async () => {
    container.authConfig.authRequired = true;
    const sign = (role: "admin" | "member") => container.authConfig.jwt.sign({
      sub: "google:fixture-" + role, email: role + "@example.invalid", name: "Fixture", role,
    });
    const empty = vi.fn(() => ({ attempted: 0, accepted: 0 }));
    unregister.push(container.registry.register({
      officeSnapshot: () => ({ revision: container.layouts.active.revision, players: [] }),
      enqueueOfficeToast: empty,
    }));
    let base: string;
    ({ server, base } = await boot());
    const post = (message: string, token?: string) => fetch(base + "/api/broadcast", {
      method: "POST", headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
      body: JSON.stringify({ message }),
    });
    expect((await fetch(base + "/api/users")).status).toBe(401);
    expect((await fetch(base + "/api/users", { headers: { Authorization: "Bearer " + sign("member") } })).status).toBe(403);
    expect((await post("Notice")).status).toBe(401);
    expect((await post("Notice", sign("member"))).status).toBe(403);
    expect((await post("   ", sign("admin"))).status).toBe(400);
    expect((await post("x".repeat(501), sign("admin"))).status).toBe(400);
    expect(empty).not.toHaveBeenCalled();
    expect((await post(" Notice ", sign("admin"))).status).toBe(503);
    expect(empty).toHaveBeenCalledWith({ kind: "broadcast", purpose: "announcement", message: "Notice" });
  });

  it("distinguishes full, partial, and zero enqueue acceptance without exposing audience data", async () => {
    const good = vi.fn(() => ({ attempted: 2, accepted: 2 }));
    const broken = vi.fn(() => ({ attempted: 1, accepted: 0 }));
    const add = (enqueueOfficeToast: typeof good) => {
      const dispose = container.registry.register({
        officeSnapshot: () => ({ revision: container.layouts.active.revision, players: [] }),
        enqueueOfficeToast,
      });
      unregister.push(dispose);
      return dispose;
    };
    const remove = add(broken); add(good);
    let base: string;
    ({ server, base } = await boot());
    const post = () => fetch(base + "/api/broadcast", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "Synthetic" }),
    });
    const partial = await post();
    expect(partial.status).toBe(202);
    expect(await partial.json()).toEqual({ ok: true, partial: true });
    expect(good).toHaveBeenCalledOnce(); expect(broken).toHaveBeenCalledOnce();
    expect(good).toHaveBeenCalledWith({ kind: "broadcast", purpose: "announcement", message: "Synthetic" });
    remove();
    const accepted = await post();
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ ok: true, partial: false });
    good.mockReturnValue({ attempted: 2, accepted: 0 });
    expect((await post()).status).toBe(503);
  });

  it("projects unknown presence only at the roster boundary across two rooms", async () => {
    const known: PlayerSnapshot = {
      sessionId: "first", userId: "guest", name: "Guest", department: "Engineering",
      avatarId: "ruby", x: 1, y: 1, dir: "down", presence: PresenceState.FOCUS, source: "MANUAL",
    };
    const unknown: PlayerSnapshot = { ...known, sessionId: "second", presence: PresenceState.UNKNOWN, source: "SYSTEM" };
    const ambient = { ...known, sessionId: "ambient", userId: "ambient", isNpc: true };
    register(() => [known, ambient]);
    register(() => [unknown, { ...ambient }]);

    let base: string;
    ({ server, base } = await boot());
    const result = await fetch(base + "/api/users");
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    const { users } = await result.json() as { users: PlayerSnapshot[] };
    expect(users).toHaveLength(4);
    expect(new Set(users.map(p => p.sessionId)).size).toBe(4);
    expect(users.filter(p => p.isNpc)).toHaveLength(2);
    const first = users.find(p => p.sessionId === known.sessionId)!;
    const second = users.find(p => p.sessionId === unknown.sessionId)!;
    expect(first).toMatchObject({ userId: "guest", presence: PresenceState.FOCUS, source: "MANUAL" });
    expect(first).not.toHaveProperty("presenceUnavailable");
    expect(second).toMatchObject({
      userId: "guest", presence: PresenceState.AWAY, source: "SYSTEM", presenceUnavailable: true,
    });
    expect(presenceFromWire(first)).toBe(PresenceState.FOCUS);
    expect(presenceFromWire(second)).toBe(PresenceState.UNKNOWN);
    const raw = container.registry.roster(container.layouts.active.revision);
    expect(raw?.find(row => row.player.sessionId === "second")?.player.presence).toBe(PresenceState.UNKNOWN);
    expect(unknown).not.toHaveProperty("presenceUnavailable");
  });

  it("returns an unavailable roster rather than silently emptying an incomplete directory", async () => {
    const failed = vi.fn(() => { throw Error("Synthetic room failure"); });
    unregister.push(container.registry.register({
      officeSnapshot: failed, enqueueOfficeToast: () => ({ attempted: 0, accepted: 0 }),
    }));
    let base: string;
    ({ server, base } = await boot());
    const result = await fetch(base + "/api/users");
    expect(result.status).toBe(503);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(await result.json()).toEqual({ error: "Office roster unavailable" });
  });

  it.each([true, false])("distinguishes liveness from deployment readiness when ready is %s", async ready => {
    vi.spyOn(container.layouts, "ready", "get").mockReturnValue(ready);
    let base: string;
    ({ server, base } = await boot());
    const liveness = await fetch(base + "/api/health");
    expect(liveness.status).toBe(200);
    expect(await liveness.json()).toEqual({ ok: true, ready });
    const readiness = await fetch(base + "/api/ready");
    expect(readiness.status).toBe(ready ? 200 : 503);
    expect(readiness.headers.get("cache-control")).toBe("no-store");
    expect(await readiness.json()).toEqual({ ready });
  });

  it.each([true, false])("exempts all literal Express health/readiness aliases when ready is %s", async ready => {
    vi.spyOn(container.layouts, "ready", "get").mockReturnValue(ready);
    const verifySubject = vi.fn(() => null);
    const gate = createOfficeRateLimiter({ capacity: 1, now: () => 0, verifySubject });
    let base: string;
    ({ server, base } = await boot(undefined, gate));
    const variants = [
      ["/api/health", 200], ["/API/HEALTH/", 200], ["/api/Health?probe=1", 200],
      ["/api/ready", ready ? 200 : 503], ["/api/ready/", ready ? 200 : 503],
      ["/api/READY", ready ? 200 : 503], ["/API/ReAdY/?probe=1", ready ? 200 : 503],
    ] as const;
    const probes = async () => {
      for (const [path, expected] of variants) {
        for (const method of ["GET", "HEAD"]) {
          const response = await fetch(base + path, {
            method, headers: { Authorization: "Bearer synthetic.token.signature" },
          });
          expect(response.status, method + " " + path).toBe(expected);
          expect(response.headers.get("cache-control")).toBe("no-store");
          if (method === "HEAD") expect(await response.text()).toBe("");
        }
      }
    };
    try {
      await probes();
      expect(verifySubject).not.toHaveBeenCalled();
      expect(Object.values(gate.bucketCounts()).flat().every(n => n === 0)).toBe(true);
      // The same client's strict anonymous budget is then fully exhausted.
      expect((await fetch(base + "/api/nonexistent")).status).toBe(404);
      for (const path of ["/api/api/ready", "/api/%72eady", "/api/health//", "/api/ready//"]) {
        expect((await fetch(base + path)).status, path).toBe(429);
      }
      expect((await fetch(base + "/api/ready", { method: "POST" })).status).toBe(429);
      await probes();
      expect(verifySubject).not.toHaveBeenCalled();
      expect(gate.bucketCounts().anonymous).toEqual([1]);
      expect(gate.bucketCounts().verification).toEqual([0]);
    } finally {
      server.closeAllConnections();
    }
  });

  it("keeps the real readiness endpoint closed for authenticated offices with no usable entry path", async () => {
    const providerStatus = vi.fn(() => ({ enabled: false }));
    const deployment = createDeploymentReadiness({}, {
      authConfig: { authRequired: true, jwt: { ephemeral: false }, providers: new Map() },
      greytHrAuth: null,
      greytHrLoginConfig: null,
      companySignIn: { status: providerStatus },
      layouts: { ready: true },
    });
    let base: string;
    ({ server, base } = await boot(deployment));
    const liveness = await fetch(base + "/api/health");
    expect(liveness.status).toBe(200);
    expect(await liveness.json()).toEqual({ ok: true, ready: false });
    const readiness = await fetch(base + "/api/ready");
    expect(readiness.status).toBe(503);
    expect(readiness.headers.get("cache-control")).toBe("no-store");
    expect(await readiness.json()).toEqual({ ready: false });
    providerStatus.mockReturnValue({ enabled: true });
    const recovered = await fetch(base + "/api/ready");
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ ready: true });
  });

  it("checks each request against the current strict-valid plan and never guesses a venue", async () => {
    const active = container.layouts.active;
    const snapshot = vi.spyOn(container.layouts, "active", "get");
    const coffee = "Coffee Area";
    function usePlan(names: string[], kind: AreaType = "COFFEE") {
      const building = parseBuilding({
        schemaVersion: 1, id: "office", name: "Office", entryFloorId: "level-0",
        floors: names.map((name, index) => ({
          id: "level-" + index, index, name: "Level " + index,
          width: 4, height: 4, spawn: { x: 0, y: 0 }, desks: [], furniture: [], walls: [],
          solid: Array.from({ length: 4 }, () => Array(4).fill(false)),
          portals: names.length === 1 ? [] : [{ x: 3, y: 3, toX: 0, toY: 1, kind: "stairs",
            toFloorId: "level-" + ((index + 1) % names.length) }],
          areas: name ? [{ name, type: kind, x: 1, y: 1, w: 2, h: 2 }] : [],
          anchors: name ? { [name]: [{ x: 2, y: 2 }] } : {},
        })),
      }, { rejectUnknownFields: true });
      expect(validateLayout(building)).toEqual([]);
      snapshot.mockReturnValue({ ...active, building });
    }
    let base: string;
    ({ server, base } = await boot());
    const post = (type: string) => fetch(base + "/api/events", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, title: "Coffee", durationMinutes: 1 }),
    });
    const emitted = vi.fn();
    container.events.on("created", emitted);
    try {
      for (const [names, kind] of [
        [["Staff Café"], "COFFEE"], [[""], "COFFEE"], [[coffee], "MEETING_ROOM"],
        [["", coffee, coffee], "COFFEE"],
      ] as const) {
        usePlan([...names], kind);
        const res = await post("COFFEE_BREAK");
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/live layout.*one reachable coffee area.*Coffee Area/);
        expect(container.events.activeEvents(Date.now())).toEqual([]);
        expect(emitted).not.toHaveBeenCalled();
      }
      for (const names of [[coffee, coffee], ["", coffee]]) {
        usePlan(names);
        const res = await post("TEA_BREAK");
        expect(res.status).toBe(201);
        expect((await res.json()).event).toMatchObject({ type: "TEA_BREAK", areaName: coffee, participantIds: [] });
      }
      expect(emitted).toHaveBeenCalledTimes(2);
    } finally {
      container.events.off("created", emitted);
      container.events.tick(Date.now() + 120_000);
    }
  });

  it("returns retry guidance without creating events during a layout decision", async () => {
    container.authConfig.authRequired = false;
    let base: string;
    ({ server, base } = await boot());
    const hold = container.events.holdDestinations(Date.now());
    try {
      const res = await fetch(base + "/api/events", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "COFFEE_BREAK" }),
      });
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("1");
      expect(await res.json()).toEqual({ code: "EVENT_CREATION_PAUSED", error: expect.stringMatching(/layout is changing/) });
      expect(container.events.activeEvents(Date.now())).toEqual([]);
    } finally { hold.release(); }
  });

  it("returns a correctable duration error before creation and accepts the next explicit submission", async () => {
    container.authConfig.authRequired = false;
    let base: string;
    ({ server, base } = await boot());
    const post = (durationMinutes?: number | string) => fetch(base + "/api/events", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "COFFEE_BREAK", title: "Coffee", durationMinutes }),
    });
    const created = vi.fn();
    container.events.on("created", created);
    try {
      for (const minutes of [0.000001, 200_000_000_000, 1e307]) {
        const rejected = await post(minutes);
        expect(rejected.status).toBe(400);
        expect((await rejected.json()).error).toMatch(/duration/i);
      }
      expect(created).not.toHaveBeenCalled();
      expect(container.events.activeEvents(Date.now())).toEqual([]);
      for (const [minutes, expected] of [["17", 17], [undefined, 15], ["", 15], [0, 15], [0.5, 0.5]] as const) {
        const accepted = await post(minutes);
        expect(accepted.status).toBe(201);
        const { event } = await accepted.json();
        expect(event.endTime - event.startTime).toBe(expected * 60_000);
        expect(created).toHaveBeenCalledTimes(1);
        expect(created).toHaveBeenCalledWith(event);
        created.mockClear();
        container.events.tick(event.endTime);
        expect(container.events.activeEvents(Date.now())).toEqual([]);
      }
    } finally {
      container.events.off("created", created);
      container.events.tick(Infinity);
    }
  });

  it("protects the current floor-qualified room list with the same member guard as scheduling", async () => {
    container.authConfig.authRequired = true;
    let base: string;
    ({ server, base } = await boot());
    const path = base + "/api/meetings/rooms";
    expect((await fetch(path)).status).toBe(401);
    const token = container.authConfig.jwt.sign({ sub: "test", role: "member", name: "Member", email: "" });
    const response = await fetch(path, { headers: { Authorization: "Bearer " + token } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect((await response.json()).rooms).toContainEqual({
      roomName: "Cabin SE", roomFloorId: "floor-1", floorName: "Floor 1", floorIndex: 1, seats: 6,
    });
  });

  it("never broadens malformed recipients and uses the verified organizer for a named meeting", async () => {
    container.authConfig.authRequired = true;
    const token = container.authConfig.jwt.sign({
      sub: "scheduler", email: "scheduler@example.invalid", name: "Organizer", role: "member",
    });
    (container as unknown as { googleCalendar: unknown }).googleCalendar = null;
    const schedule = vi.spyOn(container.mockCalendar, "createMeeting");
    const choose = vi.spyOn(container.meetingRooms, "choose");
    let base: string;
    ({ server, base } = await boot());
    const send = (body: unknown) => fetch(base + "/api/meetings", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(body),
    });

    for (const data of [
      { participantIds: null }, { participantIds: "person" }, { participantIds: [123] },
      { participantIds: ["person", " "] }, { recipientMode: "selected", participantIds: [] },
      { recipientMode: "selected" }, { recipientMode: null }, { recipientMode: "everyone", participantIds: ["person"] },
    ]) expect((await send({ title: "Design", ...data })).status).toBe(400);
    expect(schedule).not.toHaveBeenCalled();
    expect(choose).not.toHaveBeenCalled();
    const named = await send({
      title: "Design", recipientMode: "selected", participantIds: ["person", "person"], organizerUserId: "ignored",
      audience: { kind: "office-everyone" },
    });
    expect(named.status).toBe(201);
    expect(named.headers.get("cache-control")).toContain("no-store");
    expect(await named.json()).toMatchObject({
      meeting: { participantIds: ["person", "scheduler"], audience: { kind: "office-selected", count: 2 } },
      source: "mock", calendar: { status: "office-only" },
    });
    expect(choose).toHaveBeenCalledWith(undefined, undefined, 2);
    expect(schedule).toHaveBeenCalledOnce();
    const legacy = await send({ title: "Legacy office meeting", audience: { kind: "personal-calendar" } });
    expect(legacy.status).toBe(201);
    const reply = await legacy.json();
    expect(reply.meeting.participantIds).toEqual([]);
    expect(reply.meeting).not.toHaveProperty("audience");
    expect(reply).not.toHaveProperty("calendar");
  });

  it("lets a signed-in member create a Google Meet-backed calendar meeting", async () => {
    container.authConfig.authRequired = true;
    const token = container.authConfig.jwt.sign({
      sub: "google:organizer",
      email: "organizer@example.com",
      name: "Organizer",
      role: "member",
    });
    const created: MeetingInfo = {
      id: "gcal-created",
      title: "Design Review",
      startTime: Date.now(),
      endTime: Date.now() + 30 * 60_000,
      participantIds: ["google:organizer"],
      roomName: "Meeting Room A",
      meetLink: "https://meet.google.com/new-link",
    };
    const createMeeting = externalMeeting(created);
    (container as unknown as { googleCalConfigured: boolean }).googleCalConfigured = true;
    await container.users.saveIdentity({
      id: "google:organizer", name: "Organizer", department: "Engineering", avatarId: "ruby",
    }, { revision: await container.users.beginSignIn(), email: "organizer@example.com" });
    await container.users.saveIdentity({
      id: "google:invitee",
      name: "Invitee",
      department: "Engineering",
      avatarId: "ruby",
    }, { revision: await container.users.beginSignIn(), email: "invitee@example.com" });
    register(() => [
        {
          sessionId: "s2",
          userId: "google:invitee",
          name: "Invitee",
          department: "Engineering",
          avatarId: "ruby",
          x: 1,
          y: 1,
          dir: "down",
          presence: PresenceState.AVAILABLE,
          source: "SYSTEM",
        },
      ]);
    let base: string;
    ({ server, base } = await boot());

    const res = await fetch(`${base}/api/meetings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        title: "Design Review",
        startsInMinutes: 5,
        durationMinutes: 30,
        roomName: "Meeting Room A",
        participantIds: ["google:invitee"],
      }),
    });

    expect(res.status).toBe(201);
    const receipt = await res.json();
    const local = createMeeting.mock.calls[0][0].officeMeeting!;
    expect(receipt).toEqual({
      meeting: { ...local, meetLink: created.meetLink },
      source: "google",
    });
    expect(receipt.meeting.id).not.toBe(created.id);
    expect(receipt.meeting.participantIds).toEqual(["google:invitee"]);
    expect(receipt.meeting.roomFloorId).toBe("floor-2");
    expect(receipt.meeting.endTime - receipt.meeting.startTime).toBe(30 * 60_000);
    expect(createMeeting).toHaveBeenCalledWith(
      expect.objectContaining({
        organizerUserId: "google:organizer",
        title: "Design Review",
        roomName: "Meeting Room A", roomFloorId: "floor-2",
        attendeeEmails: ["invitee@example.com"],
      }),
    );
  });

  it("invites all online users with stored emails when participantIds is empty", async () => {
    container.authConfig.authRequired = true;
    const token = container.authConfig.jwt.sign({
      sub: "google:organizer-all",
      email: "organizer@example.com",
      name: "Organizer",
      role: "member",
    });
    const created: MeetingInfo = {
      id: "gcal-created-all",
      title: "All Hands",
      startTime: Date.now(),
      endTime: Date.now() + 30 * 60_000,
      participantIds: ["google:organizer-all"],
      roomName: "Meeting Room C",
      meetLink: "https://meet.google.com/all",
    };
    const createMeeting = externalMeeting(created);
    (container as unknown as { googleCalConfigured: boolean }).googleCalConfigured = true;
    await container.users.saveIdentity({
      id: "google:organizer-all", name: "Organizer", department: "Engineering", avatarId: "ruby",
    }, { revision: await container.users.beginSignIn(), email: "organizer@example.com" });
    await container.users.saveIdentity({
      id: "google:known",
      name: "Known User",
      department: "Engineering",
      avatarId: "ruby",
    }, { revision: await container.users.beginSignIn(), email: "known@example.com" });
    await container.users.saveIdentity({
      id: "google:npc-fixture", name: "Synthetic NPC", department: "Engineering", avatarId: "ruby",
    }, { revision: await container.users.beginSignIn(), email: "npc@example.invalid" });
    register(() => [
        {
          sessionId: "s1",
          userId: "google:known",
          name: "Known User",
          department: "Engineering",
          avatarId: "ruby",
          x: 1,
          y: 1,
          dir: "down",
          presence: PresenceState.AVAILABLE,
          source: "SYSTEM",
        },
      ]);
    register(() => [
        {
          sessionId: "s1-other-tab",
          userId: "google:known",
          name: "Known User",
          department: "Engineering",
          avatarId: "ruby",
          x: 1, y: 1, dir: "down",
          presence: PresenceState.AVAILABLE, source: "SYSTEM",
        },
        {
          sessionId: "npc-1",
          userId: "google:npc-fixture",
          name: "Synthetic NPC",
          department: "Engineering",
          avatarId: "ruby",
          x: 1, y: 1, dir: "down",
          presence: PresenceState.AVAILABLE, source: "SYSTEM", isNpc: true,
        },
        {
          sessionId: "s2",
          userId: "google:missing-email",
          name: "Missing Email",
          department: "Engineering",
          avatarId: "ruby",
          x: 1,
          y: 1,
          dir: "down",
          presence: PresenceState.AVAILABLE,
          source: "SYSTEM",
        },
      ]);
    let base: string;
    ({ server, base } = await boot());

    const res = await fetch(`${base}/api/meetings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        title: "All Hands",
        startsInMinutes: 5,
        durationMinutes: 30,
        roomName: "Meeting Room C",
        participantIds: [],
      }),
    });

    expect(res.status).toBe(201);
    expect(createMeeting).toHaveBeenCalledWith(
      expect.objectContaining({
        attendeeEmails: ["known@example.com"],
      }),
    );
  });

  it("accepts an absolute start time and passes the Google room resource email", async () => {
    container.authConfig.authRequired = true;
    const oldRoomEmails = process.env.GOOGLE_MEETING_ROOM_EMAILS;
    process.env.GOOGLE_MEETING_ROOM_EMAILS = "Meeting Room A=room-a@resources.example.com";
    const token = container.authConfig.jwt.sign({
      sub: "google:organizer",
      email: "organizer@example.com",
      name: "Organizer",
      role: "member",
    });
    const startTime = Date.now() + 2 * 60 * 60_000;
    const created: MeetingInfo = {
      id: "gcal-created-absolute",
      title: "Room Booking",
      startTime,
      endTime: startTime + 45 * 60_000,
      participantIds: ["google:organizer"],
      roomName: "Meeting Room A",
      meetLink: "https://meet.google.com/absolute",
    };
    const createMeeting = externalMeeting(created);
    (container as unknown as { googleCalConfigured: boolean }).googleCalConfigured = true;
    register(() => []);
    let base: string;
    ({ server, base } = await boot());

    try {
      const res = await fetch(`${base}/api/meetings`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          title: "Room Booking",
          startTime: new Date(startTime).toISOString(),
          durationMinutes: 45,
          roomName: "Meeting Room A",
          participantIds: [],
        }),
      });

      expect(res.status).toBe(201);
      expect(createMeeting).toHaveBeenCalledWith(
        expect.objectContaining({
          startTime,
          endTime: startTime + 45 * 60_000,
          roomName: "Meeting Room A",
          roomEmail: "room-a@resources.example.com",
        }),
      );
    } finally {
      if (oldRoomEmails === undefined) delete process.env.GOOGLE_MEETING_ROOM_EMAILS;
      else process.env.GOOGLE_MEETING_ROOM_EMAILS = oldRoomEmails;
    }
  });
});
