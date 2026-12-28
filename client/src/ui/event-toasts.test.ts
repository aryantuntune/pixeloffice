// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SocialEventType } from "@pixeloffice/shared";
import { Toasts } from "./toasts";

let toasts: Toasts;
const stack = () => Array.from(document.querySelectorAll(".toast"));
const icon = () => document.querySelector(".toast-icon");
const text = () => document.querySelector(".toast-text");

beforeEach(() => {
  vi.useFakeTimers();
  toasts = new Toasts(document.body);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

it.each([
  ["COFFEE_BREAK", "☕", "Coffee Break"],
  ["TEA_BREAK", "🫖", "Tea Break"],
  ["TEAM_GATHERING", "🎉", "Team Gathering"],
  ["TOWN_HALL", "📣", "Town Hall"],
] as const)("gives %s one named icon without changing the message", (type, glyph, label) => {
  const message = "☕ Design <team> & guests! started — join in the Coffee Area!";
  toasts.show(message, "event", type);
  expect(stack()).toHaveLength(1);
  expect(document.querySelectorAll(".toast-icon")).toHaveLength(1);
  expect(icon()?.textContent).toBe(glyph);
  expect(icon()?.getAttribute("role")).toBe("img");
  expect(icon()?.getAttribute("aria-label")).toBe(label);
  expect(icon()?.querySelector('[aria-hidden="true"]')?.textContent).toBe(glyph);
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
  expect(icon()?.textContent).toBe("📣");
  expect(icon()?.getAttribute("aria-hidden")).toBe("true");
  expect(icon()?.hasAttribute("aria-label")).toBe(false);
  expect(text()?.textContent).toBe(message);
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
  expect(stack().map(el => el.querySelector(".toast-icon")?.textContent)).toEqual(["•", "📣", "📅", "📅"]);
  expect(stack().map(el => el.querySelector(".toast-text")?.textContent))
    .toEqual(["Note", "News", "Connected", "Second invitation"]);
  vi.advanceTimersByTime(5999);
  expect(stack()).toHaveLength(4);
  vi.advanceTimersByTime(251);
  expect(stack()).toHaveLength(0);
});
