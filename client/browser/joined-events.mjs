import assert from "node:assert/strict";
import { expect } from "playwright/test";

function visibleTarget(button) {
  const r = button.getBoundingClientRect();
  const panel = button.closest(".hud-sidebar").getBoundingClientRect();
  return button.matches(":focus-visible") && r.top - 3 >= panel.top && r.bottom + 3 <= panel.bottom &&
    button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
}

// Exercise the real Team panel with an off-floor snapshot. The server's
// independent membership and privacy checks live in event-membership.wire.test.ts.
export async function checkJoinedEvents(page) {
  const team = page.locator(".hud-sidebar-toggle");
  const jump = page.locator(".hud-events-jump");
  const cards = page.locator(".event-card");
  if (await page.locator(".hud-sidebar").isHidden()) await team.press("Enter");
  await expect(jump).toHaveText("2 events");
  await jump.press("Enter");
  await expect(page.locator(".hud-events h2")).toBeFocused();
  await expect(cards.locator(".event-meta")).toHaveText(["You’re still joined.", "You’re still joined."]);
  await expect(cards.locator(".event-progress, .event-btn.join")).toHaveCount(0);

  for (const title of ["Fresh coffee", "Tea with design"]) {
    await page.keyboard.press("Tab");
    const leave = page.getByRole("button", { name: "Leave " + title, exact: true });
    await expect(leave).toBeFocused();
    await expect(leave).toBeInViewport({ ratio: 1 });
    assert(await leave.evaluate(visibleTarget), "Keyboard focus or Leave target obscured");
  }
  const previous = await page.locator(".event-btn:focus").elementHandle();
  // The server snapshot precedes the floor geometry. Restoring Map on a
  // short desktop reduces Team's height under an already focused Leave.
  await page.evaluate(() => window.showDestination(true));
  await expect(page.locator(".hud-floor-btn")).toBeVisible();
  assert(await previous.evaluate(visibleTarget), "Map concealed the focused Leave action");
  if (page.viewportSize().width === 1280) {
    // Do not take the user back to an action they scrolled away from.
    await page.evaluate(() => window.showDestination(false));
    const panel = page.locator(".hud-sidebar");
    await panel.evaluate(el => { el.scrollTop = 0; });
    assert(!await previous.evaluate(visibleTarget));
    await page.evaluate(() => window.showDestination(true));
    assert.equal(await panel.evaluate(el => el.scrollTop), 0);
    await jump.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert(await previous.evaluate(visibleTarget));
  }
  await page.evaluate(() => window.replaceMembership([
    { id: "coffee", title: "Fresh coffee" }, { id: "tea", title: "Afternoon tea" },
  ]));
  await expect(page.getByRole("button", { name: "Leave Afternoon tea" })).toBeFocused();
  assert(await previous.evaluate(button => button === document.activeElement));
  assert.deepEqual(await page.evaluate(() => window.result()), { actions: 0, leaves: [] });
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => window.result()), { actions: 1, leaves: ["tea"] });
  await expect(cards).toHaveCount(2); // Wait for the authoritative replacement.
  await page.evaluate(() => window.replaceMembership([{ id: "coffee", title: "Fresh coffee" }]));
  await expect(team).toBeFocused();
  await expect(jump).toHaveText("1 event");
  await expect(cards.locator(".event-title")).toHaveText(["Fresh coffee"]);
  await previous.evaluate(button => button.click());
  await page.evaluate(() => window.replaceMembership([]));
  await expect(cards).toHaveCount(0);
  await expect(jump).toBeHidden();
  assert.deepEqual(await page.evaluate(() => window.result()), { actions: 1, leaves: ["tea"] });
  return "Keyboard focus retained as Map loads, one explicit Leave, stale action ignored and final membership retired";
}
