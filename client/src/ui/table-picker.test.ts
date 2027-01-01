// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openTablePicker } from "./table-picker";

const offer = {
  label: "Choose a table (2)",
  choices: [
    { gameId: "west", label: "Play Tic-Tac-Toe · left" },
    { gameId: "east", label: "Play Tic-Tac-Toe · right" },
  ],
};

beforeEach(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});

afterEach(() => {
  document.body.replaceChildren();
});

it("opens without joining, focuses the default and forwards only the selected table", () => {
  const complete = vi.fn();
  openTablePicker(document.body, offer, complete);
  const dialog = document.querySelector("dialog")!;
  const [first, second] = Array.from(dialog.querySelectorAll<HTMLButtonElement>(".table-picker-list button"));
  expect(document.activeElement).toBe(first);
  expect(complete).not.toHaveBeenCalled();
  const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
  first.dispatchEvent(repeat);
  expect(repeat.defaultPrevented).toBe(true);
  second.click();
  expect(complete.mock.calls[0][0]).toBe(offer.choices[1]);
  expect(dialog.isConnected).toBe(false);
  first.click();
  second.click();
  dialog.dispatchEvent(new Event("close"));
  expect(complete).toHaveBeenCalledOnce();
});

it.each(["Close", "Escape", "handoff"])("cancels %s without transferring a held press", reason => {
  const complete = vi.fn();
  const retire = openTablePicker(document.body, offer, complete);
  const dialog = document.querySelector("dialog")!;
  const old = dialog.querySelector<HTMLButtonElement>(".table-picker-list button")!;
  if (reason === "Close") dialog.querySelector<HTMLButtonElement>("header button")!.click();
  if (reason === "Escape") dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
  if (reason === "handoff") retire();
  expect(dialog.isConnected).toBe(false);
  old.click();
  dialog.dispatchEvent(new Event("close"));
  expect(complete.mock.calls).toEqual(reason === "handoff" ? [] : [[undefined]]);
});
