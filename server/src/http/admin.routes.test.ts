import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express, { type RequestHandler } from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { MeetingInfo } from "@pixeloffice/shared";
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
  const originalRegistryRoom = container.registry.room;

  afterEach(() => {
    server?.close();
    server = null;
    (container as unknown as { googleCalendar: unknown }).googleCalendar = originalGoogle;
    (container as unknown as { googleCalConfigured: boolean }).googleCalConfigured = originalConfigured;
    container.authConfig.authRequired = originalAuthRequired;
    container.registry.room = originalRegistryRoom;
    vi.restoreAllMocks();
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
      expect((await res.json()).error).toMatch(/layout is changing/);
      expect(container.events.activeEvents(Date.now())).toEqual([]);
    } finally { hold.release(); }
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
    });
    expect(named.status).toBe(201);
    expect(named.headers.get("cache-control")).toContain("no-store");
    expect(await named.json()).toMatchObject({
      meeting: { participantIds: ["person", "scheduler"] }, source: "mock", calendar: { status: "office-only" },
    });
    expect(choose).toHaveBeenCalledWith(undefined, undefined, 2);
    expect(schedule).toHaveBeenCalledOnce();
    const legacy = await send({ title: "Legacy office meeting" });
    expect(legacy.status).toBe(201);
    const reply = await legacy.json();
    expect(reply.meeting.participantIds).toEqual([]);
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
    container.registry.room = {
      listPlayers: () => [
        {
          sessionId: "s2",
          userId: "google:invitee",
          name: "Invitee",
          department: "Engineering",
          avatarId: "ruby",
          x: 1,
          y: 1,
          dir: "down",
          presence: "AVAILABLE",
          source: "SYSTEM",
        },
      ],
    } as never;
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
    expect(await res.json()).toEqual({
      meeting: { ...created, participantIds: ["google:invitee"] },
      source: "google",
    });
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
    container.registry.room = {
      listPlayers: () => [
        {
          sessionId: "s1",
          userId: "google:known",
          name: "Known User",
          department: "Engineering",
          avatarId: "ruby",
          x: 1,
          y: 1,
          dir: "down",
          presence: "AVAILABLE",
          source: "SYSTEM",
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
          presence: "AVAILABLE",
          source: "SYSTEM",
        },
      ],
    } as never;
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
    container.registry.room = { listPlayers: () => [] } as never;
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
