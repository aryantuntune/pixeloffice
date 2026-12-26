import { describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, type StudioDraft, type SaveLayoutDraft } from "@pixeloffice/shared";
import { StudioDocument } from "./document";
import { DraftSession, type DraftStore } from "./drafts";
import { blankOffice } from "./floor-edits";

const storeId = "482df86e-b246-40ab-a7cf-b44598b8f6e6";
const otherStore = "a8cfcbac-9c28-4589-b9d1-32ba040de117";
const id = " Team & office / ?? · 東京 ";
const plan = blankOffice(id, "Atrium", { name: "Ground", width: 8, height: 8 });
const initial = { storeId, building: plan, draftRevision: 4 };
const publication = { ...plan, revision: 7, draftRevision: 2 };
const saved = (request: SaveLayoutDraft) => ({
  storeId: request.storeId!, building: request.building, draftRevision: request.expectedDraftRevision + 1,
});

function pending<T>() {
  let release!: (data: T) => void;
  const promise = new Promise<T>(res => { release = res; });
  return { release, promise };
}

function setup() {
  const store = {
    active: vi.fn<DraftStore["active"]>(),
    overview: vi.fn<DraftStore["overview"]>(),
    draft: vi.fn<DraftStore["draft"]>().mockResolvedValue(initial),
    history: vi.fn<DraftStore["history"]>(),
    save: vi.fn<DraftStore["save"]>().mockImplementation(async data => saved(data)),
    restore: vi.fn<DraftStore["restore"]>().mockResolvedValue({
      storeId, building: { ...plan, name: "Published version" }, draftRevision: 5,
    }),
  };
  const session = new DraftSession(store);
  return { session, store };
}

