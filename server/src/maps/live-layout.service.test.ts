import { describe, expect, it, vi } from "vitest";
import type { BuildingJSON, PublishedLayout, PublishLayout } from "@pixeloffice/shared";
import { CallService } from "../calls/call.service";
import { EventCreationPaused, EventService } from "../events/event.service";
import { ReachableArrivals } from "./arrival.service";
import { VersionedLayouts, type PreparePublication } from "./layout-repository";
import { LayoutStorageError } from "./layout-store";
import type { LiveDependencies } from "./live-dependencies";
import { LiveLayoutService, PublicationBusy, type LiveOffice } from "./live-layout.service";
import { MemoryLayoutStore } from "./memory-layout-store";

const request = {
  id: "office", expectedDraftRevision: 2, expectedActiveRevision: 1, operationId: "publish_2",
};

function signal() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function setup(removeRoom = false) {
  const building: BuildingJSON = {
    id: request.id, name: "Office", schemaVersion: 1, entryFloorId: "entry",
    floors: [{
      id: "entry", name: "Lobby", index: 0, width: 4, height: 4,
      desks: [], furniture: [], areas: [], walls: [], portals: [], anchors: {},
      solid: Array.from({ length: 4 }, () => [false, false, false, false]),
      spawn: { x: 1, y: 1 },
    }],
  };
  const repository = new VersionedLayouts(new MemoryLayoutStore());
  const floor = building.floors[0];
  if (removeRoom) {
    floor.areas.push({ name: "Planning", type: "MEETING_ROOM", x: 2, y: 2, w: 2, h: 2 });
    floor.anchors.Planning = [{ x: 2, y: 3 }];
  }
  const active = await repository.initialize(building);
  if (removeRoom) {
    floor.areas = [];
    floor.anchors = {};
  }
  floor.solid[0][1] = floor.solid[1][0] = true;
  floor.walls.push({ x: 1, y: 0 }, { x: 0, y: 1 }); // (0, 0) is isolated.
  await repository.save({ ...building, name: "Atrium" }, 1);
  const report = vi.fn();
  const events = new EventService();
  const calls = new CallService();
  const service = new LiveLayoutService(
    repository, active, new ReachableArrivals(), () => events.holdDestinations(0), calls, report,
  );
  const publish = repository.publish.bind(repository);
  const log: string[] = [];
  function room(id: string, x?: number, y?: number) {
    const dependencies: LiveDependencies = {
      people: x === undefined ? [] : [{ position: { floorId: "entry", x, y: y ?? 0 } }],
      meetings: [], boards: [], games: [],
    };
    const apply = vi.fn((): undefined => { log.push("apply " + id); });
    const notify = vi.fn(() => { log.push("notify " + id + " " + service.active.revision); });
    const office: LiveOffice = {
      dependencies: vi.fn(() => dependencies),
      stage: vi.fn((_next: PublishedLayout) => ({ apply, notify })),
    };
    const remove = service.register(office);
    return { remove, office, dependencies, apply, notify };
  }
  function delayed(fail?: Error) {
    const started = signal();
    const finish = signal();
    vi.spyOn(repository, "publish").mockImplementationOnce(async (action, prepare) => {
      const result = await publish(action, prepare);
      started.release();
      await finish.wait;
      if (fail) throw fail;
      return result;
    });
    return { started: started.wait, finish: finish.release };
  }
  function lostReply() {
    vi.spyOn(repository, "publish").mockImplementationOnce(async (action, prepare) => {
      await publish(action, prepare);
      throw new LayoutStorageError(true, "disconnect");
    });
  }
  function abort(error: Error) {
    vi.spyOn(repository, "publish").mockImplementationOnce(async (_action, prepare) => {
      prepare({ ...active, name: "Atrium", revision: 2, draftRevision: 2, building });
      throw error;
    });
  }
  return { service, repository, publish, active, events, calls, report, log, room, delayed, lostReply, abort };
}

