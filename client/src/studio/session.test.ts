import { describe, expect, it, vi } from "vitest";
import { StudioSession } from "./session";

const launcher = () => ({
  open: vi.fn(), close: vi.fn(), setAvailable: vi.fn(), refreshArtwork: vi.fn(),
  exportCopy: vi.fn(), destroy: vi.fn(), dirty: true, isOpen: true,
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
      }).then(() => enable(create), () => studio.disconnect(offer));
      if (!rejectBoot) studio.disconnect(offer);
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
    studio.disconnect(() => false);
    expect(current.exportCopy).not.toHaveBeenCalled();
  });
});