describe("Studio draft sessions", () => {
  it.each(["draft", "live"])("keeps a previous office %s local until a checked replacement", async kind => {
    const { store } = setup();
    let owner = storeId;
    const session = new DraftSession({ ...store, owns: id => id === owner });
    const active = { ...initial, ...publication, storageMode: "memory" as const };
    if (kind === "live") session.live(active);
    else await session.open(id, storeId);
    const prior = session.source!;
    expect(session.retained).toBe(false);
    owner = otherStore;
    expect(session.retained).toBe(true);
    prior.doc.apply({ ...prior.doc.plan, name: "Keep my edits" });
    const copy = prior.doc.export();
    expect(() => session.save(storeId)).toThrow(/previous office/i);
    expect(() => session.save(otherStore, { name: "Copy", id: "copy" })).toThrow(/previous office/i);
    expect(() => session.restore(publication, storeId)).toThrow(/previous office/i);
    expect(store.restore).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();

    store.active.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce(active);
    await expect(session.reopen()).rejects.toThrow("Unavailable");
    await expect(session.reopen()).rejects.toThrow(/office/i);
    expect(session.source).toBe(prior);
    expect(session.source!.doc.export()).toEqual(copy);
    expect(prior.doc.dirty).toBe(true);

    const next = { ...active, storeId: otherStore };
    const stale = pending<typeof next>();
    store.active.mockReturnValueOnce(stale.promise);
    const closed = session.reopen();
    session.cancel();
    stale.release(next);
    expect(await closed).toBeNull();
    expect(session.source).toBe(prior);

    const inflight = pending<typeof next>();
    store.active.mockReturnValueOnce(inflight.promise);
    const loading = session.reopen();
    prior.doc.apply({ ...prior.doc.plan, name: "Even newer" });
    inflight.release(next);
    await expect(loading).rejects.toThrow(/changed/i);
    expect(session.source).toBe(prior);
    expect(prior.doc.export()).toContain("Even newer");

    store.active.mockResolvedValueOnce(next);
    await expect(session.reopen()).resolves.toMatch(/opened/i);
    expect(session.source).toMatchObject({ origin: "live", activeRevision: 7, base: { storeId: otherStore } });
    expect(session.source!.doc.dirty).toBe(false);
    expect(session.retained).toBe(false);
    expect(store.save).not.toHaveBeenCalled();
  });


  it("advances only the exact submitted snapshot and retains newer edits and undo", async () => {
    const { session, store } = setup();
    const response = pending<StudioDraft>();
    store.save.mockReturnValueOnce(response.promise);
    await session.open(id, storeId);
    const doc = session.source!.doc;
    doc.apply({ ...doc.plan, name: "Sent" });
    const save = session.save(storeId);
    expect(session.busy).toBe(true);
    expect(store.save.mock.calls[0][0].expectedDraftRevision).toBe(4);
    await expect(session.save(storeId)).rejects.toThrow("Wait");
    expect(store.save).toHaveBeenCalledOnce();
    doc.apply({ ...doc.plan, name: "Newer" });
    response.release(saved(store.save.mock.calls[0][0]));
    expect(await save).toContain("newer");
    expect(session.busy).toBe(false);
    expect(session.source).toMatchObject({ origin: "draft", base: { id, storeId, draftRevision: 5 } });
    expect(doc.dirty).toBe(true);
    doc.undo();
    expect(doc.dirty).toBe(false);
    expect(doc.plan.name).toBe("Sent");
    doc.redo();
    await session.save(storeId);
    expect(store.save.mock.calls[1][0].expectedDraftRevision).toBe(5);
    expect(doc.dirty).toBe(false);
  });

  it.each(["file", "new"] as const)("does not adopt overwrite authority for a %s sharing a draft ID", async origin => {
    const { session, store } = setup();
    await session.open(id, storeId);
    const doc = StudioDocument.unsaved(plan);
    session.local(doc, origin);
    store.save.mockRejectedValueOnce(new Error("Conflict"));
    await expect(session.save(storeId)).rejects.toThrow("Conflict");
    expect(store.save.mock.calls[0][0].expectedDraftRevision).toBe(0);
    expect(session.source?.doc).toBe(doc);
    expect(doc.dirty).toBe(true);
    expect(() => session.save(storeId, { id, name: "Wrong" })).toThrow("new plan ID");
    await session.save(storeId, { id: "new-id", name: "Studio copy" });
    expect(store.save.mock.calls[1][0].expectedDraftRevision).toBe(0);
    expect(session.source?.doc.plan).toMatchObject({ id: "new-id", name: "Studio copy" });
    expect(session.source?.doc.dirty).toBe(false);
    expect(session.source?.base?.draftRevision).toBe(1);
  });

  it("saves a versioned entrance without silently converting grid-only obstacles", async () => {
    const { session, store } = setup();
    const legacy = buildDefaultBuilding();
    const doc = new StudioDocument(legacy);
    session.local(doc, "file");
    await session.save(storeId);
    expect(store.save.mock.calls[0][0].building).toMatchObject({ schemaVersion: 1, entryFloorId: "floor-2" });
    expect(JSON.parse(doc.export())).toStrictEqual(legacy);
    legacy.floors[0].solid[0][0] = !legacy.floors[0].solid[0][0];
    const review = new StudioDocument(legacy);
    session.local(review, "file");
    expect(() => session.save(storeId)).toThrow("collision");
    expect(store.save).toHaveBeenCalledOnce();
    review.convertCollision();
    await session.save(storeId);
    expect(store.save).toHaveBeenCalledTimes(2);
  });

  it("requires matching plan, contents and next revision before marking anything saved", async () => {
    const { session, store } = setup();
    await session.open(id, storeId);
    const doc = session.source!.doc;
    doc.apply({ ...plan, name: "Changed" });
    for (const response of [
      { building: { ...doc.plan, id: "other" }, draftRevision: 5 },
      { building: doc.plan, draftRevision: 6 },
      { building: plan, draftRevision: 5 },
    ]) {
      store.save.mockResolvedValueOnce({ ...response, storeId });
      await expect(session.save(storeId)).rejects.toThrow("verify");
      expect(session.source?.base?.draftRevision).toBe(4);
      expect(doc.dirty).toBe(true);
    }
    store.draft.mockResolvedValueOnce({ ...initial, draftRevision: 0 });
    await expect(session.open(id, storeId)).rejects.toThrow("verify");
    expect(session.source?.doc).toBe(doc);
  });

  it("keeps later edits when an open, save as, or restore completes late", async () => {
    const { session } = setup();
    await session.open(id, storeId);
    const doc = session.source!.doc;
    const open = session.open(id, storeId);
    doc.apply({ ...plan, name: "Later" });
    await expect(open).rejects.toThrow("changed");
    const copy = session.save(storeId, { id: "second", name: "Copy" });
    doc.apply({ ...plan, name: "Even later" });
    expect(await copy).toContain("original");
    const restore = session.restore(publication, storeId);
    doc.apply({ ...plan, name: "Latest" });
    await expect(restore).rejects.toThrow("Restored on the server");
    expect(session.source?.doc).toBe(doc);
    expect(doc.plan.name).toBe("Latest");
    expect(doc.dirty).toBe(true);
    expect(session.source?.base?.draftRevision).toBe(4);
  });

  it("restores a particular publication into the opened draft with its own revision", async () => {
    const { session, store } = setup();
    expect(() => session.restore(publication, storeId)).toThrow("Open");
    await session.open(id, storeId);
    expect(() => session.restore({ ...publication, id: "other" }, storeId)).toThrow("Open");
    await session.restore(publication, storeId);
    expect(store.restore.mock.calls[0][0]).toEqual({ id, storeId, revision: 7, expectedDraftRevision: 4 });
    expect(session.source?.doc.plan.name).toBe("Published version");
    expect(session.source?.base?.draftRevision).toBe(5);
    expect(session.source?.doc.dirty).toBe(false);
  });

  it("retains the source revision even when the active revision or server changes", async () => {
    const { session, store } = setup();
    const active = { ...initial, ...publication, storageMode: "memory" as const };
    const doc = session.live(active);
    doc.apply({ ...plan, name: "Edited" });
    expect(() => session.save(otherStore)).toThrow("storage changed");
    expect(() => session.restore(publication, otherStore)).toThrow("storage changed");
    expect(store.save).not.toHaveBeenCalled();
    expect(store.restore).not.toHaveBeenCalled();
    await session.save(storeId);
    expect(store.save.mock.calls[0][0]).toMatchObject({ expectedDraftRevision: 2, storeId });
    expect(session.source?.base).toEqual({ id, storeId, draftRevision: 3 });
    expect(() => session.live({ ...active, storeId: "" })).toThrow("verify");
    expect(() => session.live({ ...active, id: "not the document ID" })).toThrow("verify");
    expect(() => session.live({ ...active, draftRevision: 0 })).toThrow("verify");
    doc.apply({ ...doc.plan, id: "changed-plan" });
    expect(() => session.save(storeId)).toThrow("storage changed");
    expect(store.save).toHaveBeenCalledOnce();
  });

  it("requires a matching receipt, allows an explicit fresh copy and rejects a foreign draft", async () => {
    const { session, store } = setup();
    await session.open(id, storeId);
    const doc = session.source!.doc;
    doc.apply({ ...doc.plan, name: "Edited" });
    store.save.mockResolvedValueOnce({ storeId: otherStore, building: doc.plan, draftRevision: 5 });
    await expect(session.save(storeId)).rejects.toThrow("verify");
    expect(doc.dirty).toBe(true);
    await expect(session.open(id, otherStore)).rejects.toThrow("verify");
    expect(session.source?.base?.storeId).toBe(storeId);
    await session.save(otherStore, { id: "copy", name: "For review" });
    expect(store.save.mock.calls[1][0]).toMatchObject({ storeId: otherStore, expectedDraftRevision: 0 });
    expect(session.source?.base).toEqual({ id: "copy", storeId: otherStore, draftRevision: 1 });
  });

  it("cannot replace the newer authorized load with a late previous response", async () => {
    const { session, store } = setup();
    const delayed = pending<StudioDraft>();
    store.draft.mockReturnValueOnce(delayed.promise);
    const old = session.open(id, storeId);
    session.cancel();
    store.draft.mockResolvedValueOnce({ ...initial, storeId: otherStore, building: { ...plan, name: "B" } });
    await session.open(id, otherStore);
    delayed.release(initial);
    expect(await old).toBeNull();
    expect(session.source?.doc.plan.name).toBe("B");
    expect(session.source?.base?.storeId).toBe(otherStore);
  });

  it("ignores a canceled write even if its receipt arrives during the next read", async () => {
    const { session, store } = setup();
    await session.open(id, storeId);
    const original = session.source!.doc;
    original.apply({ ...plan, name: "Pending" });
    const save = session.save(storeId);
    const local = StudioDocument.unsaved({ ...plan, name: "New" });
    session.local(local, "new");
    expect(store.save.mock.calls[0][1].aborted).toBe(true);
    const response = pending<StudioDraft>();
    store.draft.mockReturnValueOnce(response.promise);
    const load = session.open(id, storeId);
    expect(await save).toBeNull();
    expect(original.dirty).toBe(true);
    expect(session.busy).toBe(true);
    session.cancel();
    response.release(initial);
    expect(await load).toBeNull();
    expect(session.source?.doc).toBe(local);
    expect(session.source?.base?.draftRevision).toBeUndefined();
  });
});
