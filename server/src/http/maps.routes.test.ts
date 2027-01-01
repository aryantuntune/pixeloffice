import express from "express";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LAYOUT_LIMITS, WINDOW_WEAVE_TABLE, deriveCollision, isLayoutStoreId, parseBuilding, type BuildingJSON } from "@pixeloffice/shared";
import { JwtService } from "../auth/jwt.service";
import { CallService } from "../calls/call.service";
import { EventService } from "../events/event.service";
import { ReachableArrivals } from "../maps/arrival.service";
import { LayoutRequestError, VersionedLayouts } from "../maps/layout-repository";
import { LayoutStorageError } from "../maps/layout-store";
import { LiveLayoutConflict } from "../maps/live-dependencies";
import { LiveLayoutService } from "../maps/live-layout.service";
import { MemoryLayoutStore } from "../maps/memory-layout-store";
import { openLayouts } from "../maps/open-layouts";
import { createMapsRouter, createPublishingMapsRouter } from "./maps.routes";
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

async function serve(authRequired = true, degraded = false, state?: Awaited<ReturnType<typeof openLayouts>>) {
  const { active, repository: drafts } = state ?? await openLayouts(degraded ? { DATABASE_URL: "unavailable" } : {}, null);
  const office = { get active() { return active; }, drafts };
  const request = await listen(createMapsRouter(office, { authRequired, jwt }));
  return { active, drafts, request, office };
}

