// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToastPayload } from "@pixeloffice/shared";
import { ProfileSaves } from "../auth/profile-saves";
import { Toasts } from "./toasts";

const announcement = (message: string): ToastPayload => ({ message, kind: "broadcast", purpose: "announcement" });
const refusal = (message: string): ToastPayload => ({ message, kind: "info", purpose: "action-result" });
const visible = () => Array.from(document.querySelectorAll(".toast-text"), el => el.textContent);
const first = () => document.querySelector<HTMLElement>(".toast")!;
const status = () => document.querySelector<HTMLElement>('[role="status"]')!;
let notices: Toasts;

beforeEach(() => {
  vi.useFakeTimers();
  notices = new Toasts(document.body);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("Action results", () => {
  it("announces just the profile save outcome on the existing status region without moving focus", () => {
    const saves = new ProfileSaves(text => notices.showProfileStatus(text));
    const original = { name: "Member", department: "Design", avatarId: "ruby" } as const;
    const draft = { ...original, name: "New name" };
    const submit = () => saves.submit(original, draft, () => true);
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();
    const live = status();
    const check = (text: string) => {
      vi.advanceTimersByTime(40);
      expect(status()).toBe(live);
      expect(live.getAttribute("aria-atomic")).toBe("true");
      expect(live.textContent).toBe(text);
      expect(visible()).toContain(text);
      expect(document.querySelectorAll('[role="status"], [aria-live]')).toHaveLength(1);
      expect(document.activeElement).toBe(trigger);
    };
    notices.show("Ordinary information");
    vi.advanceTimersByTime(40);
    expect(live.textContent).toBe("");
    submit();
    check("Saving profile…");
    notices.show("Another notice");
    notices.clearActionResults();
    check("Saving profile…");
    saves.receive({ requestId: 1, status: "memory" });
    check("Profile saved until this office restarts.");
    submit();
    saves.receive({ requestId: 2, status: "failed" });
    check("Couldn’t save your profile. Try again.");
    expect(visible()).toEqual(["Ordinary information", "Another notice", "Couldn’t save your profile. Try again."]);
    submit();
    vi.advanceTimersByTime(6000);
    check("Save unconfirmed. Check your profile before retrying.");
    saves.receive({ requestId: 3, status: "saved" });
    check("Save unconfirmed. Check your profile before retrying.");
    submit();
    saves.receive({ requestId: 4, status: "saved" });
    check("Profile saved.");
    expect(visible()).not.toContain("Save unconfirmed. Check your profile before retrying.");
    saves.submit(original, draft, () => false);
    check("Couldn’t send your profile changes. Try again.");
    submit();
    saves.receive({ requestId: 5, status: "saved" });
    check("Saving profile…");
    notices.clearOfficeUpdates();
    saves.clear();
    vi.advanceTimersByTime(6500);
    expect(live.textContent).toBe("");
    expect(document.activeElement).toBe(trigger);
  });

  it("announces each deliberate attempt once, even with the same text, without taking focus", () => {
    const message = "This event has no free seats. Please try again.";
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();
    const live = status();
    const changes = new MutationObserver(() => {});
    changes.observe(live, { childList: true, characterData: true, subtree: true });
    try {
      notices.receive({ message, kind: "info" });
      notices.receive({ ...refusal(message), kind: "event" });
      notices.receive({ ...refusal(message), kind: "broadcast" });
      vi.advanceTimersByTime(100);
      expect(changes.takeRecords()).toHaveLength(0);
      for (let attempt = 0; attempt < 2; attempt++) {
        notices.receive(refusal(message));
        vi.advanceTimersByTime(100);
        expect(changes.takeRecords()).toHaveLength(1);
        expect(live.textContent).toBe(message);
        expect(visible().at(-1)).toBe(message);
        for (let i = 0; i < 100; i++) notices.showArrival("Alex");
        vi.advanceTimersByTime(100);
        expect(changes.takeRecords()).toHaveLength(0);
        expect(visible().at(-1)).toBe(message);
        expect(document.activeElement).toBe(button);
      }
      expect(document.querySelectorAll('[role="status"],[aria-live]')).toHaveLength(1);
      expect(document.querySelector(".toast-stack")?.contains(live)).toBe(false);
      vi.advanceTimersByTime(6250);
      expect(live.textContent).toBe("");
      expect(visible()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      changes.disconnect();
    }
  });

  it("replaces a retry in place and clears only the event that was joined or ended", () => {
    const message = "This event has no free seats. Please try again.";
    const a = { ...refusal(message), eventId: "a" };
    const b = { ...refusal(message), eventId: "b" };
    const live = status();
    const changes = new MutationObserver(() => {});
    changes.observe(live, { childList: true });
    try {
      notices.receive(announcement("Welcome"));
      vi.advanceTimersByTime(50);
      changes.takeRecords();
      for (let attempt = 0; attempt < 3; attempt++) {
        notices.receive(a);
        vi.advanceTimersByTime(50);
        expect(visible()).toEqual(["Welcome", message]);
        expect(changes.takeRecords().flatMap(r => Array.from(r.addedNodes))).toHaveLength(1);
      }
      notices.receive(b);
      vi.advanceTimersByTime(50);
      expect(visible()).toEqual(["Welcome", message, message]);
      notices.clearActionResults("a");
      expect(visible()).toEqual(["Welcome", message]);
      expect(live.textContent).toBe(message);
      notices.clearActionResults("b");
      expect(visible()).toEqual(["Welcome"]);
      expect(live.textContent).toBe("");
      notices.receive(a);
      notices.clearActionResults("a");
      vi.advanceTimersByTime(50);
      expect(live.textContent).toBe("");
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      changes.disconnect();
    }
  });

  it("coalesces a burst before paint, and never replays an older card on dismissal", () => {
    const live = status();
    const changes = new MutationObserver(() => {});
    changes.observe(live, { childList: true, characterData: true, subtree: true });
    try {
      for (let i = 0; i < 100; i++) notices.receive(refusal("Retry " + i));
      vi.advanceTimersByTime(50);
      expect(visible().length).toBeLessThanOrEqual(4);
      expect(vi.getTimerCount()).toBeLessThanOrEqual(4);
      expect(changes.takeRecords()).toHaveLength(1);
      expect(live.textContent).toBe("Retry 99");
      notices.receive(refusal("Superseded"));
      notices.receive(refusal("Dismissed"));
      document.querySelector<HTMLElement>(".toast:last-child")!.click();
      vi.advanceTimersByTime(300);
      expect(changes.takeRecords()).toHaveLength(0);
      expect(live.textContent).toBe("Retry 99");
    } finally {
      changes.disconnect();
    }
  });

  it("retires only the matching feedback across floor changes, expiry and a replacement session", () => {
    notices.receive(announcement("Town hall"));
    vi.advanceTimersByTime(100);
    notices.receive(refusal("Previous floor"));
    notices.clearActionResults();
    vi.advanceTimersByTime(100);
    expect(visible()).toEqual(["Town hall"]);
    expect(status().textContent).toBe("Office announcement. Town hall");

    const retireConnection = notices.showCalendarConnected();
    notices.clearInvitation();
    notices.clearActionResults();
    vi.advanceTimersByTime(100);
    expect(status().textContent).toBe("Google Calendar connected");
    notices.receive(refusal("Try a different table."));
    vi.advanceTimersByTime(100);
    retireConnection();
    expect(status().textContent).toBe("Try a different table.");
    notices.clearActionResults();
    expect(status().textContent).toBe("");
    expect(visible()).toEqual(["Town hall"]);

    notices.receive(refusal("Old session"));
    const cancel = notices.showCalendarConnected();
    notices.clearOfficeUpdates();
    notices.receive(refusal("New session"));
    vi.advanceTimersByTime(100);
    cancel();
    expect(visible()).toEqual(["New session"]);
    expect(status().textContent).toBe("New session");
  });
});

describe("Received office announcements", () => {
  it("holds the same notice through four and another hundred arrivals without extending its lifetime", () => {
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    notices.receive(announcement("Meet in the lounge"));
    const card = first();
    vi.advanceTimersByTime(2000);
    for (let i = 1; i <= 104; i++) {
      notices.showArrival("Guest " + i);
      if (i === 4) expect(first()).toBe(card);
    }
    expect(first()).toBe(card);
    expect(visible()).toEqual(["Meet in the lounge"]);
    expect(document.activeElement).toBe(input);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(3999);
    expect(card.classList.contains("toast-in")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(card.classList.contains("toast-out")).toBe(true);
    expect(status().textContent).toBe("");
    notices.showArrival("Robin");
    vi.advanceTimersByTime(250);
    expect(visible()).toEqual(["Robin joined the office."]);
    expect(document.activeElement).toBe(input);
  });

  it("uses one pre-mounted polite atomic status, including for repeated intentional messages", () => {
    const live = status();
    expect(live.textContent).toBe("");
    expect(live.getAttribute("aria-atomic")).toBe("true");
    expect(document.querySelectorAll('[role="status"], [aria-live]')).toHaveLength(1);
    const changes = new MutationObserver(() => {});
    changes.observe(live, { childList: true, characterData: true, subtree: true });
    try {
      notices.receive(announcement("Doors open now"));
      vi.advanceTimersByTime(100);
      expect(changes.takeRecords()).toHaveLength(1);
      expect(live.textContent).toContain("Doors open now");
      expect(document.querySelector('.toast-stack [role="status"], .toast-stack [aria-live]')).toBeNull();
      notices.showArrival("Taylor");
      notices.show("Other notice");
      vi.advanceTimersByTime(100);
      expect(changes.takeRecords()).toHaveLength(0);
      notices.receive(announcement("Doors open now"));
      vi.advanceTimersByTime(100);
      expect(changes.takeRecords()).toHaveLength(1);
      expect(status()).toBe(live);
      expect(live.textContent).toContain("Doors open now");
      first().click();
      vi.advanceTimersByTime(250);
      expect(changes.takeRecords()).toHaveLength(0);
      expect(live.textContent).toContain("Doors open now");
    } finally {
      changes.disconnect();
    }
  });

  it("leaves local interruption, legacy broadcast, event, chat and invitation speech separate", () => {
    notices.show("Office connection interrupted.", "broadcast");
    notices.receive({ message: "Doors open now", kind: "broadcast" });
    notices.receive({ message: "News", kind: "event", eventType: "TOWN_HALL" });
    notices.show("Avery: Doors open now");
    notices.showInvitation("Calendar meeting");
    notices.showArrival("Morgan");
    vi.advanceTimersByTime(100);
    expect(status().textContent).toBe("");
    expect(visible().at(-1)).toBe("Morgan joined the office.");
    notices.receive(announcement("Office connection interrupted."));
    vi.advanceTimersByTime(100);
    expect(status().textContent).toContain("Office connection interrupted.");
  });

  it("has a deterministic cap, prefers an ordinary slot and cancels all evicted work", () => {
    notices.receive(announcement("First"));
    const firstNotice = first();
    const retire = notices.show("Ordinary");
    const ordinary = document.querySelectorAll(".toast")[1];
    notices.receive(announcement("Second"));
    notices.receive(announcement("Third"));
    notices.receive(announcement("Fourth"));
    expect(visible()).toEqual(["First", "Second", "Third", "Fourth"]);
    expect(ordinary.isConnected).toBe(false);
    retire();
    notices.receive(announcement("Fifth"));
    expect(visible()).toEqual(["Second", "Third", "Fourth", "Fifth"]);
    expect(firstNotice.isConnected).toBe(false);
    firstNotice.click();
    vi.advanceTimersByTime(100);
    expect(ordinary.classList.contains("toast-in")).toBe(false);
    expect(firstNotice.classList.contains("toast-in")).toBe(false);
    expect(vi.getTimerCount()).toBe(4);
    expect(status().textContent).toContain("Fifth");
    vi.advanceTimersByTime(6150);
    expect(visible()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retires a dismissed announcement once, even before its first frame", () => {
    notices.receive(announcement("First"));
    const card = first();
    card.click();
    card.click();
    expect(vi.getTimerCount()).toBe(1);
    notices.showArrival("Rue");
    vi.advanceTimersByTime(100);
    expect(card.classList.contains("toast-in")).toBe(false);
    expect(status().textContent).toBe("");
    vi.advanceTimersByTime(150);
    expect(visible()).toEqual(["Rue joined the office."]);
  });

  it("uses a fading slot first and still admits a fresh invitation at saturation", () => {
    notices.receive(announcement("First"));
    notices.receive(announcement("Second"));
    notices.receive(announcement("Third"));
    notices.receive(announcement("Fourth"));
    document.querySelectorAll<HTMLElement>(".toast")[2].click();
    notices.receive(announcement("Fifth"));
    expect(visible()).toEqual(["First", "Second", "Fourth", "Fifth"]);
    notices.showInvitation("Team review");
    expect(visible()).toEqual(["Second", "Fourth", "Fifth", "Team review"]);
    vi.advanceTimersByTime(300);
    expect(vi.getTimerCount()).toBe(4);
    expect(status().textContent).toContain("Fifth");
    notices.clearInvitation();
    notices.clearOfficeUpdates();
    expect(document.querySelector(".toast-stack")!.classList.contains("has-announcement")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the exact speech owner on dismissal without replaying an older announcement", () => {
    notices.receive(announcement("First"));
    vi.advanceTimersByTime(100);
    notices.receive(announcement("Second"));
    vi.advanceTimersByTime(100);
    document.querySelector<HTMLElement>(".toast:last-child")!.click();
    notices.showArrival("Taylor");
    vi.advanceTimersByTime(300);
    expect(visible()).toEqual(["First"]);
    expect(status().textContent).toBe("");
    vi.advanceTimersByTime(5750);
    expect(visible()).toEqual([]);
  });

  it("cancels a pending frame or fade at session retirement and leaves a new owner alone", () => {
    const live = status();
    notices.showArrival("Guest");
    notices.receive(announcement("Old"));
    vi.advanceTimersByTime(500);
    document.querySelector<HTMLElement>(".toast:last-child")!.click();
    notices.receive(announcement("Pending"));
    notices.clearOfficeUpdates();
    notices.clearOfficeUpdates();
    expect(vi.getTimerCount()).toBe(0);
    expect(visible()).toEqual([]);
    expect(live.textContent).toBe("");
    notices.receive(announcement("New"));
    vi.advanceTimersByTime(5900);
    expect(visible()).toEqual(["New"]);
    expect(live.textContent).toContain("New");
    expect(status()).toBe(live);
    notices.clearOfficeUpdates();
    expect(visible()).toEqual([]);
    expect(live.textContent).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps call retirement and Calendar withdrawal scoped to their own exact cards", () => {
    const cancelCall = notices.show("Morgan is calling…");
    notices.showInvitation("First meeting");
    notices.receive(announcement("Café"));
    notices.withdrawInvitation({ meetingId: "first", unconfirmed: true });
    expect(visible()).toEqual(["Morgan is calling…", "Café", "Calendar unavailable. We can’t confirm this meeting."]);
    cancelCall();
    cancelCall();
    notices.showInvitation("Another meeting");
    vi.advanceTimersByTime(100);
    expect(visible()).toEqual(["Café", "Another meeting"]);
    expect(status().textContent).toContain("Café");
    notices.clearOfficeUpdates();
    expect(visible()).toEqual(["Another meeting"]);
    notices.clearInvitation();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps full 500-character content literal in both presentations", () => {
    const message = "<strong>Office news</strong> ".padEnd(500, "é");
    notices.receive(announcement(message));
    vi.advanceTimersByTime(100);
    expect(visible()).toEqual([message]);
    expect(status().textContent).toContain(message);
    expect(document.querySelector("strong")).toBeNull();
  });

  it("retains ordinary arrival behavior with at most four lifetimes and no speech", () => {
    for (let i = 1; i <= 104; i++) notices.showArrival("Guest " + i);
    vi.advanceTimersByTime(100);
    expect(visible()).toEqual([101, 102, 103, 104].map(i => "Guest " + i + " joined the office."));
    expect(vi.getTimerCount()).toBe(4);
    expect(status().textContent).toBe("");
    vi.advanceTimersByTime(6150);
    expect(visible()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
