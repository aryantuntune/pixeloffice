import { describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, PresenceState, type PlayerSnapshot } from "@pixeloffice/shared";
import { Store } from "./ui/state";
import { preparePeerProfile } from "./peer-profile";

function fixture() {
  const building = buildDefaultBuilding();
  const floor = building.floors.find(f => f.index === 2)!;
  const self: PlayerSnapshot = {
    sessionId: "self", userId: "self", name: "Riley", department: "Product", avatarId: "ruby",
    x: 23, y: 16, dir: "down", floorId: floor.id, presence: PresenceState.AVAILABLE, source: "SYSTEM",
  };
  const peer: PlayerSnapshot = { ...self, sessionId: "peer", userId: "other", name: "Ari", x: 21 };
  const store = new Store(self.sessionId);
  store.welcome({ self, players: [peer], events: [], building, meeting: null });
  store.acceptFloor(floor);
  let active = true;
  const open = vi.fn();
  return {
    self, peer, store, floor, open,
    retire: () => { active = false; },
    prepare: (avatar = peer) => preparePeerProfile(store, avatar, () => active, open),
  };
}

describe("profile selection from a rendered avatar", () => {
  it("opens the exact live teammate only on activation", () => {
    const f = fixture();
    const activate = f.prepare();
    expect(f.open).not.toHaveBeenCalled();
    f.store.setPresence(f.peer.sessionId, PresenceState.FOCUS, "MANUAL");
    activate!();
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.open).toHaveBeenCalledWith("peer");
  });

  it("refuses self, a bot, a different identity, or a stale position or floor", () => {
    const f = fixture();
    expect(f.prepare(f.self)).toBeUndefined();
    for (const change of [{ isNpc: true }, { userId: "new" }, { avatarId: "amber" as const },
      { x: 22 }, { floorId: "other" }]) {
      expect(f.prepare({ ...f.peer, ...change })).toBeUndefined();
    }
    f.store.invalidateFloor();
    expect(f.prepare()).toBeUndefined();
    expect(f.open).not.toHaveBeenCalled();
  });

  it.each(["retired owner", "peer leaves", "reused ID", "step", "floor", "map revision", "waiting for baseline"])(
    "drops a held activation after %s", change => {
      const f = fixture();
      const activate = f.prepare();
      expect(activate).toBeDefined();
      if (change === "retired owner") f.retire();
      if (change === "peer leaves") f.store.removePlayer("peer");
      if (change === "reused ID") f.store.upsertPlayer({ ...f.peer });
      if (change === "step") f.store.movePlayer("peer", 22, 16, "right", true);
      if (change === "floor") f.store.invalidateFloor();
      if (change === "map revision") f.store.acceptFloor({ ...f.floor });
      if (change === "waiting for baseline") f.store.requireBaseline(2);
      activate!();
      expect(f.open).not.toHaveBeenCalled();
    },
  );
});