describe("realtime handoff", () => {
  it.each([[0, 0], [0, 1]])("rejects unreachable or blocked %i,%i in an older room", async (x, y) => {
    const { service, repository, room, log } = await setup();
    const first = room("first", x, y);
    room("last", 3, 3);
    await expect(service.publish(request)).rejects.toMatchObject({ code: "OCCUPIED", floorId: "entry" });
    expect(log).toEqual([]);
    expect(service.paused).toBe(false);
    expect(service.active.revision).toBe(1);
    expect((await repository.reconcile(request)).receipt).toBeNull();
    first.remove();
    expect((await service.publish(request)).applied).toBe(true);
  });

  it("detaches the seed and freezes the complete graph shared between rooms and active reads", async () => {
    const { service, active, room, repository } = await setup();
    active.building.floors[0].solid[2][3] = true;
    expect(service.active.building.floors[0].solid[2][3]).toBe(false);
    expect(() => { service.active.building.floors[0].solid[2][3] = true; }).toThrow();
    expect(() => { service.active.name = "changed"; }).toThrow();
    const first = room("first", 3, 2), second = room("second", 3, 2);
    vi.mocked(first.office.stage).mockImplementationOnce(next => {
      expect(() => { next.building.floors[0].solid[2][3] = true; }).toThrow();
      expect(() => { next.building.floors[0].walls.pop(); }).toThrow();
      return first;
    });
    vi.mocked(second.office.stage).mockImplementationOnce(next => {
      expect(next.building.floors[0].solid[2][3]).toBe(false);
      return second;
    });
    await service.publish(request);
    expect(service.active).toStrictEqual((await repository.reconcile(request)).active);
    expect(service.active.building.floors[0].solid[2][3]).toBe(false);
    expect(Object.isFrozen(service.active.building.floors[0].walls[0])).toBe(true);
  });

  it("protects room calls independently of people, meeting slots and participant positions", async () => {
    const { service, calls, room } = await setup(true);
    room("hall", 3, 1);
    room("other", 1, 3);
    const start = calls.startRoomCall("first", "entry\u0000Planning", "audio", ["first", "second"]);
    const callId = start.updated[0];
    calls.answer("second", callId, "accept");
    expect(calls.sharesCall("first", "second")).toBe(true);
    expect(calls.roomDestinations()).toEqual([{ floorId: "entry", areaName: "Planning" }]);
    await expect(service.publish(request)).rejects.toMatchObject({
      reason: "CALL", areaName: "Planning", floorId: "entry",
    });
    expect(service.paused).toBe(false);
    expect(calls.sharesCall("first", "second")).toBe(true);
    calls.leave("second", callId);
    expect(calls.roomDestinations()).toEqual([]);
    expect((await service.publish(request)).applied).toBe(true);
  });

  it("checks the reserved home point independently of the person's current position", async () => {
    const { service, room } = await setup();
    const { dependencies } = room("away");
    dependencies.people = [{
      position: { floorId: "entry", x: 3, y: 2 }, home: { floorId: "entry", x: 1, y: 0 },
    }];
    await expect(service.publish(request)).rejects.toMatchObject({ code: "OCCUPIED" });
  });

  it("checks late movement before preparation and serializes writers without freezing a SQL wait", async () => {
    const { service, repository, publish, room } = await setup();
    const { dependencies } = room("older", 3, 2);
    const permit = signal();
    vi.spyOn(repository, "publish").mockImplementationOnce(async (action: PublishLayout, prepare: PreparePublication) => {
      await permit.wait;
      return publish(action, prepare);
    });
    const writing = service.publish(request);
    expect(service.state).toBe("publishing");
    expect(service.paused).toBe(false);
    await expect(service.publish(request)).rejects.toBeInstanceOf(PublicationBusy);
    dependencies.people[0].position.x = 0;
    dependencies.people[0].position.y = 0;
    permit.release();
    await expect(writing).rejects.toMatchObject({ code: "OCCUPIED" });
    expect(service.state).toBe("ready");
  });

  it("holds the old snapshot through the decision, includes new empty rooms and skips disposed rooms", async () => {
    const { service, log, room, delayed } = await setup();
    room("one", 2, 2);
    const leaving = room("two");
    const tx = delayed();
    const result = service.publish(request);
    await tx.started;
    expect(service.paused).toBe(true);
    expect(service.active.name).toBe("Office");
    expect(log).toEqual([]);
    expect(() => room("late", 3, 2)).toThrow(PublicationBusy);
    leaving.remove();
    leaving.remove();
    room("created");
    await service.recover(); // cannot race an outstanding decision
    expect(service.paused).toBe(true);
    tx.finish();
    expect((await result).receipt.revision).toBe(2);
    expect(log).toEqual(["apply one", "apply created", "notify one 2", "notify created 2"]);
    expect(service.active.name).toBe("Atrium");
    expect(service.state).toBe("ready");
  });

  it("does not run preflight or notify again for a receipt replay", async () => {
    const { service, room } = await setup();
    const { office, notify } = room("one");
    const result = await service.publish(request);
    expect(result.applied).toBe(true);
    expect(office.dependencies).toHaveBeenCalledTimes(1);
    expect(office.stage).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await service.publish(request)).toEqual({ receipt: result.receipt, applied: false });
    expect(office.dependencies).toHaveBeenCalledTimes(1);
    expect(office.stage).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("discards staged installs on failure before a durable write", async () => {
    const { service, room, abort, log } = await setup();
    room("one");
    abort(new LayoutStorageError(false, "query"));
    await expect(service.publish(request)).rejects.toMatchObject({ uncertain: false });
    expect(service.paused).toBe(false);
    expect(service.active.revision).toBe(1);
    expect(log).toEqual([]);
    await service.publish(request);
    expect(log).toEqual(["apply one", "notify one 2"]);
  });

  it("never commits when another room cannot stage its resources", async () => {
    const { service, room, repository, log } = await setup();
    room("first");
    const second = room("last");
    vi.mocked(second.office.stage).mockImplementationOnce(() => { throw new Error("unavailable"); });
    await expect(service.publish(request)).rejects.toThrow("unavailable");
    expect(service.paused).toBe(false);
    expect(log).toEqual([]);
    expect((await repository.reconcile(request)).receipt).toBeNull();
  });

  it("reconciles a lost response and returns its original receipt once", async () => {
    const { service, room, lostReply, repository } = await setup();
    const { notify } = room("one");
    lostReply();
    const result = await service.publish(request);
    expect(result.applied).toBe(true);
    expect(result.receipt).toEqual((await repository.reconcile(request)).receipt);
    expect(service.active.revision).toBe(2);
    expect(service.paused).toBe(false);
    expect((await service.publish(request)).applied).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("resumes the previous layout only after an ordered read proves rollback", async () => {
    const { service, room, abort, log, repository, events } = await setup();
    room("one");
    abort(new LayoutStorageError(true, "timeout"));
    const read = repository.reconcile.bind(repository);
    const reading = signal(), permit = signal();
    const probe = vi.spyOn(repository, "reconcile").mockImplementationOnce(async action => {
      reading.release();
      await permit.wait;
      return read(action);
    });
    const writing = service.publish(request);
    await reading.wait;
    expect(service.paused).toBe(true);
    expect(() => events.createEvent("TEA_BREAK", "Tea", 2, 100)).toThrow(EventCreationPaused);
    expect(probe).toHaveBeenCalledWith(request);
    permit.release();
    await expect(writing).rejects.toMatchObject({ uncertain: false, reason: "timeout" });
    expect(() => events.createEvent("TEA_BREAK", "Tea", 2, 100)).not.toThrow();
    expect(service.paused).toBe(false);
    expect(service.active.revision).toBe(1);
    expect(log).toEqual([]);
  });

  it("stays paused across failed or inconsistent reads and coalesces simultaneous recovery", async () => {
    const { service, repository, lostReply, room, log } = await setup();
    room("initial");
    lostReply();
    const reads = vi.spyOn(repository, "reconcile")
      .mockRejectedValueOnce(new LayoutStorageError())
      .mockResolvedValueOnce({ receipt: null, active: { ...service.active, revision: 8 } });
    await expect(service.publish(request)).rejects.toMatchObject({ uncertain: true });
    expect(service.state).toBe("recovering");
    room("new");
    await expect(service.recover()).rejects.toMatchObject({ uncertain: true });
    expect(service.paused).toBe(true);
    expect(service.active.revision).toBe(1);
    expect(log).toEqual([]);
    await Promise.all([service.recover(), service.recover(), service.recover()]);
    expect(reads).toHaveBeenCalledTimes(3);
    expect(service.state).toBe("ready");
    expect(log).toEqual(["apply initial", "apply new", "notify initial 2", "notify new 2"]);
  });

  it("does not equate matching revision labels with identical recovered geometry", async () => {
    const { service, repository, room, lostReply } = await setup();
    const first = room("one", 3, 2);
    lostReply();
    const read = repository.reconcile.bind(repository);
    vi.spyOn(repository, "reconcile").mockImplementationOnce(async action => {
      const result = await read(action);
      result.active.building.floors[0].solid[2][3] = true;
      return result;
    });
    await expect(service.publish(request)).rejects.toMatchObject({ uncertain: true });
    expect(first.apply).not.toHaveBeenCalled();
    expect(service.paused).toBe(true);
    await service.recover();
    expect(service.active.revision).toBe(2);
    expect(first.notify).toHaveBeenCalledTimes(1);
  });

  it("repairs on explicit retry as well as periodic recovery", async () => {
    const { service, repository, room, lostReply } = await setup();
    const { notify } = room("one");
    lostReply();
    vi.spyOn(repository, "reconcile").mockRejectedValueOnce(new LayoutStorageError());
    await expect(service.publish(request)).rejects.toMatchObject({ uncertain: true });
    const retry = await service.publish(request);
    expect(retry.applied).toBe(false);
    expect(retry.receipt.revision).toBe(2);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("keeps the barrier if an assignment fails and retries before notifying anyone", async () => {
    const { service, room, log } = await setup();
    room("first");
    const second = room("last");
    second.apply.mockImplementationOnce(() => { throw new Error("broken adapter"); });
    await expect(service.publish(request)).rejects.toMatchObject({ uncertain: true });
    expect(service.paused).toBe(true);
    expect(log).toEqual(["apply first"]);
    await service.recover();
    expect(second.apply).toHaveBeenCalledTimes(2);
    expect(log).toEqual(["apply first", "apply first", "apply last", "notify first 2", "notify last 2"]);
    expect(service.paused).toBe(false);
  });

  it.each(["acknowledged", "reconciled"])("retries a partially installed %s commit without accepting rollback", async kind => {
    const { service, repository, room, lostReply, report } = await setup();
    const first = room("first"), last = room("last");
    const initial = service.active;
    if (kind === "reconciled") lostReply();
    last.apply.mockImplementationOnce(() => { throw new Error("partial"); });
    await expect(service.publish(request)).rejects.toMatchObject({ uncertain: true });
    expect(service.paused).toBe(true);
    expect(first.notify).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith("layout-recovery");
    // A stale read must never undo a commit already proven by acknowledgement
    // or receipt. Repair here is entirely local, even with storage unavailable.
    const stale = vi.spyOn(repository, "reconcile").mockResolvedValue({ receipt: null, active: initial });
    await service.recover();
    expect(stale).not.toHaveBeenCalled();
    expect(first.apply).toHaveBeenCalledTimes(2);
    expect(last.apply).toHaveBeenCalledTimes(2);
    expect(first.notify).toHaveBeenCalledTimes(1);
    expect(last.notify).toHaveBeenCalledTimes(1);
    expect(service.active.revision).toBe(2);
    expect(service.paused).toBe(false);
  });

  it("isolates asynchronous notification and diagnostic failures from later rooms", async () => {
    const { service, room, report } = await setup();
    const finish = signal();
    const first = room("first"), last = room("last");
    first.notify.mockImplementationOnce(async () => {
      await finish.wait;
      throw new Error("socket closed");
    });
    report.mockRejectedValueOnce(new Error("log sink closed"));
    await service.publish(request);
    expect(last.notify).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
    finish.release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(report).toHaveBeenCalledWith("layout-notification");
    expect(service.state).toBe("ready");
  });

  it("blocks new events and joins while allowing leave and expiry during a delayed decision", async () => {
    const { service, events, delayed } = await setup();
    const current = events.createEvent("COFFEE_BREAK", "Coffee", 1, 0);
    events.join(current.id, "existing", 0);
    const tx = delayed();
    const result = service.publish(request);
    await tx.started;
    expect(() => events.createEvent("TEA_BREAK", "Tea", 1, 1)).toThrow(EventCreationPaused);
    expect(events.previewJoin(current.id, "late", 1)).toBeNull();
    expect(events.join(current.id, "late", 1)).toBeNull();
    expect(events.leave(current.id, "existing")?.participantIds).toEqual([]);
    events.tick(current.endTime);
    expect(events.getEvent(current.id)).toBeNull();
    tx.finish();
    await result;
    const next = events.createEvent("TEA_BREAK", "Tea", 1, current.endTime);
    expect(events.join(next.id, "late", next.startTime)).not.toBeNull();
  });

  it("retains the event hold through failed reconciliation even if diagnostics throw", async () => {
    const { service, events, lostReply, report, repository } = await setup();
    lostReply();
    report.mockImplementation(() => { throw new Error("sink offline"); });
    vi.spyOn(repository, "reconcile").mockRejectedValueOnce(new LayoutStorageError());
    await expect(service.publish(request)).rejects.toMatchObject({ uncertain: true });
    expect(() => events.createEvent("TEA_BREAK", "Tea", 2, 100)).toThrow(EventCreationPaused);
    await service.recover();
    expect(() => events.createEvent("TEA_BREAK", "Tea", 2, 100)).not.toThrow();
  });

  it("never rolls a commit back or deprives later rooms of an update on a notification error", async () => {
    const { service, room, report } = await setup();
    report.mockImplementation(() => { throw new Error("sink offline"); });
    room("first").notify.mockImplementationOnce(() => { throw new Error("disconnected"); });
    const second = room("last");
    expect((await service.publish(request)).applied).toBe(true);
    expect(second.notify).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith("layout-notification");
    expect(service.paused).toBe(false);
  });
});

describe("layout process lifetime", () => {
  it("backs off receipt reads, never republishes and releases the barrier once", async () => {
    vi.useFakeTimers();
    try {
      const { service, repository, room, lostReply } = await setup();
      const first = room("first");
      lostReply();
      const reads = vi.spyOn(repository, "reconcile");
      const read = repository.reconcile.bind(repository);
      for (let i = 0; i < 7; i++) reads.mockRejectedValueOnce(new LayoutStorageError());
      await expect(service.publish(request)).rejects.toMatchObject({ uncertain: true });
      expect(service.ready).toBe(false);
      for (const [i, delay] of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(reads).toHaveBeenCalledTimes(i + 1);
        expect(service.paused).toBe(true);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(reads).toHaveBeenCalledTimes(8);
      expect(service.ready).toBe(true);
      expect(service.active.revision).toBe(2);
      expect(first.notify).toHaveBeenCalledOnce();
      expect(repository.publish).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect((await read(request)).active.revision).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it("cancels scheduled retries, keeps a pending token on an unresolved commit and does no new I/O", async () => {
    vi.useFakeTimers();
    try {
      const { service, repository, lostReply } = await setup();
      lostReply();
      const reads = vi.spyOn(repository, "reconcile").mockRejectedValue(new LayoutStorageError());
      await expect(service.publish(request)).rejects.toMatchObject({ uncertain: true });
      const release = vi.spyOn(repository, "releaseProcess");
      await service.beginDrain();
      expect(service.admitting).toBe(false);
      await service.recover();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(reads).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      await expect(service.releaseAfterDrain()).rejects.toBeInstanceOf(LayoutStorageError);
      expect(release).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("awaits an in-flight receipt read without re-enabling admissions after it completes", async () => {
    const { service, repository, room, lostReply } = await setup();
    const one = room("one");
    lostReply();
    const read = repository.reconcile.bind(repository);
    const entered = signal(), done = signal();
    vi.spyOn(repository, "reconcile")
      .mockRejectedValueOnce(new LayoutStorageError())
      .mockImplementationOnce(async action => {
        entered.release();
        await done.wait;
        return read(action);
      });
    await expect(service.publish(request)).rejects.toMatchObject({ uncertain: true });
    const reading = service.recover();
    await entered.wait;
    let drained = false;
    const stopping = service.beginDrain().then(() => { drained = true; });
    expect(service.admitting).toBe(false);
    expect(() => room("late")).toThrow(LayoutStorageError);
    await expect(service.publish(request)).rejects.toBeInstanceOf(LayoutStorageError);
    expect(drained).toBe(false);
    done.release();
    await Promise.all([reading, stopping]);
    expect(drained).toBe(true);
    expect(service.paused).toBe(false);
    expect(service.ready).toBe(false);
    expect(service.admitting).toBe(false);
    expect(one.notify).toHaveBeenCalledOnce();
    await expect(service.releaseAfterDrain()).rejects.toBeInstanceOf(LayoutStorageError);
    one.remove();
    await service.releaseAfterDrain();
  });

  it("waits for the last acknowledged publication and requires explicit room disposal", async () => {
    const { service, room, delayed } = await setup();
    const member = room("member");
    const pending = delayed();
    const writing = service.publish(request);
    await pending.started;
    let done = false;
    const drain = service.beginDrain().then(() => { done = true; });
    await expect(service.releaseAfterDrain()).rejects.toBeInstanceOf(LayoutStorageError);
    expect(done).toBe(false);
    pending.finish();
    await Promise.all([writing, drain]);
    expect(member.notify).toHaveBeenCalledOnce();
    await expect(service.releaseAfterDrain()).rejects.toBeInstanceOf(LayoutStorageError);
    member.remove();
    await service.releaseAfterDrain();
    expect(service.admitting).toBe(false);
  });
});