async function listen(router: express.Router) {
  const app = express();
  app.use("/api/maps", router);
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
  return request;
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

  it("keeps the full authored table for current clients and a solid table for older office clients", async () => {
    const { request, active, office } = await serve();
    const building = structuredClone(active.building);
    const floor = building.floors[2];
    const table = { ...WINDOW_WEAVE_TABLE, x: 38, y: 21 };
    floor.furniture = floor.furniture.map(item => item.kind === "ping-pong-table" ? table : item);
    floor.solid = deriveCollision(floor);
    vi.spyOn(office, "active", "get").mockReturnValue({ ...active, building: parseBuilding(building) });
    expect((await request("/active?windowWeave=1", member)).data.building).toEqual(building);
    for (const path of ["/active", "/active?windowWeave=0"]) {
      const { data } = await request(path, member);
      const legacy = parseBuilding(data.building).floors[2];
      expect(legacy.furniture).toContainEqual({ ...table, kind: "table" });
      expect(legacy.furniture).not.toContainEqual(table);
      expect(legacy.solid).toEqual(floor.solid);
    }
    expect((await request("/studio/active", admin)).data.building).toEqual(building);
    expect((await request("/active?windowWeave=1", "")).status).toBe(401);
  });

  it("guards every unpublished read and write before parsing request bodies", async () => {
    const { request, drafts } = await serve();
    const save = vi.spyOn(drafts, "save");
    for (const [method, path] of [
      ["GET", ""], ["GET", "/studio/active"], ["GET", "/default"], ["GET", "/draft?id=default"], ["GET", "/history?id=default"],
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

  it("rejects unsupported fields in both draft writes and raw legacy creates, not their transport store ID", async () => {
    const { active, drafts, request }=await serve();
    const { storeId }=(await request("/studio/active")).data;
    const future=structuredClone(active.building);
    Object.assign(future.floors[0].furniture[0],{ facing:"east", future:{private:"synthetic-private-value"} });
    const put=await request("/draft",admin,"PUT",{storeId,building:future,expectedDraftRevision:1});
    expect(put).toMatchObject({status:400,data:{code:"INVALID_LAYOUT",details:[{code:"UNSUPPORTED_FIELD"}]}});
    expect(JSON.stringify(put.data)).not.toContain("synthetic-private-value");
    expect(await request("",admin,"POST",{...active.building,id:"legacy-extra",storeId:randomUUID(),extra:future}))
      .toMatchObject({status:409,data:{code:"STORE_CHANGED"}});
    expect(await request("",admin,"POST",{...active.building,id:"legacy-extra",storeId,extra:future}))
      .toMatchObject({status:400,data:{code:"INVALID_LAYOUT",details:[{code:"UNSUPPORTED_FIELD"}]}});
    expect((await request("",admin,"POST",[])).status).toBe(400);
    expect(await request("",admin,"POST",{...active.building,id:"legacy-known",storeId}))
      .toMatchObject({status:201,data:{id:"legacy-known",draftRevision:1}});
    expect((await request("/draft?id=legacy-known")).data.building).not.toHaveProperty("storeId");
    expect(await drafts.draft("legacy-extra")).toBeNull();
    expect(await drafts.draft(active.id)).toMatchObject({draftRevision:1,building:active.building});
    expect((await request("/active",member)).data).toEqual({revision:1,building:active.building});
  });

  it("does not project a stored incompatible draft or allow a current revision to replace it", async () => {
    const store=new MemoryLayoutStore(), repo=new VersionedLayouts(store);
    const {active}=await openLayouts({},null);
    await repo.initialize(active.building);
    const future=structuredClone(active.building);
    Object.assign(future.floors[0].furniture[0],{facing:"north"});
    await store.transaction(tx=>tx.putDraft({building:future,draftRevision:2}));
    const before=JSON.stringify(await store.draft(active.id));
    const {request}=await serve(true,false,{repository:repo,active});
    const {storeId}=(await request("/studio/active")).data;
    expect(await request("/draft?id="+encodeURIComponent(active.id))).toMatchObject({status:409,data:{code:"UPGRADE_REQUIRED"}});
    const body={building:active.building,storeId,expectedDraftRevision:2};
    expect(await request("/draft",admin,"PUT",{...body,expectedDraftRevision:1}))
      .toMatchObject({status:409,data:{code:"DRAFT_CONFLICT",currentRevision:2}});
    expect(await request("/draft",admin,"PUT",body)).toMatchObject({status:409,data:{code:"UPGRADE_REQUIRED"}});
    expect(await request("/restore",admin,"POST",{id:active.id,storeId,revision:1,expectedDraftRevision:2}))
      .toMatchObject({status:409,data:{code:"UPGRADE_REQUIRED"}});
    expect(JSON.stringify(await store.draft(active.id))).toBe(before);
    expect((await request("/active",member)).data).toEqual({revision:1,building:active.building});
    expect(await repo.history(active.id)).toHaveLength(1);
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
    expect((await restore(1, 2)).data).toEqual({ building: active.building, draftRevision: 3, storeId: saved.storeId });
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
      expect((await request("/draft?id=" + encodeURIComponent(id))).data).toEqual({ building, draftRevision: 1, storeId: saved.data.storeId });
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

  it("keeps the source revision tied to a single active read even if the draft advances", async () => {
    const { request, active, drafts, office } = await serve();
    await drafts.save({ ...active.building, name: "Work in progress" }, 1);
    const read = vi.spyOn(office, "active", "get")
      .mockReturnValueOnce(active).mockReturnValue({ ...active, draftRevision: 2, revision: 9 });
    const first = await request("/studio/active");
    expect(read).toHaveBeenCalledOnce();
    expect(isLayoutStoreId(first.data.storeId)).toBe(true);
    expect(first.data).toEqual({ ...active, storeId: first.data.storeId, storageMode: "memory" });
    expect(first.headers.get("cache-control")).toContain("private");
    read.mockRestore();
    const { storeId } = first.data;
    expect((await request("")).data).toMatchObject({
      activeDraftRevision: 1, activeRevision: 1, storeId,
      maps: [{ draftRevision: 2, name: "Work in progress" }],
    });
    expect((await request("/draft?id=default&storeId=" + storeId)).data).toMatchObject({ draftRevision: 2, storeId });
    expect((await request("/history?id=default&storeId=" + storeId)).data).toMatchObject({
      id: active.id, storeId, history: [{ revision: 1, draftRevision: 1 }],
    });
    expect((await request("/studio/active", token("superadmin"))).data).toEqual(first.data);
    expect((await request("/active", member)).data).toEqual({ building: active.building, revision: 1 });
  });

  it("rejects a reused counter from a different boot before any repository action", async () => {
    const a = await serve(), b = await serve();
    async function stage(app: typeof a, name: string) {
      const { storeId } = (await app.request("/studio/active")).data;
      const building = { ...app.active.building, name };
      const response = await app.request("/draft", admin, "PUT", { building, expectedDraftRevision: 1, storeId });
      expect(response.data).toEqual({ building, draftRevision: 2, storeId });
      return response.data;
    }
    const stale = await stage(a, "A");
    const current = await stage(b, "B");
    expect(stale.storeId).not.toBe(current.storeId);
    const { storeId, building } = stale;
    const before = (await b.request("/active", member)).data;
    const observers = (["save", "restore", "draft", "history", "plans"] as const).map(k => vi.spyOn(b.drafts, k));
    for (const response of [
      await b.request("/draft", admin, "PUT", { building, expectedDraftRevision: 2, storeId }),
      await b.request("/restore", admin, "POST", { id: building.id, revision: 1, expectedDraftRevision: 2, storeId }),
      await b.request("/draft?id=default&storeId=" + storeId),
      await b.request("/history?id=default&storeId=" + storeId),
      await b.request("/?storeId=" + storeId),
    ]) {
      expect(response).toMatchObject({ status: 409, data: { code: "STORE_CHANGED" } });
      expect(response.data).not.toHaveProperty("currentRevision");
      expect(response.data).not.toHaveProperty("storeId");
    }
    for (const spy of observers) expect(spy).not.toHaveBeenCalled();
    expect((await b.request("/draft?id=default")).data).toEqual(current);
    expect((await b.request("/active", member)).data).toEqual(before);
    const restore = { id: building.id, revision: 1, expectedDraftRevision: 2, storeId: current.storeId };
    expect((await b.request("/restore", admin, "POST", restore)).data).toEqual({
      building: b.active.building, draftRevision: 3, storeId: current.storeId,
    });
    expect(await b.request("/restore", admin, "POST", restore)).toMatchObject({
      status: 409, data: { code: "DRAFT_CONFLICT", currentRevision: 3 },
    });
  });

  it("rejects malformed and ambiguous store identifiers after the admin guard", async () => {
    const { request, active, drafts } = await serve();
    const save = vi.spyOn(drafts, "save");
    const body = { building: active.building, expectedDraftRevision: 1 };
    const { storeId } = (await request("")).data;
    expect((await request("/draft", member, "PUT", { ...body, storeId })).status).toBe(403);
    expect((await request("/studio/active?storeId=bad", "")).status).toBe(401);
    expect((await request("/studio/active?storeId=bad", member)).status).toBe(403);
    for (const value of [null, 123, "", " ", "bogus", ["bad"], {}, storeId + "x"]) {
      expect((await request("/draft", admin, "PUT", { ...body, storeId: value })).status).toBe(400);
    }
    expect((await request("/draft?id=default&storeId=" + storeId + "&storeId=" + storeId)).status).toBe(400);
    expect(save).not.toHaveBeenCalled();
    expect((await request("/draft", admin, "PUT", body)).status).toBe(200);
  });

  it("gives a new router a new identity even when it reopens the same repository", async () => {
    const storage = await openLayouts({}, null);
    const first = await serve(false, false, storage);
    const fresh = await serve(false, false, storage);
    const { storeId } = (await first.request("/studio/active", "")).data;
    expect((await fresh.request("/draft", "", "PUT", {
      storeId, building: storage.active.building, expectedDraftRevision: 1,
    })).status).toBe(409);
    expect((await fresh.request("/draft?id=default", "")).data.draftRevision).toBe(1);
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

async function publishing(authRequired = true, degraded = false, blocked = false) {
  const plan: BuildingJSON = {
    id: "Office / 研究", name: "Office", schemaVersion: 1, entryFloorId: "one",
    floors: [{
      id: "one", name: "Lobby", index: 0, width: 4, height: 4,
      desks: [], furniture: [], areas: [], walls: [], portals: [], anchors: {},
      solid: Array.from({ length: 4 }, () => [false, false, false, false]),
      spawn: { x: 1, y: 1 },
    }],
  };
  const store = new MemoryLayoutStore();
  const drafts = new VersionedLayouts(store, degraded);
  if (blocked) {
    plan.floors[0].walls = [{ x: 2, y: 2 }];
    plan.floors[0].solid[2][2] = true;
  }
  const first = await drafts.initialize(plan);
  const events = new EventService();
  const live = new LiveLayoutService(
    drafts, first, new ReachableArrivals(), () => events.holdDestinations(0), new CallService(), vi.fn(), randomUUID(),
  );
  const office = {
    drafts, publicationStoreId: live.publicationStoreId, get active() { return live.active; }, admitting: true, publish: vi.fn(live.publish.bind(live)),
  };
  const request = await listen(createPublishingMapsRouter(office, { jwt, authRequired }));
  const overview = (await request("")).data;
  const intent = {
    id: plan.id, expectedDraftRevision: 2, expectedActiveRevision: 1,
    operationId: randomUUID(), storeId: overview.storeId,
  };
  const post = (body: unknown = intent, auth = admin) => request("/publish", auth, "POST", body);
  const save = (name = "New plan", revision = 1) => drafts.save({ ...plan, name }, revision);
  const log: string[] = [];
  function register(id: string, x: number, y: number) {
    const position = { floorId: "one", x, y };
    live.register({
      dependencies: () => ({ people: [{ position }], meetings: [], boards: [], games: [] }),
      stage: next => ({
        apply() { log.push("apply " + id + next.revision); },
        notify() { log.push("notify " + id + next.revision); },
      }),
    });
    return position;
  }
  const a = register("a", 0, 0), b = register("b", 3, 3);
  return { live, office, request, plan, drafts, store, intent, post, save, log, a, b };
}

describe("explicit publication of a saved revision", () => {
  it("binds the editor to the router even while publishing is unavailable", async () => {
    const { live, request, office, drafts, intent, plan } = await publishing();
    const other = await listen(createMapsRouter(live, { jwt, authRequired: true }));
    const draftId = live.draftStoreId;
    expect(draftId).toMatch(/^[a-f0-9-]{36}$/);
    expect(draftId).not.toBe(intent.storeId);
    office.admitting = false;
    expect((await request("")).data.publicationEnabled).toBe(false);
    const reads = [vi.spyOn(drafts, "plans"), vi.spyOn(drafts, "draft"), vi.spyOn(drafts, "history")];
    const writes = [vi.spyOn(drafts, "save"), vi.spyOn(drafts, "restore"), office.publish];
    for (const [ask, id, wrong] of [
      [request, intent.storeId, "draft"], [other, draftId, "publishing"],
    ] as const) {
      const mismatch = "?office=" + wrong + "&storeId=" + id;
      const failed = { status: 409, data: { code: "STORE_CHANGED" } };
      expect((await ask(mismatch, member)).status).toBe(403);
      expect((await ask("/draft" + mismatch, "", "PUT", "{")).status).toBe(401);
      expect(await ask(mismatch)).toMatchObject(failed);
      expect(await ask("/studio/active" + mismatch)).toMatchObject(failed);
      expect(await ask("/draft" + mismatch + "&id=" + plan.id)).toMatchObject(failed);
      expect(await ask("/history" + mismatch + "&id=" + plan.id)).toMatchObject(failed);
      expect(await ask("/draft" + mismatch, admin, "PUT", {
        building: plan, expectedDraftRevision: 1, storeId: id,
      })).toMatchObject(failed);
      expect(await ask("/restore" + mismatch, admin, "POST", {
        id: plan.id, expectedDraftRevision: 1, revision: 1, storeId: id,
      })).toMatchObject(failed);
      expect(await ask("/publish" + mismatch, admin, "POST", { ...intent, storeId: id })).toMatchObject(failed);
      expect((await ask("?office=other")).status).toBe(400);
      expect((await ask("?office=draft&office=draft")).status).toBe(400);
    }
    expect((await request("/studio/active?office=draft")).status).toBe(409);
    expect((await request("/studio/active?office=publishing")).status).toBe(409);
    expect((await other("/restore?office=draft", admin, "POST", {
      id: plan.id, revision: 1, expectedDraftRevision: 1, storeId: draftId,
    })).status).toBe(409);
    for (const call of [...reads, ...writes]) expect(call).not.toHaveBeenCalled();
    for (const [ask, id, mode] of [
      [request, intent.storeId, "publishing"], [other, draftId, "draft"],
    ] as const) {
      for (const path of ["", "/studio/active", "/draft?id=" + plan.id, "/history?id=" + plan.id]) {
        const response = await ask(path + (path.includes("?") ? "&" : "?") + "office=" + mode + "&storeId=" + id);
        expect(response.status).toBe(200);
        expect(response.data.storeId).toBe(id);
        expect(response.headers.get("X-PixelOffice-Studio")).toBe(mode);
        expect(response.headers.get("Access-Control-Expose-Headers")).toContain("X-PixelOffice-Studio");
      }
    }
    const query = "?office=draft&storeId=" + draftId;
    const saved = await other("/draft" + query, admin, "PUT", { building: plan, expectedDraftRevision: 1, storeId: draftId });
    expect(saved.data).toMatchObject({ storeId: draftId, draftRevision: 2 });
    expect(saved.headers.get("X-PixelOffice-Studio")).toBe("draft");
    const restored = await other("/restore" + query, admin, "POST", {
      id: plan.id, expectedDraftRevision: 2, revision: 1, storeId: draftId,
    });
    expect(restored.data).toMatchObject({ storeId: draftId, draftRevision: 3 });
    expect(restored.headers.get("X-PixelOffice-Studio")).toBe("draft");
    expect(live.active.revision).toBe(1);
  });

  it("binds active geometry and every protected Studio read to the same publishing office", async () => {
    const first = await publishing();
    const second = await publishing(true, false, true);
    const id = first.live.publicationStoreId;
    expect(id).toBe(first.intent.storeId);
    expect(id).not.toBe(second.intent.storeId);
    const a = (await first.request("/active", member)).data;
    const b = (await second.request("/active", member)).data;
    expect(a).toEqual({ building: first.live.active.building, revision: 1, storeId: id });
    expect(b).toEqual({ building: second.live.active.building, revision: 1, storeId: second.intent.storeId });
    expect(a.building.id).toBe(b.building.id);
    expect(a.building.floors[0].id).toBe(b.building.floors[0].id);
    expect(a.building.floors[0].solid).not.toEqual(b.building.floors[0].solid);
    for (const path of ["", "/studio/active", "/draft?id=" + encodeURIComponent(first.plan.id)]) {
      expect((await first.request(path)).data.storeId).toBe(id);
      const wrong = path + (path.includes("?") ? "&" : "?") + "storeId=" + second.intent.storeId;
      expect(await first.request(wrong)).toMatchObject({ status: 409, data: { code: "STORE_CHANGED" } });
    }
    expect(await first.post(second.intent)).toMatchObject({ status: 409, data: { code: "STORE_CHANGED" } });
    expect(first.office.publish).not.toHaveBeenCalled();
  });

  it("cannot compose a publishing router without a valid per-boot identity", async () => {
    const { office } = await publishing();
    for (const publicationStoreId of [undefined, "broken"]) {
      expect(() => createPublishingMapsRouter({ ...office, publicationStoreId }, { jwt, authRequired: true }))
        .toThrow(/office identity/);
    }
  });

  it("keeps default startup draft-only even if the underlying coordinator supports publication", async () => {
    const { office, intent, live } = await publishing();
    const request = await listen(createMapsRouter(office, { jwt, authRequired: false }));
    const { storeId, publicationEnabled } = (await request("")).data;
    expect(publicationEnabled).toBe(false);
    expect((await request("/publish?enable=true", "", "POST", { ...intent, storeId })).status).toBe(404);
    expect((await request("/default/activate", "", "POST", intent)).status).toBe(409);
    expect(office.publish).not.toHaveBeenCalled();
    expect(live.active.revision).toBe(1);
  });

  it("checks management access before parsing and rejects everything except one exact intent", async () => {
    const { post, intent, office, save } = await publishing();
    expect((await post("{", "")).status).toBe(401);
    expect((await post("{", member)).status).toBe(403);
    expect((await post("{")).status).toBe(400);
    expect((await post(" ".repeat(4096) + "{}")).status).toBe(413);
    for (const change of [
      { storeId: undefined }, { storeId: "none" }, { operationId: undefined }, { operationId: "not-an-id" },
      { operationId: intent.storeId }, { id: "" }, { id: ["one"] }, { building: {} }, { activate: true },
      { expectedDraftRevision: 0 }, { expectedDraftRevision: "2" }, { expectedDraftRevision: 2.5 },
      { expectedActiveRevision: -1 }, { expectedActiveRevision: Number.MAX_SAFE_INTEGER }, { expectedActiveRevision: true },
    ]) {
      expect(await post({ ...intent, ...change })).toMatchObject({ status: 400, data: { code: "INVALID_REQUEST" } });
    }
    expect(await post({ ...intent, storeId: randomUUID() })).toMatchObject({ status: 409, data: { code: "STORE_CHANGED" } });
    expect(office.publish).not.toHaveBeenCalled();
    await save();
    expect((await post(intent, token("superadmin"))).status).toBe(200);
  });

  it("refuses an incompatible stored publication candidate with a definite upgrade response before preflight", async () => {
    const { plan, intent, post, store, live, log } = await publishing();
    const future = { ...plan, name: "Future layout" };
    Object.assign(future, { unknown: { value: "synthetic-private-value" } });
    await store.transaction(tx => tx.putDraft({ building: future, draftRevision: 2 }));
    const before = JSON.stringify(await store.draft(plan.id));
    const result = await post();
    expect(result.status).toBe(409);
    expect(result.data).toEqual({
      code: "UPGRADE_REQUIRED",
      error: "The stored layout needs a compatible server. Keep your work and contact the office administrator.",
    });
    expect(JSON.stringify(await store.draft(plan.id))).toBe(before);
    expect(await store.transaction(tx => tx.receipt(intent.operationId))).toBeNull();
    expect(live.active.revision).toBe(1);
    expect(live.paused).toBe(false);
    expect(log).toEqual([]);
  });

  it("adopts both rooms before notifying either, replays an old receipt and never moves a person", async () => {
    const { intent, save, post, request, live, log, a, b } = await publishing();
    const positions = structuredClone([a, b]);
    expect((await request("")).data.publicationEnabled).toBe(true);
    await save();
    expect(log).toEqual([]);
    const { storeId, ...operation } = intent;
    const receipt = { ...operation, revision: 2 };
    const first = await post();
    expect(first.headers.get("cache-control")).toContain("no-store");
    expect(first.status).toBe(200);
    expect(first.data).toEqual({ storeId, receipt, applied: true });
    expect(log).toEqual(["apply a2", "apply b2", "notify a2", "notify b2"]);
    expect((await post()).data).toEqual({ storeId, receipt, applied: false });
    expect(await post({ ...intent, expectedDraftRevision: 3 })).toMatchObject({
      status: 409, data: { code: "OPERATION_CONFLICT", currentRevision: 2 },
    });
    await save("Next plan", 2);
    const next = { ...intent, operationId: randomUUID() };
    expect(await post(next)).toMatchObject({ status: 409, data: { code: "ACTIVE_CONFLICT", currentRevision: 2 } });
    next.expectedActiveRevision = 2;
    expect(await post(next)).toMatchObject({ status: 409, data: { code: "DRAFT_CONFLICT", currentRevision: 3 } });
    next.expectedDraftRevision = 3;
    expect(await post(next)).toMatchObject({ status: 200, data: { applied: true } });
    expect((await post()).data).toEqual({ storeId, receipt, applied: false });
    expect(live.active).toMatchObject({ revision: 3, name: "Next plan" });
    expect(log).toHaveLength(8);
    expect([a, b]).toEqual(positions);
  });

  it("avoids even preparing a handoff for an identical saved copy in zero-config mode", async () => {
    const { post, plan, live, intent, log, save, drafts } = await publishing(false);
    await save(plan.name);
    const prepare = vi.fn();
    live.register({ dependencies: () => { prepare(); throw new Error(); }, stage: vi.fn() });
    expect(await post(intent, "")).toMatchObject({ status: 409, data: { code: "ALREADY_ACTIVE", currentRevision: 1 } });
    expect(prepare).not.toHaveBeenCalled();
    expect(log).toEqual([]);
    expect(await drafts.history(plan.id)).toHaveLength(1);
  });

  it("preserves unfinished work and refuses to take away the oldest room's occupied tile", async () => {
    const { plan, drafts, intent, post, live, log, a } = await publishing();
    await drafts.save({ ...plan, entryFloorId: "incomplete" }, 1);
    expect(await post()).toMatchObject({ status: 422, data: { code: "INVALID_LAYOUT" } });
    expect((await drafts.draft(plan.id))?.building.entryFloorId).toBe("incomplete");
    plan.floors[0].walls = [{ x: 0, y: 0 }];
    plan.floors[0].solid[0][0] = true;
    await drafts.save(plan, 2);
    const publish = { ...intent, expectedDraftRevision: 3, operationId: randomUUID() };
    const blocked = await post(publish);
    expect(blocked.status).toBe(409);
    expect(blocked.data).toEqual({
      code: "LAYOUT_IN_USE", reason: "POSITION", floorId: "one", error: expect.any(String),
    });
    expect(live.active.revision).toBe(1);
    expect(live.paused).toBe(false);
    expect(log).toEqual([]);
    expect(a).toEqual({ floorId: "one", x: 0, y: 0 });
    a.x = 1;
    expect(await post(publish)).toMatchObject({ status: 200, data: { applied: true } });
  });

  it("gives a safe reason without returning an area, participant, tile or raw error", async () => {
    const { office, post } = await publishing();
    for (const reason of ["POSITION", "HOME", "ROOM", "MEETING", "EVENT", "CALL", "GAME", "BOARD"] as const) {
      office.publish.mockRejectedValueOnce(new LiveLayoutConflict(reason, "one", "Sensitive name"));
      const { status, data } = await post();
      expect(status).toBe(409);
      expect(data).toEqual({ code: "LAYOUT_IN_USE", reason, floorId: "one", error: expect.any(String) });
      expect(data.error).not.toContain("Sensitive name");
    }
    office.publish.mockRejectedValueOnce(new LayoutRequestError("MULTIPLE_PROCESSES"));
    expect(await post()).toMatchObject({ status: 409, data: { code: "MULTIPLE_PROCESSES" } });
    office.publish.mockRejectedValueOnce(new Error("Sensitive name"));
    expect(await post()).toMatchObject({ status: 500, data: { error: "Internal server error" } });
  });

  it("keeps disabled or draining stores out of publication", async () => {
    for (const degraded of [false, true]) {
      const { request, office, post } = await publishing(true, degraded);
      if (!degraded) office.admitting = false;
      expect((await request("")).data.publicationEnabled).toBe(false);
      expect(await post()).toMatchObject({ status: 503, data: { code: "PUBLICATION_DISABLED" } });
      expect(office.publish).not.toHaveBeenCalled();
    }
  });

  it("rejects a concurrent request while the original editor waits for the commit", async () => {
    const { drafts, post, save, log } = await publishing();
    await save();
    let resume!: () => void, reached!: () => void;
    const lock = new Promise<void>(resolve => { resume = resolve; });
    const started = new Promise<void>(resolve => { reached = resolve; });
    const publish = drafts.publish.bind(drafts);
    vi.spyOn(drafts, "publish").mockImplementationOnce(async (body, prepare) => {
      reached();
      await lock;
      return publish(body, prepare);
    });
    const pending = post();
    try {
      await started;
      const busy = await post();
      expect(busy).toMatchObject({ status: 503, data: { code: "PUBLICATION_BUSY" } });
      expect(busy.headers.get("retry-after")).toBe("2");
      expect(log).toEqual([]);
    } finally { resume(); }
    expect((await pending).data.applied).toBe(true);
    expect((await post()).data.applied).toBe(false);
    expect(log).toHaveLength(4);
  });

  it("keeps an uncertain commit distinct from a failed checkout and recovers the original intent", async () => {
    const { post, drafts, save, live, log } = await publishing();
    await save();
    const publish = drafts.publish.bind(drafts);
    vi.spyOn(drafts, "publish")
      .mockRejectedValueOnce(new LayoutStorageError(false, "checkout"))
      .mockImplementationOnce(async (body, prepare) => {
        await publish(body, prepare);
        throw new LayoutStorageError(true, "disconnect");
      });
    vi.spyOn(drafts, "reconcile").mockRejectedValueOnce(new LayoutStorageError());
    expect(await post()).toMatchObject({ status: 503, data: { code: "STORAGE_UNAVAILABLE" } });
    expect(live.paused).toBe(false);
    expect(await post()).toMatchObject({ status: 503, data: { code: "PUBLICATION_UNCONFIRMED" } });
    expect(live.paused).toBe(true);
    expect(log).toEqual([]);
    expect(await post()).toMatchObject({ status: 200, data: { applied: false, receipt: { revision: 2 } } });
    expect(live.paused).toBe(false);
    expect(live.active.revision).toBe(2);
    expect(log).toEqual(["apply a2", "apply b2", "notify a2", "notify b2"]);
  });
});
