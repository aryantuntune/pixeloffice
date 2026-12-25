import { describe, expect, it } from "vitest";
import { PresenceState, type PlayerSnapshot } from "@pixeloffice/shared";
import { Store } from "./state";

const self: PlayerSnapshot = {
  sessionId: "one", userId: "local", name: "Local", department: "Design", avatarId: "ruby",
  dir: "up", x: 3, y: 4, presence: PresenceState.AVAILABLE, source: "SYSTEM",
};

describe("meeting seat confirmation", () => {
  it("preserves a confirmed seat through same-ID edits, including conversion to calendar only", () => {
    const store = new Store(self.sessionId);
    const meeting = {
      id: "a", title: "Sync", roomName: "Atlas", roomFloorId: "east", startTime: 1, endTime: 2, participantIds: [],
    };
    store.setMeeting(meeting);
    store.setMeetingSeat("a", true);
    store.setMeeting({ ...meeting, roomFloorId: "west" });
    expect(store.get().joinedMeeting).toBe(true);
    expect(store.get().myMeeting?.roomFloorId).toBe("west");
    store.setMeeting({ ...meeting, roomName: "", roomFloorId: undefined });
    expect(store.get().joinedMeeting).toBe(true);
    store.setMeetingSeat("a", false);
    expect(store.get().joinedMeeting).toBe(false);
    store.setMeetingSeat("a", true);
    store.setMeeting({ ...meeting, id: "b" });
    expect(store.get().joinedMeeting).toBe(false);
  });

  it("applies only the current meeting's confirmation and ignores stale replies", () => {
    const store = new Store(self.sessionId);
    const meeting = {
      id: "a", title: "Sync", roomName: "Studio", startTime: 1, endTime: 2, participantIds: [],
    };
    store.setMeeting(meeting);
    expect(store.get().joinedMeeting).toBe(false);
    store.setMeetingSeat("a", true);
    expect(store.get().joinedMeeting).toBe(true);
    store.setMeetingSeat("a", false);
    expect(store.get().joinedMeeting).toBe(false);
    store.setMeeting({ ...meeting, id: "b" });
    store.setMeetingSeat("a", true);
    expect(store.get().joinedMeeting).toBe(false);
    store.clearMeeting("b");
    store.setMeetingSeat("b", true);
    expect(store.get().joinedMeeting).toBe(false);
  });
});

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
