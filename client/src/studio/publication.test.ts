import { describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, type StudioPublication, type StudioPublish } from "@pixeloffice/shared";
import { DraftSession, type DraftStore, type StudioOverview } from "./drafts";
import { HttpDraftStore } from "./draft-http";
import { blankOffice } from "./floor-edits";
import { PublicationRejected, StudioPublisher, type PublicationStore } from "./publication";

const storeId = "482df86e-b246-40ab-a7cf-b44598b8f6e6";
const other = "a8cfcbac-9c28-4589-b9d1-32ba040de117";
const operationId = "96230156-4a04-4805-bbf9-a36aee601974";
const id = " Product / 研究 ";
const plan = blankOffice(id, "West", { name: "Lobby", width: 8, height: 8 });
const active = {
  id: "east", building: { ...plan, id: "east", name: "East" }, name: "East",
  draftRevision: 3, revision: 8, storeId, storageMode: "postgres" as const,
};
const saved = { storeId, building: plan, draftRevision: 2 };
const list: StudioOverview = {
  activeId: active.id, activeRevision: 8, activeDraftRevision: 3, storageMode: "postgres", publicationEnabled: true,
  storeId, maps: [
    { id, name: plan.name, draftRevision: 2, active: false, publishedRevision: null },
    { id: active.id, name: active.name, draftRevision: 3, active: true, publishedRevision: 8 },
  ],
};
const intent: StudioPublish = { id, expectedActiveRevision: 8, expectedDraftRevision: 2, storeId, operationId };
const response: StudioPublication = {
  applied: true, storeId, receipt: { id, expectedActiveRevision: 8, expectedDraftRevision: 2, operationId, revision: 9 },
};
const signal = new AbortController().signal;

async function setup() {
  const store = {
    active: vi.fn<DraftStore["active"]>().mockResolvedValue(active),
    overview: vi.fn<DraftStore["overview"]>().mockResolvedValue(list),
    draft: vi.fn<DraftStore["draft"]>().mockResolvedValue(saved),
    history: vi.fn<DraftStore["history"]>(),
    save: vi.fn<DraftStore["save"]>(),
    restore: vi.fn<DraftStore["restore"]>(),
    publish: vi.fn<PublicationStore["publish"]>().mockResolvedValue(response),
  };
  const session = new DraftSession(store);
  await session.open(id, storeId);
  const doc = session.source!.doc;
  const makeId = vi.fn(() => operationId);
  const publisher = new StudioPublisher(store, session, makeId);
  const review = () => publisher.review(list, signal);
  return { session, store, publisher, doc, review, makeId };
}

