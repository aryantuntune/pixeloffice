import { describe, expect, it, vi } from "vitest";
import { StudioSession } from "./session";

const launcher = () => ({
  open: vi.fn(), close: vi.fn(), setAvailable: vi.fn(), refreshArtwork: vi.fn(),
  exportCopy: vi.fn(), destroy: vi.fn(), dirty: true, isOpen: true,
});

describe("Map Studio access", () => {
  it.each([false, undefined])("requires an affirmative grant, received %s", allowed => {
    const studio = new StudioSession(), connection = {}, create = vi.fn(launcher);
    studio.welcome(connection, "one", allowed, create);
    expect(create).not.toHaveBeenCalled();
    studio.welcome(connection, "one", true, create);
    const previous = studio.current!;
    studio.suspend();
    studio.welcome(connection, "one", allowed, create);
    expect(previous.destroy).toHaveBeenCalledOnce();
    expect(previous.exportCopy).not.toHaveBeenCalled();
    expect(studio.current).toBeUndefined();
    expect(create).toHaveBeenCalledOnce();
  });

  it.each([null, "account"])("resumes only the same authorized connection and account (%s)", account => {
    const studio = new StudioSession(), connection = {}, create = vi.fn(launcher);
    studio.welcome(connection, account, true, create);
    const saved = studio.current!;
    studio.suspend();
    expect(saved.setAvailable).toHaveBeenCalledWith(false);
    studio.welcome(connection, account, true, create);
    expect(saved.setAvailable).toHaveBeenLastCalledWith(true);
    expect(saved.refreshArtwork).toHaveBeenCalledOnce();
    expect(saved.destroy).not.toHaveBeenCalled();
    expect(studio.current).toBe(saved);

    studio.welcome(connection, "new-account", true, create);
    expect(saved.destroy).toHaveBeenCalledOnce();
    const second = studio.current!;
    studio.welcome({}, "new-account", true, create);
    expect(second.destroy).toHaveBeenCalledOnce();
    const third = studio.current!;
    studio.clear();
    studio.clear();
    expect(third.destroy).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledTimes(3);
  });
});
