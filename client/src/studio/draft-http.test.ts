import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftRequestError, HttpDraftStore } from "./draft-http";
import { PublicationRejected } from "./publication";
import { blankOffice } from "./floor-edits";

const storeId = "482df86e-b246-40ab-a7cf-b44598b8f6e6";
const id = " ?/ active&test=1 · 六 ";
const plan = blankOffice(id, "Loft", { name: "Loft", width: 8, height: 9 });
const save = { storeId, building: plan, expectedDraftRevision: 2 };
const signal = new AbortController().signal;
const store = new HttpDraftStore("https://office.test", "session-only");
const endpoint = "https://office.test/api/maps";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("in-office draft routing", () => {
  const other = "ff880754-4527-4897-9fba-d227c5704f61";
  const command = { id, storeId, expectedActiveRevision: 1, expectedDraftRevision: 2, operationId: other };
  const active = { id, name: plan.name, building: plan, storeId, revision: 1, draftRevision: 2, storageMode: "memory" };
  const list = { maps: [], storeId, activeId: id, activeRevision: 1, activeDraftRevision: 2,
    storageMode: "memory", publicationEnabled: true };

  const reply = (data: unknown, mode = "draft") => Response.json(data, { headers: { "X-PixelOffice-Studio": mode } });

  it("requires positive proof of the composition independently of a disabled publish button", async () => {
    const offline = { ...list, publicationEnabled: false };
    const draft = new HttpDraftStore("", null, undefined, { current: { draftStoreId: storeId } });
    const live = new HttpDraftStore("", null, undefined, { current: { storeId } });
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply(active, "publishing"))
      .mockResolvedValueOnce(reply(offline, "publishing"))
      .mockResolvedValueOnce(reply(active))
      .mockResolvedValueOnce(reply(offline))
      .mockResolvedValueOnce(Response.json(offline))
      .mockResolvedValueOnce(reply(offline, "publishing"))
      .mockResolvedValueOnce(reply(offline));
    vi.stubGlobal("fetch", fetch);
    await expect(draft.active(signal)).rejects.toMatchObject({ recovery: "conflict" });
    await expect(draft.overview(signal)).rejects.toMatchObject({ recovery: "conflict" });
    await expect(live.active(signal)).rejects.toMatchObject({ recovery: "conflict" });
    await expect(live.overview(signal)).rejects.toMatchObject({ recovery: "conflict" });
    await expect(draft.overview(signal)).rejects.toMatchObject({ recovery: "conflict" });
    await expect(live.overview(signal)).resolves.toEqual(offline);
    await expect(draft.overview(signal)).resolves.toEqual(offline);
    expect(fetch.mock.calls[0][0]).toBe("/api/maps/studio/active?office=draft&storeId=" + storeId);
    await expect(draft.publish(command, signal)).rejects.toBeInstanceOf(PublicationRejected);
    expect(fetch).toHaveBeenCalledTimes(7);
  });

  it("does not inherit the previous store when a manager rejoins a room with no publication binding", async () => {
    const room: { current: { storeId?: string; draftStoreId?: string } } = { current: { storeId } };
    const api = new HttpDraftStore("", null, undefined, room);
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply(active, "publishing"))
      .mockResolvedValueOnce(reply({ ...active, storeId: other }))
      .mockResolvedValueOnce(reply(active))
      .mockResolvedValueOnce(reply({ ...active, storeId: other }));
    vi.stubGlobal("fetch", fetch);
    await api.active(signal);
    room.current = {};
    const old = async () => {
      await expect(api.save(save, signal)).rejects.toMatchObject({ recovery: "conflict" });
      await expect(api.restore({ id, storeId, expectedDraftRevision: 2, revision: 1 }, signal))
        .rejects.toMatchObject({ recovery: "conflict" });
      await expect(api.draft(id, storeId, signal)).rejects.toMatchObject({ recovery: "conflict" });
      await expect(api.history(id, storeId, signal)).rejects.toMatchObject({ recovery: "conflict" });
      await expect(api.publish(command, signal)).rejects.toBeInstanceOf(PublicationRejected);
    };
    await old();
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(api.active(signal)).resolves.toMatchObject({ storeId: other });
    expect(fetch.mock.calls[1][0]).toBe("/api/maps/studio/active?office=draft");
    await old();
    await expect(api.active(signal)).rejects.toMatchObject({ recovery: "conflict" });
    await expect(api.save({ ...save, storeId: other }, signal)).resolves.toMatchObject({ storeId: other });
    expect(fetch.mock.calls[3][0]).toBe("/api/maps/draft?office=draft&storeId=" + other);
    room.current = { draftStoreId: other, storeId };
    await old();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("keeps a dispatched write uncertain when its response cannot confirm office and composition", async () => {
    const room = { current: { draftStoreId: storeId } };
    const api = new HttpDraftStore("", null, undefined, room);
    const live = new HttpDraftStore("", null, undefined, { current: { storeId } });
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply(active, "publishing"))
      .mockResolvedValueOnce(reply({ ...active, storeId: other }))
      .mockResolvedValueOnce(reply({ storeId, applied: true, receipt: { ...command, revision: 2 } }))
      .mockImplementationOnce(() => { room.current = { draftStoreId: storeId }; return reply(active); });
    vi.stubGlobal("fetch", fetch);
    await expect(api.save(save, signal)).rejects.toMatchObject({ recovery: "uncertain" });
    await expect(api.restore({ id, storeId, expectedDraftRevision: 2, revision: 1 }, signal))
      .rejects.toMatchObject({ recovery: "uncertain" });
    await expect(live.publish(command, signal)).rejects.toThrow(/unconfirmed/i);
    await expect(api.save(save, signal)).rejects.toMatchObject({ recovery: "uncertain" });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("pins both first reads to the admitted office and rejects a valid but different store", async () => {
    const api = new HttpDraftStore("", null, undefined, { current: { storeId } });
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...active, storeId: other }))
      .mockResolvedValueOnce(Response.json({ ...list, storeId: other }))
      .mockResolvedValueOnce(reply(active, "publishing"))
      .mockResolvedValueOnce(reply(list, "publishing"));
    vi.stubGlobal("fetch", fetch);
    await expect(api.active(signal)).rejects.toBeInstanceOf(DraftRequestError);
    await expect(api.overview(signal)).rejects.toBeInstanceOf(DraftRequestError);
    await expect(api.active(signal)).resolves.toEqual(active);
    await expect(api.overview(signal)).resolves.toEqual(list);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/maps/studio/active?office=publishing&storeId=" + storeId, "/api/maps?office=publishing&storeId=" + storeId,
      "/api/maps/studio/active?office=publishing&storeId=" + storeId, "/api/maps?office=publishing&storeId=" + storeId,
    ]);
  });

  it("keeps an old saved draft or a retry from reaching a different office", async () => {
    const api = new HttpDraftStore("", null, undefined, { current: { storeId: other } });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(api.draft(id, storeId, signal)).rejects.toBeInstanceOf(DraftRequestError);
    await expect(api.history(id, storeId, signal)).rejects.toBeInstanceOf(DraftRequestError);
    await expect(api.save(save, signal)).rejects.toBeInstanceOf(DraftRequestError);
    await expect(api.restore({ id, storeId, expectedDraftRevision: 2, revision: 1 }, signal)).rejects.toBeInstanceOf(DraftRequestError);
    await expect(api.publish(command, signal)).rejects.toBeInstanceOf(PublicationRejected);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("loses permission to dispatch across a rejoin, even if the store ID is unchanged", async () => {
    const office = { current: { storeId } };
    const api = new HttpDraftStore("", null, undefined, office);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const pending = api.publish(command, signal);
    office.current = { storeId };
    await expect(pending).rejects.toBeInstanceOf(PublicationRejected);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("drops late reads and treats an in-flight publish as unconfirmed across suspension", async () => {
    const office: { current?: { storeId: string } } = { current: { storeId } };
    const api = new HttpDraftStore("", null, undefined, office);
    const fetch = vi.fn()
      .mockImplementationOnce(async () => { office.current = { storeId }; return Response.json(active); })
      .mockImplementationOnce(async () => {
        office.current = undefined;
        return Response.json({ storeId, applied: true, receipt: { ...command, revision: 2 } });
      });
    vi.stubGlobal("fetch", fetch);
    await expect(api.active(signal)).rejects.toBeInstanceOf(DraftRequestError);
    const error = await api.publish(command, signal).catch(e => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PublicationRejected);
    expect(error.message).toContain("unconfirmed");
    await expect(api.active(signal)).rejects.toBeInstanceOf(DraftRequestError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not move publication authority from HTTP into a draft-only room", async () => {
    const api = new HttpDraftStore("", null, undefined, { current: {} });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(list))
      .mockResolvedValueOnce(reply({ ...list, publicationEnabled: false }));
    vi.stubGlobal("fetch", fetch);
    await expect(api.overview(signal)).rejects.toBeInstanceOf(DraftRequestError);
    await expect(api.publish(command, signal)).rejects.toBeInstanceOf(PublicationRejected);
    await expect(api.overview(signal)).resolves.toMatchObject({ publicationEnabled: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("draft HTTP adapter", () => {
  it("uses a query for opaque IDs, a bound login and versioned writes only", async () => {
    const draft = { storeId, building: plan, draftRevision: 3 };
    const publication = { id, name: "Loft", revision: 4, draftRevision: 2 };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(draft))
      .mockResolvedValueOnce(Response.json({ storeId, id, history: [publication] }))
      .mockResolvedValueOnce(Response.json(draft))
      .mockResolvedValueOnce(Response.json(draft));
    vi.stubGlobal("fetch", fetch);
    expect(await store.draft(id, storeId, signal)).toEqual(draft);
    expect(await store.history(id, storeId, signal)).toEqual([publication]);
    expect(await store.save(save, signal)).toEqual(draft);
    const restore = { id, storeId, revision: 4, expectedDraftRevision: 2 };
    await store.restore(restore, signal);
    const calls = fetch.mock.calls;
    expect(calls.map(([url, init]) => [url, init.method])).toEqual([
      [endpoint + "/draft?id=" + encodeURIComponent(id) + "&storeId=" + storeId, "GET"],
      [endpoint + "/history?id=" + encodeURIComponent(id) + "&storeId=" + storeId, "GET"],
      [endpoint + "/draft", "PUT"], [endpoint + "/restore", "POST"],
    ]);
    for (const [, init] of calls) {
      expect(init.cache).toBe("no-store");
      expect(init.headers.Authorization).toBe("Bearer session-only");
    }
    expect(JSON.parse(calls[2][1].body)).toEqual(save);
    expect(JSON.parse(calls[3][1].body)).toEqual(restore);
  });

  it("sends the exact decision with the session and never retries an uncertain publication", async () => {
    const input = {
      id, storeId, expectedActiveRevision: 7, expectedDraftRevision: 3,
      operationId: "96230156-4a04-4805-bbf9-a36aee601974",
    };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ code: "PUBLICATION_UNCONFIRMED" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ code: "ACTIVE_CONFLICT", error: "The office changed." }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ error: "internal details" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ code: "INVALID_LAYOUT" }, { status: 422 }))
      .mockResolvedValueOnce(new Response("not a receipt"));
    vi.stubGlobal("fetch", fetch);
    await expect(store.publish(input, signal)).rejects.toThrow("unconfirmed");
    expect(fetch).toHaveBeenCalledOnce();
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe(endpoint + "/publish");
    expect(options).toMatchObject({ method: "POST", cache: "no-store", headers: { Authorization: "Bearer session-only" } });
    expect(JSON.parse(options.body)).toEqual(input);
    await expect(store.publish(input, signal)).rejects.toThrow("office changed");
    await expect(store.publish(input, signal)).rejects.toThrow("management access");
    await expect(store.publish(input, signal)).rejects.toBeInstanceOf(PublicationRejected);
    await expect(store.publish(input, signal)).rejects.toThrow("unconfirmed");
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("keeps dev open and rejects mismatched catalogue and history metadata", async () => {
    const overview = {
      maps: [{ id, name: "Loft", draftRevision: 3, active: true, publishedRevision: 4 }],
      storeId, activeId: id, activeRevision: 4, activeDraftRevision: 2, storageMode: "degraded", publicationEnabled: false,
    };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(overview))
      .mockResolvedValueOnce(Response.json({ ...overview, activeRevision: "3" }))
      .mockResolvedValueOnce(Response.json({ history: [{ id: "wrong", name: "A", draftRevision: 2, revision: 9 }] }));
    vi.stubGlobal("fetch", fetch);
    expect(await new HttpDraftStore("", null).overview(signal)).toEqual(overview);
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty("Authorization");
    await expect(store.overview(signal)).rejects.toThrow("Cannot read");
    await expect(store.history(id, storeId, signal)).rejects.toThrow("Cannot read");
  });

  it.each([
    [401, "access"], [403, "access"], [404, "no longer"], [409, "Draft 7"],
    [413, "size"], [429, "Wait"], [503, "unconfirmed"],
  ] as const)("explains %i without reissuing the write", async (status, message) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ currentRevision: 7, error: "internal details" }, { status }));
    vi.stubGlobal("fetch", fetch);
    await expect(store.save(save, signal)).rejects.toThrow(message);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("treats a known incompatible stored layout as a definite upgrade rejection, never an uncertain write", async () => {
    const body = {
      code: "UPGRADE_REQUIRED",
      error: "The stored layout needs a compatible server. Keep your work and contact the office administrator.",
    };
    const fetch = vi.fn().mockImplementation(() => Response.json(body, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    for (const request of [
      () => store.draft(id, storeId, signal),
      () => store.save(save, signal),
      () => store.restore({ id, storeId, revision: 4, expectedDraftRevision: 2 }, signal),
    ]) {
      const failure = await request().catch(error => error);
      expect(failure).toBeInstanceOf(DraftRequestError);
      expect(failure.message).toBe("Export your changes and update Map Studio.");
      expect(failure.recovery).toBeUndefined();
    }
    const input = { id, storeId, expectedActiveRevision: 7, expectedDraftRevision: 3,
      operationId: "96230156-4a04-4805-bbf9-a36aee601974" };
    const rejection = await store.publish(input, signal).catch(error => error);
    expect(rejection).toBeInstanceOf(PublicationRejected);
    expect(rejection.message).toBe(body.error);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("treats unreadable successful saves and timeouts as uncertain outcomes", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValueOnce(new Response("no JSON")).mockImplementation(
      (_, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }));
    vi.stubGlobal("fetch", fetch);
    await expect(store.save(save, signal)).rejects.toThrow("unconfirmed");
    const timedOut = expect(store.save(save, signal)).rejects.toThrow("unconfirmed");
    await vi.runAllTimersAsync();
    await timedOut;
    const cancel = new AbortController();
    const stop = expect(store.draft(id, storeId, cancel.signal)).rejects.toThrow("aborted");
    cancel.abort();
    await stop;
    await expect(store.draft(id, storeId, cancel.signal)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});
