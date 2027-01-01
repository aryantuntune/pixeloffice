import { describe, expect, it, vi } from "vitest";
import type { MapDownloadResult } from "./map-download";
import { StudioSession, type StudioRoom } from "./session";

const launcher = () => ({
  open: vi.fn(), close: vi.fn(), setAvailable: vi.fn(), refreshArtwork: vi.fn(),
  exportCopy: vi.fn<() => MapDownloadResult>(() => "requested"), destroy: vi.fn(), dirty: true, isOpen: true,
});

describe("Map Studio access", () => {
  it("changes the draft admission independently of a retained editor", () => {
    const studio = new StudioSession(), connection = {};
    let room!: { readonly current?: { storeId?: string; draftStoreId?: string } };
    studio.welcome(connection, "one", true, undefined, "draft-a")(r => { room = r; return launcher(); });
    const grant = room.current;
    expect(grant?.draftStoreId).toBe("draft-a");
    const entry = studio.current!;
    studio.welcome(connection, "one", true, undefined, "draft-b")(launcher);
    expect(room.current).not.toBe(grant);
    expect(room.current?.draftStoreId).toBe("draft-b");
    expect(studio.current).toBe(entry);
    studio.welcome(connection, "one", true, "publisher")(launcher);
    expect(room.current).toEqual({ storeId: "publisher" });
  });

  it("binds only a completed welcome and keeps an old launcher separate from a new owner", () => {
    const studio = new StudioSession(), connection = {};
    let room!: { readonly current?: { storeId?: string } };
    const first = studio.welcome(connection, "one", true, "first");
    first(admission => { room = admission; return launcher(); });
    const entry = studio.current!;
    const grant = room.current!;
    expect(grant.storeId).toBe("first");
    const stale = studio.welcome(connection, "one", true, "ignored");
    expect(room.current).toBeUndefined();
    const latest = studio.welcome(connection, "one", true, "second");
    stale(launcher);
    expect(room.current).toBeUndefined();
    latest(launcher);
    expect(room.current).toEqual({ storeId: "second" });
    expect(studio.current).toBe(entry);
    expect(entry.destroy).not.toHaveBeenCalled();
    studio.suspend();
    expect(room.current).toBeUndefined();
    studio.welcome(connection, "two", true, "third")(launcher);
    expect(room.current).toBeUndefined();
    expect(entry.destroy).toHaveBeenCalledOnce();
  });

  it.each([false, undefined])("requires an affirmative grant, received %s", allowed => {
    const studio = new StudioSession(), connection = {}, create = vi.fn(launcher);
    studio.welcome(connection, "one", allowed)(create);
    expect(create).not.toHaveBeenCalled();
    studio.welcome(connection, "one", true)(create);
    const previous = studio.current!;
    studio.suspend();
    studio.welcome(connection, "one", allowed)(create);
    expect(previous.destroy).toHaveBeenCalledOnce();
    expect(previous.exportCopy).not.toHaveBeenCalled();
    expect(studio.current).toBeUndefined();
    expect(create).toHaveBeenCalledOnce();
  });

  it.each([null, "account"])("resumes only the same authorized connection and account (%s)", account => {
    const studio = new StudioSession(), connection = {}, create = vi.fn(launcher);
    studio.welcome(connection, account, true)(create);
    const saved = studio.current!;
    studio.suspend();
    expect(saved.setAvailable).toHaveBeenCalledWith(false);
    studio.welcome(connection, account, true)(create);
    expect(saved.setAvailable).toHaveBeenLastCalledWith(true);
    expect(saved.refreshArtwork).toHaveBeenCalledOnce();
    expect(saved.destroy).not.toHaveBeenCalled();
    expect(studio.current).toBe(saved);

    studio.welcome(connection, "new-account", true)(create);
    expect(saved.destroy).toHaveBeenCalledOnce();
    const second = studio.current!;
    studio.welcome({}, "new-account", true)(create);
    expect(second.destroy).toHaveBeenCalledOnce();
    const third = studio.current!;
    studio.clear();
    studio.clear();
    expect(third.destroy).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledTimes(3);
  });
  const cases = [
    { name: "revoked", account: "one", grant: false },
    { name: "omitted", account: "one", grant: undefined },
    { name: "changed account", account: "two", grant: true },
    { name: "changed connection", account: "one", grant: true },
    { name: "same owner", account: "one", grant: true },
    { name: "new dev login", account: null, grant: true },
  ];

  it.each(cases)("checks $name before a pending boot can fail or disconnect", async ({ name, account, grant }) => {
    for (const rejectBoot of [false, true]) {
      const studio = new StudioSession(), connection = {}, create = vi.fn(launcher);
      const offer = vi.fn(() => true);
      studio.welcome(connection, account === null ? null : "one", true)(create);
      const old = studio.current!;
      const next = name === "changed connection" || name === "new dev login" ? {} : connection;
      const enable = studio.welcome(next, account, grant);
      const retained = name === "same owner";
      expect(studio.current).toBe(retained ? old : undefined);
      expect(old.setAvailable).toHaveBeenLastCalledWith(false);
      expect(old.destroy).toHaveBeenCalledTimes(retained ? 0 : 1);

      let finish!: () => void;
      const boot = new Promise<void>((resolve, reject) => {
        finish = () => rejectBoot ? reject(new Error("Phaser boot failed")) : resolve();
      }).then(() => enable(create), () => studio.disconnect(offer, vi.fn()));
      if (!rejectBoot) studio.disconnect(offer, vi.fn());
      finish();
      await boot;
      expect(studio.current).toBeUndefined();
      expect(offer).toHaveBeenCalledTimes(retained ? 1 : 0);
      expect(old.exportCopy).toHaveBeenCalledTimes(retained ? 1 : 0);
      expect(old.destroy).toHaveBeenCalledOnce();
      expect(old.setAvailable).not.toHaveBeenCalledWith(true);
      expect(create).toHaveBeenCalledOnce();
    }
  });

  it("ignores a stale renderer even after a new account has completed boot", () => {
    const studio = new StudioSession(), connection = {}, create = vi.fn(launcher);
    const stale = studio.welcome(connection, "one", true);
    const enable = studio.welcome(connection, "two", true);
    expect(studio.current).toBeUndefined();
    enable(create);
    const current = studio.current!;
    stale(create);
    enable(create);
    expect(studio.current).toBe(current);
    expect(current.destroy).not.toHaveBeenCalled();
    expect(current.refreshArtwork).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledOnce();
    const finish = studio.welcome(connection, "two", true);
    studio.suspend();
    finish(create);
    expect(current.setAvailable).toHaveBeenLastCalledWith(false);
    studio.disconnect(() => false, vi.fn());
    expect(current.exportCopy).not.toHaveBeenCalled();
  });
});

