import assert from "node:assert/strict";
import { expect } from "playwright/test";

// An edit is not a new invitation. Keep the room control but retire an old
// external destination, including a press that spans the DOM replacement.
export async function checkMeetingRefresh(page) {
  const warning = page.getByRole("button", { name: "Dismiss warning" });
  if (await warning.isVisible()) await warning.click();
  await page.evaluate(() => {
    window.reviewMeeting();
    window.openedLinks = 0;
    document.addEventListener("click", event => {
      if (event.target.closest(".hud-meet-link")) {
        event.preventDefault();
        window.openedLinks++;
      }
    }, true);
  });
  const join = page.locator(".hud-meeting-btn");
  const card = page.locator(".meeting-card");
  const link = page.locator(".hud-meet-link");
  const initial = await join.elementHandle();
  const first = await link.elementHandle();
  await join.focus();
  await page.evaluate(() => window.editMeeting(1, "https://example.invalid/first"));
  await expect(join).toContainText("Review 1");
  await expect(card).toContainText("On your calendar");
  await expect(card).not.toContainText("Invitees");
  assert(await initial.evaluate(node => node.isConnected && document.activeElement === node));
  assert(await first.evaluate(node => node.isConnected));

  await link.focus();
  await link.hover();
  await page.mouse.down();
  try {
    await page.evaluate(() => window.editMeeting(2, "https://example.invalid/next"));
    assert(await first.evaluate(node => !node.isConnected && !node.hasAttribute("href")));
    await expect(page.locator(".hud-status-pill")).toBeFocused();
    await expect(link).toHaveAttribute("href", "https://example.invalid/next");
  } finally {
    await page.mouse.up();
  }
  const replacement = await link.elementHandle();
  await link.focus();
  await page.evaluate(() => {
    window.editMeeting(3);
    window.editMeeting(2, "https://example.invalid/next");
  });
  await expect(link).toBeHidden();
  assert(await replacement.evaluate(node => !node.isConnected && !node.hasAttribute("href")));
  await expect(page.locator(".hud-status-pill")).toBeFocused();
  await expect(join).toContainText("Review 3");
  await page.locator(".hud-meeting-dismiss-btn").click();
  await page.evaluate(() => window.editMeeting(4, "https://example.invalid/final"));
  await expect(join).toBeHidden();
  await expect(link).toBeHidden();
  await expect(card).toContainText("Review 4");
  assert.deepEqual(await page.evaluate(() => [window.result().actions, window.openedLinks]), [0, 0]);
  return "current card, stable Join, held link retired, stale edit ignored, dismissal retained, no actions";
}
