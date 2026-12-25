import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LAYOUT_LIMITS, type BuildingJSON } from "@pixeloffice/shared";
import { JwtService } from "../auth/jwt.service";
import { openLayouts } from "../maps/open-layouts";
import { LayoutStorageError } from "../maps/layout-store";
import { createMapsRouter } from "./maps.routes";
import { requestErrorHandler } from "./request-error";

const jwt = new JwtService({ warn: () => {} });
const token = (role: "member" | "admin" | "superadmin") =>
  jwt.sign({ sub: "fixture", role, email: "", name: "Fixture" });
const admin = token("admin"), member = token("member");
const close: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of close.splice(0)) await stop();
  vi.restoreAllMocks();
});

async function serve(authRequired = true, degraded = false) {
  const { active, repository: drafts } = await openLayouts(degraded ? { DATABASE_URL: "unavailable" } : {}, null);
  const app = express();
  app.use("/api/maps", createMapsRouter({ active, drafts }, { authRequired, jwt }));
  app.use(requestErrorHandler);
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  close.push(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/maps";
  async function request(path: string, auth = admin, method = "GET", data?: unknown) {
    const response = await fetch(url + path, {
      method,
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer " + auth } : {}) },
      body: typeof data === "string" ? data : JSON.stringify(data),
    });
    return { status: response.status, headers: response.headers, data: await response.json() };
  }
  return { active, drafts, request };
}

describe("active geometry and draft administration", () => {
  it("returns just the active revision and geometry to members and refuses anonymous reads", async () => {
    const { request, active } = await serve();
    for (const user of ["", "not-a-session"]) expect((await request("/active", user)).status).toBe(401);
    for (const user of [member, admin, token("superadmin")]) {
      const { status, data, headers } = await request("/active", user);
      expect(status).toBe(200);
      expect(data).toEqual({ building: active.building, revision: 1 });
      expect(headers.get("cache-control")).toContain("no-store");
    }
    expect((await request("/", token("superadmin"))).data.maps).toEqual([
      { id: active.id, name: active.name, draftRevision: 1, publishedRevision: 1, active: true },
    ]);
  });

  it("guards every unpublished read and write before parsing request bodies", async () => {
    const { request, drafts } = await serve();
    const save = vi.spyOn(drafts, "save");
    for (const [method, path] of [
      ["GET", ""], ["GET", "/default"], ["GET", "/draft?id=default"], ["GET", "/history?id=default"],
      ["PUT", "/draft"], ["POST", "/restore"], ["POST", "/default/activate"], ["POST", ""],
    ]) {
      const body = method === "GET" ? undefined : "{bad-json";
      expect((await request(path, "", method, body)).status, path).toBe(401);
      expect((await request(path, member, method, body)).status, path).toBe(403);
    }
    expect(save).not.toHaveBeenCalled();
  });

  it("stages a new legacy draft once and rejects both legacy activation paths without touching the office", async () => {
    const { request, active } = await serve(false);
    const initial = (await request("/active", "")).data;
    const legacy = { ...initial.building, id: "studio-1", name: "Preview" };
    expect(await request("", "", "POST", legacy)).toMatchObject({
      status: 201, data: { id: "studio-1", draftRevision: 1 },
    });
    expect((await request("/studio-1", "")).data.building).toEqual(legacy);
    for (const [path, body] of [
      ["", { ...legacy, id: active.id }], ["", { ...legacy, name: "overwrite" }],
      ["/studio-1/activate", undefined], ["/default/activate", { explicit: true }],
    ] as const) {
      expect(await request(path, "", "POST", body)).toMatchObject({ status: 409, data: { code: "UPGRADE_REQUIRED" } });
    }
    expect((await request("/studio-1", "")).data.building).toEqual(legacy);
    expect((await request("/active", "")).data).toEqual(initial);
    expect((await request("/", "")).data).toMatchObject({ storageMode: "memory", activeId: active.id, activeRevision: 1 });
  });

  it("allows one editor to win a race and restores an earlier publication into a draft only", async () => {
    const { active, request } = await serve();
    const save = (name: string) => request("/draft", admin, "PUT", {
      building: { ...active.building, name }, expectedDraftRevision: 1,
    });
    const replies = await Promise.all([save("A"), save("B")]);
    expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
    expect(replies.find(r => r.status === 409)?.data).toMatchObject({ code: "DRAFT_CONFLICT", currentRevision: 2 });
    const saved = (await request("/draft?id=default")).data;
    expect(saved).toEqual(replies.find(r => r.status === 200)?.data);
    expect(saved.draftRevision).toBe(2);
    const publications = (await request("/history?id=default")).data.history;
    expect(publications).toEqual([{ id: active.id, name: active.name, revision: 1, draftRevision: 1 }]);
    const restore = (revision: number, expectedDraftRevision: number) =>
      request("/restore", admin, "POST", { id: active.id, revision, expectedDraftRevision });
    expect((await restore(99, 2)).status).toBe(404);
    expect((await restore(1, 1)).status).toBe(409);
    expect((await restore(1, 2)).data).toEqual({ building: active.building, draftRevision: 3 });
    expect((await request("/active", member)).data).toEqual({ building: active.building, revision: 1 });
    expect((await request("/history?id=default")).data.history).toEqual(publications);
  });

  it("saves incomplete geometry as a draft, including opaque plan IDs, without a live update", async () => {
    const { active, request } = await serve();
    for (const id of ["active", "..", " East / Café · 東京 ", "__proto__"]) {
      const building: BuildingJSON = structuredClone(active.building);
      building.id = id;
      building.floors[0].portals = [];
      const saved = await request("/draft", admin, "PUT", { building, expectedDraftRevision: 0 });
      expect(saved.status).toBe(201);
      expect(await request("/history?id=" + encodeURIComponent(id))).toMatchObject({ status: 200, data: { history: [] } });
      expect((await request("/draft?id=" + encodeURIComponent(id))).data).toEqual({ building, draftRevision: 1 });
    }
    expect((await request("/active", member)).data.revision).toBe(1);
  });

  it("returns explicit errors for invalid inputs, missing revisions and malformed or oversized documents", async () => {
    const { active, drafts, request } = await serve(false);
    const original = await drafts.draft(active.id);
    expect((await request("/draft?id=missing")).status).toBe(404);
    expect((await request("/draft?id=a&id=b")).status).toBe(400);
    expect((await request("/history")).status).toBe(400);
    expect(await request("/history?id=missing")).toMatchObject({ status: 404, data: { code: "NOT_FOUND" } });
    const put = (doc: unknown) => request("/draft", "", "PUT", doc);
    for (const revision of [undefined, "1", -1, 1.5, null, true]) {
      expect((await put({ building: active.building, expectedDraftRevision: revision })).status).toBe(400);
    }
    const malformed = structuredClone(active.building);
    malformed.floors[0].solid = [];
    expect(await put({ building: malformed, expectedDraftRevision: 1 })).toMatchObject({
      status: 400, data: { code: "INVALID_LAYOUT", details: [expect.objectContaining({ code: expect.any(String) })] },
    });
    expect((await put("{oops")).status).toBe(400);
    expect((await put(" ".repeat(LAYOUT_LIMITS.bytes + 2048) + "{}")).status).toBe(413);
    expect(await drafts.draft(active.id)).toEqual(original);
    const data = { building: { ...active.building, id: "large" }, expectedDraftRevision: 0 };
    expect((await put(" ".repeat(150_000) + JSON.stringify(data))).status).toBe(201);
  });

  it("preserves the active snapshot when persistence fails and reports degraded startup", async () => {
    const { active, drafts, request } = await serve(true, true);
    expect((await request("")).data).toMatchObject({ storageMode: "degraded", publicationEnabled: false });
    const data = { building: active.building, expectedDraftRevision: 1 };
    vi.spyOn(drafts, "save").mockRejectedValueOnce(new LayoutStorageError(true, "disconnect"));
    const reply = await request("/draft", admin, "PUT", data);
    expect(reply.status).toBe(503);
    expect(reply.headers.get("retry-after")).toBe("2");
    expect(reply.data.code).toBe("STORAGE_UNAVAILABLE");
    expect((await request("/active", member)).data).toEqual({ revision: 1, building: active.building });
    expect((await request("/draft", admin, "PUT", data)).data.draftRevision).toBe(2);
  });
});
