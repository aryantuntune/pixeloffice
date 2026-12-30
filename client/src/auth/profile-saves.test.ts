import { afterEach, expect, it, vi } from "vitest";
import { ProfileSaves } from "./profile-saves";

const original = { name: "Member", department: "Engineering", avatarId: "ruby" } as const;
const edit = { ...original, name: "Edited" };

function fixture() {
  const dismiss = vi.fn();
  const notify = vi.fn(() => dismiss);
  const send = vi.fn(() => true);
  const saves = new ProfileSaves(notify);
  return { saves, dismiss, notify, send };
}

afterEach(() => vi.useRealTimers());

it("sends only changed display fields and waits for the matching private result", () => {
  const { saves, send, notify, dismiss } = fixture();
  saves.submit(original, original, send);
  expect(send).not.toHaveBeenCalled();
  saves.submit(original, edit, send);
  expect(send).toHaveBeenCalledWith({ name: "Edited", requestId: 1 });
  expect(notify).toHaveBeenCalledWith("Saving profile…");
  saves.submit(original, { ...original, avatarId: "slate" }, send);
  expect(send).toHaveBeenLastCalledWith({ avatarId: "slate", requestId: 2 });
  saves.receive({ requestId: 1, status: "saved" });
  expect(notify).not.toHaveBeenCalledWith("Profile saved.");
  saves.receive({ requestId: 2, status: "memory" });
  expect(notify).toHaveBeenLastCalledWith("Profile saved until this office restarts.");
  expect(dismiss).toHaveBeenCalledTimes(2);
});

it("distinguishes a rejected handoff, a failed write, an expired request and a new session", () => {
  vi.useFakeTimers();
  const { saves, send, notify } = fixture();
  saves.submit(original, edit, () => false);
  expect(notify).toHaveBeenLastCalledWith("Couldn’t send your profile changes. Try again.");
  saves.submit(original, edit, send);
  saves.receive({ requestId: 2, status: "failed" });
  expect(notify).toHaveBeenLastCalledWith("Couldn’t save your profile. Try again.");
  saves.submit(original, edit, send);
  vi.advanceTimersByTime(6000);
  saves.receive({ requestId: 3, status: "saved" });
  expect(notify).toHaveBeenLastCalledWith("Save unconfirmed. Check your profile before retrying.");
  saves.submit(original, edit, send);
  saves.clear();
  saves.submit(original, edit, send);
  saves.receive({ requestId: 4, status: "saved" });
  expect(notify).toHaveBeenLastCalledWith("Saving profile…");
  saves.receive({ requestId: 5, status: "saved" });
  expect(notify).toHaveBeenLastCalledWith("Profile saved.");
  vi.runAllTimers();
  expect(notify).toHaveBeenLastCalledWith("Profile saved.");
});
