// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EMOTES, type SocialEventType } from "@pixeloffice/shared";
import { officeIcon } from "./emote-icon";
import { Toasts } from "./toasts";

let toasts: Toasts;
const stack = () => Array.from(document.querySelectorAll(".toast"));
const icon = () => document.querySelector(".toast-icon");
const text = () => document.querySelector(".toast-text");

function checkArt(element: Element | null, symbol: Parameters<typeof officeIcon>[0]) {
  const svg = element?.querySelector("svg");
  expect(svg?.isEqualNode(officeIcon(symbol))).toBe(true);
  expect(svg?.getAttribute("aria-hidden")).toBe("true");
  expect(svg?.getAttribute("focusable")).toBe("false");
  expect(element?.textContent).toBe("");
}

beforeEach(() => {
  vi.useFakeTimers();
  toasts = new Toasts(document.body);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

it.each([
  ["COFFEE_BREAK", "COFFEE", "Coffee Break"],
  ["TEA_BREAK", "TEAPOT", "Tea Break"],
  ["TEAM_GATHERING", "GATHERING", "Team Gathering"],
  ["TOWN_HALL", "ANNOUNCEMENT", "Town Hall"],
] as const)("gives %s one named icon without changing the message", (type, symbol, label) => {
  const message = "☕ 🫖 🎉 📣 Design <team> & guests! started — join in the Coffee Area!";
  toasts.show(message, "event", type);
  expect(stack()).toHaveLength(1);
  expect(document.querySelectorAll(".toast-icon")).toHaveLength(1);
  checkArt(icon(), symbol);
  expect(icon()?.getAttribute("role")).toBe("img");
  expect(icon()?.getAttribute("aria-label")).toBe(label);
  expect(text()?.textContent).toBe(message);
  expect(text()?.childElementCount).toBe(0);
  expect(document.querySelector("[aria-live]")).toBeNull();
});

it("does not treat part of another word as the equivalent type label", () => {
  toasts.show("Tea Breakfast started — join in the Coffee Area!", "event", "TEA_BREAK");
  expect(icon()?.getAttribute("aria-label")).toBe("Tea Break");
});

it("does not repeat a spoken label that is already in the title", () => {
  const message = "Quarterly town hall started — join in the Reception!";
  toasts.show(message, "event", "TOWN_HALL");
  checkArt(icon(), "ANNOUNCEMENT");
  expect(icon()?.getAttribute("aria-hidden")).toBe("true");
  expect(icon()?.hasAttribute("aria-label")).toBe(false);
  expect(text()?.textContent).toBe(message);
});

it.each(EMOTES)("renders %s once, separately from the sender's text and without a new announcement", emote => {
  const message = "Ari 👋☕ reacted";
  toasts.showReaction(message, emote);
  expect(stack()).toHaveLength(1);
  expect(stack()[0].querySelectorAll("svg")).toHaveLength(1);
  checkArt(icon(), emote);
  expect(icon()?.getAttribute("aria-hidden")).toBe("true");
  expect(text()?.textContent).toBe(message);
  expect(document.querySelector("[role=status]")?.textContent).toBe("");
});

it("does not infer an icon from a message, even when it looks like a built-in action", () => {
  const message = "Mina waved 👋 📅 📣";
  toasts.show(message);
  expect(icon()?.textContent).toBe("•");
  expect(text()?.textContent).toBe(message);
  expect(stack()[0].querySelector("svg")).toBeNull();
  toasts.receive({ kind: "broadcast", purpose: "announcement", message });
  checkArt(stack()[1].querySelector(".toast-icon"), "ANNOUNCEMENT");
  expect(stack()[1].querySelector(".toast-text")?.textContent).toBe(message);
  toasts.showInvitation(message);
  toasts.withdrawInvitation({ meetingId: "one" });
  checkArt(stack()[2].querySelector(".toast-icon"), "CALENDAR");
  expect(stack()[2].querySelector(".toast-text")?.textContent).toBe("Your meeting has ended.");
});

it.each([undefined, "NEW_EVENT", "constructor", ["TEA_BREAK"]].map(type => ({ type })))(
  "keeps legacy or unknown event messages intact without a guessed icon or spacer ($type)", ({ type }) => {
    const message = "☕ Tea break started — join in the Coffee Area!";
    toasts.show(message, "event", type as SocialEventType | undefined);
    expect(icon()).toBeNull();
    expect(stack()[0].childElementCount).toBe(1);
    expect(text()?.textContent).toBe(message);
  },
);

it("ignores event hints on other kinds, preserves the stack cap, invitation replacement and expiry", () => {
  const retire = toasts.show("First", "event", "TEA_BREAK");
  toasts.show("Note", "info", "TOWN_HALL");
  toasts.show("News", "broadcast", "TEA_BREAK");
  toasts.show("Connected", "meeting", "TEA_BREAK");
  toasts.showInvitation("First invitation");
  toasts.showInvitation("Second invitation");
  retire();
  expect(icon()?.textContent).toBe("•");
  checkArt(stack()[1].querySelector(".toast-icon"), "ANNOUNCEMENT");
  for (const card of stack().slice(2)) checkArt(card.querySelector(".toast-icon"), "CALENDAR");
  expect(stack().map(el => el.querySelector(".toast-text")?.textContent))
    .toEqual(["Note", "News", "Connected", "Second invitation"]);
  vi.advanceTimersByTime(5999);
  expect(stack()).toHaveLength(4);
  vi.advanceTimersByTime(251);
  expect(stack()).toHaveLength(0);
});
