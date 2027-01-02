import { describe, expect, it } from "vitest";
import {
  buildDefaultBuilding, deriveCollision, gameStation, WINDOW_WEAVE_TABLE, type ActiveGame, type GameType,
} from "@pixeloffice/shared";
import { invitationText } from "./game-invitation";
import { sameWait, waitingSeat } from "./game-seats";

const self = { sessionId: "me", name: "Sam", avatarId: "ruby" };
const peer = { sessionId: "peer", name: "Lee", avatarId: "ruby" };
function waiting(type: GameType = "pool", id = "lounge:" + type): ActiveGame {
  return { id, type, status: "waiting", player1: self, player2: null, turnId: 2,
    score1: 0, score2: 0, winnerSessionId: null, state: null };
}

function office() {
  const building = structuredClone(buildDefaultBuilding());
  const floor = building.floors[2];
  const lounge = floor.areas.find(area => area.name === "Lounge")!;
  const view = { floor, building, selfId: self.sessionId };
  const pool = waitingSeat(waiting(), self.sessionId)!;
  return { floor, building, view, lounge, pool };
}

describe("invitations at an occupied table", () => {
  it("requires one local human, a free seat and a confirmed generation", () => {
    const game = waiting();
    const first = waitingSeat(game, self.sessionId)!;
    expect(first.seat).toBe("player1");
    const second = waitingSeat({ ...game, player1: null, player2: self }, self.sessionId)!;
    expect(second.seat).toBe("player2");
    expect(sameWait(first, second)).toBe(false);
    expect(sameWait(first, { ...first })).toBe(true);
    expect(sameWait(first, { ...first, turnId: 3 })).toBe(false);
    for (const change of [
      { status: "idle" }, { status: "playing" }, { status: "gameover" }, { vsAi: true },
      { player2: peer }, { player1: peer }, { player1: null }, { player2: self },
      { turnId: undefined }, { turnId: -1 }, { turnId: 1.5 },
    ] as Partial<ActiveGame>[]) {
      expect(waitingSeat({ ...game, ...change }, self.sessionId)).toBeUndefined();
    }
    expect(waitingSeat({ ...game, player1: { ...self, sessionId: "AI" } }, "AI")).toBeUndefined();
  });

  it.each([
    ["pool", "Pool"], ["ping-pong", "Table Tennis"], ["connect-four", "Connect Four"], ["tic-tac-toe", "Tic-Tac-Toe"],
  ] as const)("uses the exact starter name and unique place for %s", (type, title) => {
    const { view } = office();
    const wait = waitingSeat(waiting(type), self.sessionId)!;
    expect(invitationText(wait, view, false)).toBe("Anyone up for a game of " + title + " at Lounge · Floor 2?");
    expect(invitationText({ ...wait, id: "unknown" }, view, true)).toBe("Anyone up for a game of " + title + "?");
  });

  it("resolves an authored Window Weave table after renaming the room and the floor", () => {
    const { floor, view, lounge } = office();
    const item = { ...WINDOW_WEAVE_TABLE, x: 38, y: 21 };
    floor.furniture = floor.furniture.map(f => f.kind === "ping-pong-table" ? item : f);
    floor.solid = deriveCollision(floor);
    floor.name = "North";
    lounge.name = "Winter garden";
    const station = gameStation(floor.id, item)!;
    const wait = waitingSeat(waiting("window-weave", station.id), self.sessionId)!;
    expect(invitationText(wait, view, false)).toBe("Anyone up for a game of Window Weave at Winter garden · North?");
  });

  it("uses the short phrase for renamed, duplicate, missing and split geometry", () => {
    const { floor, building, view, lounge, pool } = office();
    const short = "Anyone up for a game of Pool?";
    for (const changed of [
      { ...view, building: null }, { ...view, selfId: "other" },
      { ...view, building: { ...building, floors: building.floors.map(f => ({ ...f, name: "Floor 2" })) } },
      { ...view, floor: { ...floor, name: "Old floor" } },
      { ...view, floor: { ...floor, areas: [...floor.areas, { ...floor.areas[0], name: "  LOUNGE " }] } },
      { ...view, floor: { ...floor, areas: [...floor.areas, { ...lounge, name: "Play" }] } },
      { ...view, floor: { ...floor, areas: [{ ...lounge, w: 10 }] } },
    ]) expect(invitationText(pool, changed, true)).toBe(short);
    expect(invitationText({ ...pool, id: "lounge:ping-pong" }, view, true)).toBe(short);
    floor.solid = floor.solid.map(row => row.map(() => true));
    expect(invitationText(pool, view, true)).toBe(short);
  });

  it("distinguishes a second supported table from decorative furniture in the same room", () => {
    const { floor, view, pool } = office();
    const copy = { ...floor.furniture.find(f => f.kind === "pool-table")!, x: 38, y: 21 };
    floor.furniture = floor.furniture.map(f => f.kind === "ping-pong-table" ? copy : f);
    floor.solid = deriveCollision(floor);
    const placed = { ...pool, id: gameStation(floor.id, copy)!.id };
    const short = "Anyone up for a game of Pool?";
    expect(invitationText(pool, view, true)).toBe(short);
    expect(invitationText(placed, view, true)).toBe(short);
    expect(invitationText(placed, view, false)).toBe(short);
    expect(invitationText(pool, view, false)).toContain("at Lounge · Floor 2");
    copy.w = 2;
    floor.solid = deriveCollision(floor);
    expect(invitationText(pool, view, true)).toContain("at Lounge · Floor 2");
  });
});
