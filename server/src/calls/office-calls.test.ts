import { expect, it, vi } from "vitest";
import { OfficeCalls } from "./office-calls";

it("creates isolated room authorities with only their physical call destinations aggregated", () => {
  const office = new OfficeCalls();
  const a = office.createRoom(() => true), b = office.createRoom(() => true);
  const endA = office.register(a), endB = office.register(b);
  const key = "floor\0Planning";
  const first = a.startRoomCall("same-session", key, "audio", ["same-session", "a-peer"]).updated[0];
  expect(b.roomCall(key)).toBeUndefined();
  expect(b.join("b-peer", first).notice).toEqual([{ to: "b-peer", kind: "unavailable" }]);
  const second = b.startRoomCall("same-session", key, "video", ["same-session", "b-peer"]).updated[0];
  expect(second).not.toBe(first);
  expect(a.callOf("same-session")?.id).toBe(first);
  expect(b.callOf("same-session")?.id).toBe(second);
  expect(office.roomDestinations()).toEqual([
    { floorId: "floor", areaName: "Planning" }, { floorId: "floor", areaName: "Planning" },
  ]);
  const replaceA = office.register(a);
  endA(); endA();
  expect(office.roomDestinations()).toHaveLength(2);
  replaceA(); a.clear();
  expect(office.roomDestinations()).toEqual([{ floorId: "floor", areaName: "Planning" }]);
  expect(b.callOf("same-session")?.id).toBe(second);
  endB();
  expect(office.roomDestinations()).toEqual([]);
});

it("fails closed instead of omitting a live destination adapter that throws", () => {
  const office = new OfficeCalls(), a = office.createRoom(() => true);
  const remove = office.register(a);
  vi.spyOn(a, "roomDestinations").mockImplementation(() => { throw Error("synthetic"); });
  expect(() => office.roomDestinations()).toThrow();
  remove();
  expect(office.roomDestinations()).toEqual([]);
});
