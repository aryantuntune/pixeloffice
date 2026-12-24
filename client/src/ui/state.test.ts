import { describe, expect, it } from "vitest";
import { PresenceState, type PlayerSnapshot } from "@pixeloffice/shared";
import { Store } from "./state";

const self: PlayerSnapshot = {
  sessionId: "one", userId: "local", name: "Local", department: "Design", avatarId: "ruby",
  dir: "up", x: 3, y: 4, presence: PresenceState.AVAILABLE, source: "SYSTEM",
};

describe("live map refresh", () => {
  it("rebuilds from the latest roster without duplicating the local player", () => {
    const store = new Store(self.sessionId);
    store.upsertPlayer(self);
    store.upsertPlayer({ ...self, sessionId: "two" });
    store.teleportPlayer("two", 8, 4);
    expect(store.otherPlayers()).toEqual([{ ...self, sessionId: "two", x: 8 }]);
    store.removePlayer("two");
    expect(store.otherPlayers()).toEqual([]);
    expect(store.self()).toEqual(self);
  });
});