describe("terminal Studio exit", () => {
  function setup() {
    const session = new StudioSession(), entry = launcher();
    const offer = vi.fn((_retry: boolean) => true), notice = vi.fn();
    let room!: Readonly<StudioRoom>;
    session.welcome({}, "one", true, "store")(current => { room = current; return entry; });
    const leave = () => session.disconnect(offer, notice);
    return { session, entry, offer, notice, room, leave };
  }

  it.each([
    { name: "clean", dirty: false, take: true, offers: [], exports: 0 },
    { name: "declined", dirty: true, take: false, offers: [false], exports: 0 },
    { name: "accepted", dirty: true, take: true, offers: [false], exports: 1 },
  ])("retires a $name workspace exactly once", ({ dirty, take, offers, exports }) => {
    const { session, entry, room, leave, offer, notice } = setup();
    entry.dirty = dirty;
    offer.mockReturnValue(take);
    leave();
    leave();
    expect(offer.mock.calls.flat()).toEqual(offers);
    expect(entry.exportCopy).toHaveBeenCalledTimes(exports);
    expect(notice).not.toHaveBeenCalled();
    expect(entry.destroy).toHaveBeenCalledOnce();
    expect(room.current).toBeUndefined();
    expect(session.current).toBeUndefined();
  });

  it.each([
    { name: "declined retry", retry: false, result: "requested", message: undefined },
    { name: "requested", retry: true, result: "requested", message: undefined },
    { name: "still failed", retry: true, result: "preparation-failed", message: "preparation-failed" },
    { name: "uncertain retry", retry: true, result: "activation-uncertain", message: "activation-uncertain" },
  ] as const)("limits an explicit retry to a known preparation failure ($name)", ({ retry, result, message }) => {
    const { session, entry, leave, offer, notice } = setup();
    session.suspend();
    entry.exportCopy.mockReturnValueOnce("preparation-failed").mockReturnValue(result);
    offer.mockReturnValueOnce(true).mockReturnValue(retry);
    leave();
    expect(offer.mock.calls).toEqual([[false], [true]]);
    expect(entry.exportCopy).toHaveBeenCalledTimes(retry ? 2 : 1);
    expect(notice.mock.calls).toEqual(message ? [[message]] : []);
    expect(entry.destroy).toHaveBeenCalledOnce();
    expect(session.current).toBeUndefined();
  });

  it.each(["uncertain", "throw"])("never duplicates an ambiguous request (%s)", kind => {
    const { entry, leave, offer, notice } = setup();
    if (kind === "throw") entry.exportCopy.mockImplementation(() => { throw new Error("private document"); });
    else entry.exportCopy.mockReturnValue("activation-uncertain");
    leave();
    expect(entry.exportCopy).toHaveBeenCalledOnce();
    expect(offer).toHaveBeenCalledOnce();
    expect(notice.mock.calls).toEqual([["activation-uncertain"]]);
    expect(entry.destroy).toHaveBeenCalledOnce();
  });

  it.each(["offer", "retry", "notice", "destroy"])("keeps recovery reachable after a thrown %s", where => {
    const { session, entry, leave, offer, notice } = setup();
    const fail = () => { throw new Error("browser exception"); };
    if (where === "offer") offer.mockImplementation(fail);
    if (where === "retry") offer.mockReturnValueOnce(true).mockImplementation(fail);
    if (where === "notice") notice.mockImplementation(fail);
    if (where === "destroy") entry.destroy.mockImplementation(fail);
    entry.exportCopy.mockReturnValue("preparation-failed");
    expect(leave).not.toThrow();
    expect(session.current).toBeUndefined();
    expect(entry.destroy).toHaveBeenCalledOnce();
    expect(entry.exportCopy).toHaveBeenCalledTimes(where === "offer" ? 0 : where === "retry" ? 1 : 2);
    expect(leave).not.toThrow();
    expect(entry.destroy).toHaveBeenCalledOnce();
  });

  it.each(["offer", "request", "retry", "notice", "destroy"])("isolates a replacement installed from %s", where => {
    const { session, entry, room, leave, offer, notice } = setup();
    const replacement = launcher();
    const replace = () => {
      expect(room.current).toBeUndefined();
      expect(session.current).toBeUndefined();
      session.welcome({}, "two", true)(() => replacement);
      return true;
    };
    entry.exportCopy.mockReturnValue("preparation-failed");
    if (where === "offer") offer.mockImplementation(replace);
    if (where === "request") entry.exportCopy.mockImplementation(() => { replace(); return "preparation-failed"; });
    if (where === "retry") offer.mockReturnValueOnce(true).mockImplementation(replace);
    if (where === "notice") notice.mockImplementation(replace);
    if (where === "destroy") entry.destroy.mockImplementation(replace);
    leave();
    expect(session.current).toBe(replacement);
    expect(entry.destroy).toHaveBeenCalledOnce();
    expect(entry.exportCopy).toHaveBeenCalledTimes(where === "offer" ? 0 : ["request", "retry"].includes(where) ? 1 : 2);
    if (where === "request") expect(offer).toHaveBeenCalledOnce();
    expect(replacement.destroy).not.toHaveBeenCalled();
    expect(replacement.exportCopy).not.toHaveBeenCalled();
  });

  it("tolerates reentrant retirement and preserves a pending replacement", () => {
    const { session, entry, leave, offer } = setup();
    let complete!: ReturnType<StudioSession["welcome"]>;
    offer.mockImplementationOnce(() => {
      leave();
      complete = session.welcome({}, "next", true);
      return true;
    });
    entry.destroy.mockImplementationOnce(() => expect(session.current).toBeUndefined());
    leave();
    expect(offer).toHaveBeenCalledOnce();
    expect(entry.exportCopy).not.toHaveBeenCalled();
    expect(entry.destroy).toHaveBeenCalledOnce();
    const next = launcher();
    complete(() => next);
    expect(session.current).toBe(next);
  });
});