describe("explicit publication from Studio", () => {
  it("offers a decision only for the open, clean, playable, saved version in this store", async () => {
    const { publisher, session, doc, review, store } = await setup();
    for (const change of [
      { publicationEnabled: false }, { publicationEnabled: undefined }, { publicationEnabled: 1 },
      { storageMode: "degraded" }, { storeId: other }, { activeId: id, activeDraftRevision: 2 },
      { maps: [] }, { maps: [{ ...list.maps[0], draftRevision: 3 }] },
    ]) {
      await expect(publisher.review({ ...list, ...change } as StudioOverview, signal)).rejects.toThrow();
    }
    doc.apply({ ...doc.plan, name: "Still editing" });
    await expect(review()).rejects.toThrow("Save");
    doc.undo();
    session.local(doc, "file");
    await expect(review()).rejects.toThrow("Save");
    session.local(doc, "new");
    await expect(review()).rejects.toThrow("Save");
    session.live(active);
    await expect(review()).rejects.toThrow("already live");
    store.draft.mockResolvedValueOnce({ ...saved, building: { ...plan, entryFloorId: "removed" } });
    await session.open(id, storeId);
    await expect(review()).rejects.toThrow("layout checks");
    expect(store.active).not.toHaveBeenCalled();
    expect(store.publish).not.toHaveBeenCalled();
  });

  it("rejects a switched draft, changed live version, switched store and mismatched document", async () => {
    const { store, review, doc } = await setup();
    for (const patch of [
      { revision: 9 }, { id }, { storeId: other }, { draftRevision: 1 }, { storageMode: "memory" as const },
    ]) {
      store.active.mockResolvedValueOnce({ ...active, ...patch });
      await expect(review()).rejects.toThrow();
    }
    for (const patch of [{ storeId: other }, { draftRevision: 3 }, { building: { ...plan, name: "Wrong plan" } }]) {
      store.draft.mockResolvedValueOnce({ ...saved, ...patch });
      await expect(review()).rejects.toThrow();
    }
    expect(doc.plan).toEqual(plan);
    expect(store.publish).not.toHaveBeenCalled();
  });

  it("does not silently publish on review, cancel, delayed read, local change or source replacement", async () => {
    const { publisher, session, store, doc, review } = await setup();
    const canceled = await review();
    publisher.dismissReview();
    await expect(publisher.confirm(canceled, signal)).rejects.toThrow();
    const abort = new AbortController();
    const reading = publisher.review(list, abort.signal);
    abort.abort();
    await expect(reading).rejects.toThrow();
    const edited = await review();
    doc.apply({ ...doc.plan, name: "Different" });
    await expect(publisher.confirm(edited, signal)).rejects.toThrow();
    doc.undo();
    const original = await review();
    await session.open(id, storeId);
    await expect(publisher.confirm(original, signal)).rejects.toThrow();
    expect(store.save).not.toHaveBeenCalled();
    expect(store.publish).not.toHaveBeenCalled();
  });

  it("checks a legacy document against the entrance metadata added by Save", async () => {
    const { session, store, publisher } = await setup();
    const legacy = buildDefaultBuilding();
    const doc = session.live({ ...active, id: legacy.id, name: legacy.name, building: legacy });
    doc.apply({ ...doc.plan, name: "Renamed" });
    store.save.mockImplementationOnce(async input => ({ building: input.building, draftRevision: 4, storeId }));
    await session.save(storeId);
    const building = store.save.mock.calls[0][0].building;
    expect(building.schemaVersion).toBe(1);
    store.draft.mockResolvedValue({ storeId, draftRevision: 4, building });
    const view = await publisher.review({ ...list, maps: [
      ...list.maps, { ...list.maps[0], id: legacy.id, name: "Renamed", draftRevision: 4 },
    ] }, signal);
    expect(view.saved).toMatchObject({ name: "Renamed", floors: 3, arrival: "Desk first" });
    expect(view.saved.desks).toBeGreaterThan(0);
    expect(view.saved.rooms).toBeGreaterThan(0);
    expect(doc.plan.schemaVersion).toBeUndefined();
    expect(doc.canUndo).toBe(true);
  });

  it("supersedes old reads and distinguishes a changed floor from an unchanged layout", async () => {
    const { store, publisher } = await setup();
    const overview = { ...list, activeId: id };
    const oldPlan = structuredClone(plan);
    oldPlan.floors[0].name = "Old entrance";
    store.active.mockResolvedValue({ ...active, name: oldPlan.name, id, building: oldPlan });
    const canceled = publisher.review(overview, signal);
    const latest = publisher.review(overview, signal);
    await expect(canceled).rejects.toThrow();
    expect((await latest).changes).toEqual(["Changed Lobby · " + plan.floors[0].id]);
    store.active.mockResolvedValue({ ...active, id, building: plan });
    await expect(publisher.review(overview, signal)).rejects.toThrow("already live");
    expect(store.publish).not.toHaveBeenCalled();
  });

  it("consumes one review once and sends only the bound document identity", async () => {
    const { publisher, review, store, session, doc } = await setup();
    const source = session.source;
    const view = await review();
    expect(view).toMatchObject({ version: 8, draft: 2, retry: false, temporary: false });
    expect(store.publish).not.toHaveBeenCalled();
    const request = publisher.confirm(view, signal);
    await expect(publisher.confirm(view, signal)).rejects.toThrow();
    await expect(request).resolves.toContain("published as version 9");
    await expect(publisher.confirm(view, signal)).rejects.toThrow();
    expect(store.publish).toHaveBeenCalledTimes(1);
    expect(store.publish).toHaveBeenCalledWith(intent, signal);
    expect(session.source).toBe(source);
    expect(doc.dirty).toBe(false);
    expect(publisher.unconfirmed).toBe(false);
  });

  it("treats any mismatched reply as unconfirmed", async () => {
    const { publisher, review, store, makeId } = await setup();
    for (const partial of [
      { applied: "yes" }, { storeId: other }, { receipt: null },
      ...[{ id: active.id }, { operationId: other }, { expectedActiveRevision: 9 }, { expectedDraftRevision: 3 },
        { revision: 8 }, { revision: 10 }].map(fields => ({ receipt: { ...response.receipt, ...fields } })),
    ]) {
      store.publish.mockResolvedValueOnce({ ...response, ...partial } as StudioPublication);
      await expect(publisher.confirm(await review(), signal)).rejects.toThrow("unconfirmed");
      expect(publisher.unconfirmed).toBe(true);
    }
    expect(makeId).toHaveBeenCalledTimes(1);
    for (const [sent] of store.publish.mock.calls) expect(sent).toEqual(intent);
    publisher.stopRetrying();
    expect((await review()).retry).toBe(false);
    expect(makeId).toHaveBeenCalledTimes(2);
  });

  it("keeps the same request across a timeout, a later publication and an explicit retry", async () => {
    const { publisher, review, store, makeId } = await setup();
    store.publish.mockRejectedValueOnce(new Error("offline"));
    await expect(publisher.confirm(await review(), signal)).rejects.toThrow("unconfirmed");
    const later = { ...list, activeRevision: 12 };
    await expect(publisher.review({ ...later, storeId: other }, signal)).rejects.toThrow("store");
    const retry = await publisher.review(later, signal);
    expect(retry).toMatchObject({ retry: true, version: 8, draft: 2 });
    expect(store.publish).toHaveBeenCalledTimes(1);
    store.publish.mockResolvedValueOnce({ ...response, applied: false });
    await expect(publisher.confirm(retry, signal)).resolves.toContain("already succeeded");
    expect(store.publish).toHaveBeenCalledTimes(2);
    expect(store.publish.mock.calls[0][0]).toBe(store.publish.mock.calls[1][0]);
    expect(makeId).toHaveBeenCalledOnce();
    expect(publisher.unconfirmed).toBe(false);
  });

  it("keeps a closed submission retryable, while refusing to retry with newer edits or a new account", async () => {
    const { publisher, review, store, session, doc } = await setup();
    const abort = new AbortController();
    const write = publisher.confirm(await review(), abort.signal);
    abort.abort();
    await expect(write).rejects.toThrow("unconfirmed");
    expect(publisher.unconfirmed).toBe(true);
    expect((await review()).retry).toBe(true);
    doc.apply({ ...doc.plan, name: "Local" });
    await expect(review()).rejects.toThrow("Save");
    store.draft.mockResolvedValueOnce({ ...saved, draftRevision: 5 });
    await session.open(id, storeId);
    await expect(review()).rejects.toThrow("different draft");
    const nextSession = new StudioPublisher(store, new DraftSession(store));
    expect(nextSession.unconfirmed).toBe(false);
    expect(store.publish).toHaveBeenCalledOnce();
  });

  it("clears an initial definite compatibility refusal without discarding the reviewed draft", async () => {
    const { publisher, store, session, doc, review } = await setup();
    const source = session.source;
    const http = new HttpDraftStore("https://office.test", null);
    store.publish.mockImplementation((data, signal) => http.publish(data, signal));
    const failure = { code: "UPGRADE_REQUIRED", error: "The stored layout needs a compatible server." };
    const network = vi.fn<typeof fetch>().mockResolvedValue(Response.json(failure, { status: 409 }));
    vi.stubGlobal("fetch", network);
    try {
      await expect(publisher.confirm(await review(), signal)).rejects.toBeInstanceOf(PublicationRejected);
      expect(publisher.unconfirmed).toBe(false);
      expect(session.source).toBe(source);
      expect(doc.dirty).toBe(false);
      expect(network).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    [401, {}], [403, {}],
    [409, { code: "STORE_CHANGED", error: "Storage changed." }],
    [409, { code: "UPGRADE_REQUIRED", error: "The stored layout needs a compatible server." }],
    [503, { code: "PUBLICATION_DISABLED" }], [502, {}],
  ] as const)("keeps an earlier unknown outcome after a refused HTTP retry (%i)", async (status, body) => {
    const { publisher, store, review, makeId } = await setup();
    const http = new HttpDraftStore("https://office.test", null);
    store.publish.mockImplementation((data, signal) => http.publish(data, signal));
    const network = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("first response lost"))
      .mockResolvedValueOnce(Response.json(body, { status }))
      .mockResolvedValueOnce(Response.json({ ...response, applied: false }));
    vi.stubGlobal("fetch", network);
    try {
      await expect(publisher.confirm(await review(), signal)).rejects.toThrow("unconfirmed");
      const retry = await review();
      expect(retry.retry).toBe(true);
      await expect(publisher.confirm(retry, signal)).rejects.toThrow("unconfirmed");
      expect(publisher.unconfirmed).toBe(true);
      const reconcile = await review();
      expect(reconcile.retry).toBe(true);
      expect(network).toHaveBeenCalledTimes(2);
      await expect(publisher.confirm(reconcile, signal)).resolves.toContain("already succeeded");
      expect(publisher.unconfirmed).toBe(false);
      expect(makeId).toHaveBeenCalledOnce();
      expect(network).toHaveBeenCalledTimes(3);
      for (const [, options] of network.mock.calls) {
        expect(JSON.parse(String(options?.body))).toEqual(intent);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not offer a blind retry on authoritative conflicts", async () => {
    const { publisher, store, review } = await setup();
    store.publish.mockRejectedValueOnce(new PublicationRejected("Review changes"));
    await expect(publisher.confirm(await review(), signal)).rejects.toThrow("Review changes");
    expect(publisher.unconfirmed).toBe(false);
    expect((await review()).retry).toBe(false);
    expect(store.publish).toHaveBeenCalledOnce();
  });
});
