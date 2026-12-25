import { describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, type LayoutDraft, type SaveLayoutDraft } from "@pixeloffice/shared";
import { StudioDocument } from "./document";
import { DraftSession, type DraftStore } from "./drafts";
import { blankOffice } from "./floor-edits";

const id = " Team & office / ?? · 東京 ";
const plan = blankOffice(id, "Atrium", { name: "Ground", width: 8, height: 8 });
const initial = { building: plan, draftRevision: 4 };
const publication = { ...plan, revision: 7, draftRevision: 2 };
const saved = (request: SaveLayoutDraft) => ({
  building: request.building, draftRevision: request.expectedDraftRevision + 1,
});

function pending<T>() {
  let release!: (data: T) => void;
  const promise = new Promise<T>(res => { release = res; });
  return { release, promise };
}

function setup() {
  const store = {
    overview: vi.fn<DraftStore["overview"]>(),
    draft: vi.fn<DraftStore["draft"]>().mockResolvedValue(initial),
    history: vi.fn<DraftStore["history"]>(),
    save: vi.fn<DraftStore["save"]>().mockImplementation(async data => saved(data)),
    restore: vi.fn<DraftStore["restore"]>().mockResolvedValue({
      building: { ...plan, name: "Published version" }, draftRevision: 5,
    }),
  };
  const session = new DraftSession(store);
  return { session, store };
}

describe("Studio draft sessions", () => {
  it("advances only the exact submitted snapshot and retains newer edits and undo", async () => {
    const { session, store } = setup();
    const response = pending<LayoutDraft>();
    store.save.mockReturnValueOnce(response.promise);
    await session.open(id);
    const doc = session.source!.doc;
    doc.apply({ ...doc.plan, name: "Sent" });
    const save = session.save();
    expect(session.busy).toBe(true);
    expect(store.save.mock.calls[0][0].expectedDraftRevision).toBe(4);
    await expect(session.save()).rejects.toThrow("Wait");
    expect(store.save).toHaveBeenCalledOnce();
    doc.apply({ ...doc.plan, name: "Newer" });
    response.release(saved(store.save.mock.calls[0][0]));
    expect(await save).toContain("newer");
    expect(session.busy).toBe(false);
    expect(session.source).toMatchObject({ origin: "draft", draftRevision: 5 });
    expect(doc.dirty).toBe(true);
    doc.undo();
    expect(doc.dirty).toBe(false);
    expect(doc.plan.name).toBe("Sent");
    doc.redo();
    await session.save();
    expect(store.save.mock.calls[1][0].expectedDraftRevision).toBe(5);
    expect(doc.dirty).toBe(false);
  });

  it.each(["file", "new"] as const)("does not adopt overwrite authority for a %s sharing a draft ID", async origin => {
    const { session, store } = setup();
    await session.open(id);
    const doc = StudioDocument.unsaved(plan);
    session.local(doc, origin);
    store.save.mockRejectedValueOnce(new Error("Conflict"));
    await expect(session.save()).rejects.toThrow("Conflict");
    expect(store.save.mock.calls[0][0].expectedDraftRevision).toBe(0);
    expect(session.source?.doc).toBe(doc);
    expect(doc.dirty).toBe(true);
    expect(() => session.save({ id, name: "Wrong" })).toThrow("new plan ID");
    await session.save({ id: "new-id", name: "Studio copy" });
    expect(store.save.mock.calls[1][0].expectedDraftRevision).toBe(0);
    expect(session.source?.doc.plan).toMatchObject({ id: "new-id", name: "Studio copy" });
    expect(session.source?.doc.dirty).toBe(false);
    expect(session.source?.draftRevision).toBe(1);
  });

  it("saves a versioned entrance without silently converting grid-only obstacles", async () => {
    const { session, store } = setup();
    const legacy = buildDefaultBuilding();
    const doc = new StudioDocument(legacy);
    session.local(doc, "file");
    await session.save();
    expect(store.save.mock.calls[0][0].building).toMatchObject({ schemaVersion: 1, entryFloorId: "floor-2" });
    expect(JSON.parse(doc.export())).toStrictEqual(legacy);
    legacy.floors[0].solid[0][0] = !legacy.floors[0].solid[0][0];
    const review = new StudioDocument(legacy);
    session.local(review, "file");
    expect(() => session.save()).toThrow("collision");
    expect(store.save).toHaveBeenCalledOnce();
    review.convertCollision();
    await session.save();
    expect(store.save).toHaveBeenCalledTimes(2);
  });

  it("requires matching plan, contents and next revision before marking anything saved", async () => {
    const { session, store } = setup();
    await session.open(id);
    const doc = session.source!.doc;
    doc.apply({ ...plan, name: "Changed" });
    for (const response of [
      { building: { ...doc.plan, id: "other" }, draftRevision: 5 },
      { building: doc.plan, draftRevision: 6 },
      { building: plan, draftRevision: 5 },
    ]) {
      store.save.mockResolvedValueOnce(response);
      await expect(session.save()).rejects.toThrow("verify");
      expect(session.source?.draftRevision).toBe(4);
      expect(doc.dirty).toBe(true);
    }
    store.draft.mockResolvedValueOnce({ ...initial, draftRevision: 0 });
    await expect(session.open(id)).rejects.toThrow("verify");
    expect(session.source?.doc).toBe(doc);
  });

  it("keeps later edits when an open, save as, or restore completes late", async () => {
    const { session } = setup();
    await session.open(id);
    const doc = session.source!.doc;
    const open = session.open(id);
    doc.apply({ ...plan, name: "Later" });
    await expect(open).rejects.toThrow("changed");
    const copy = session.save({ id: "second", name: "Copy" });
    doc.apply({ ...plan, name: "Even later" });
    expect(await copy).toContain("original");
    const restore = session.restore(publication);
    doc.apply({ ...plan, name: "Latest" });
    await expect(restore).rejects.toThrow("Restored on the server");
    expect(session.source?.doc).toBe(doc);
    expect(doc.plan.name).toBe("Latest");
    expect(doc.dirty).toBe(true);
    expect(session.source?.draftRevision).toBe(4);
  });

  it("restores a particular publication into the opened draft with its own revision", async () => {
    const { session, store } = setup();
    expect(() => session.restore(publication)).toThrow("Open");
    await session.open(id);
    expect(() => session.restore({ ...publication, id: "other" })).toThrow("Open");
    await session.restore(publication);
    expect(store.restore.mock.calls[0][0]).toEqual({ id, revision: 7, expectedDraftRevision: 4 });
    expect(session.source?.doc.plan.name).toBe("Published version");
    expect(session.source?.draftRevision).toBe(5);
    expect(session.source?.doc.dirty).toBe(false);
  });

  it("ignores a canceled write even if its receipt arrives during the next read", async () => {
    const { session, store } = setup();
    await session.open(id);
    const original = session.source!.doc;
    original.apply({ ...plan, name: "Pending" });
    const save = session.save();
    const local = StudioDocument.unsaved({ ...plan, name: "New" });
    session.local(local, "new");
    expect(store.save.mock.calls[0][1].aborted).toBe(true);
    const response = pending<LayoutDraft>();
    store.draft.mockReturnValueOnce(response.promise);
    const load = session.open(id);
    expect(await save).toBeNull();
    expect(original.dirty).toBe(true);
    expect(session.busy).toBe(true);
    session.cancel();
    response.release(initial);
    expect(await load).toBeNull();
    expect(session.source?.doc).toBe(local);
    expect(session.source?.draftRevision).toBeUndefined();
  });
});
