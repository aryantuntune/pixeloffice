import assert from "node:assert/strict";
import { expect } from "playwright/test";

export async function checkDismissPress(page) {
  const warning = page.getByRole("button", { name: "Dismiss warning" });
  if (await warning.isVisible()) await warning.click();
  const join = page.locator(".hud-meeting-btn");
  const dismiss = page.locator(".hud-meeting-dismiss-btn");
  const restore = page.locator(".hud-meeting-reopen");
  const team = page.locator(".hud-sidebar-toggle");
  const show = id => page.evaluate(value => window.reviewMeeting("Studio", value), id);
  for (const change of ["replace", "clear", "keyboard", "edit", "redraw", "expire"]) {
    await show("current");
    await expect(dismiss).toBeVisible();
    const original = await dismiss.elementHandle();
    const keyboard = change === "keyboard";
    if (keyboard) {
      await dismiss.focus();
      await page.keyboard.down("Space");
    } else {
      await dismiss.hover();
      await page.mouse.down();
    }
    const continued = change === "edit" || change === "redraw";
    try {
      if (change === "clear" || change === "expire") await page.evaluate(() => window.showInvitation("none"));
      if (change === "edit") await page.evaluate(() => window.editMeeting(1, "https://example.invalid/next"));
      else if (change === "redraw") await page.evaluate(() => window.showStatus("AVAILABLE", "REMOTE"));
      else if (change !== "expire") await show("another");
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await original.evaluate(el => el.isConnected), continued, change);
      if (change !== "expire") {
        await expect(dismiss).toBeVisible();
        await expect(join).toBeVisible();
        const box = await dismiss.boundingBox();
        assert(box && box.width >= 34 && box.height >= 34);
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        assert(await dismiss.evaluate((el, point) => el.contains(document.elementFromPoint(...point)), [x, y]));
        if (continued) await page.mouse.move(x, y);
      }
    } finally {
      if (keyboard) await page.keyboard.up("Space");
      else await page.mouse.up();
    }
    if (change === "expire") {
      await expect(join).toBeHidden();
      await expect(restore).toBeHidden();
      continue;
    }
    if (!continued) {
      await expect(join).toBeVisible();
      await expect(restore).toBeHidden();
      await original.evaluate(el => el.click());
      await expect(join).toBeVisible();
      await dismiss.click();
    }
    await expect(join).toBeHidden();
    if (await team.getAttribute("aria-expanded") !== "true") await team.click();
    await expect(restore).toBeVisible();
    await restore.click();
    await expect(join).toBeVisible();
    await expect(restore).toBeHidden();
  }
  assert.equal(await page.evaluate(() => window.result().actions), 0);
  return "Held Dismiss across replacement, clear, Space, display edit, office redraw and expiry";
}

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
  // A different offer can reuse the calendar ID. Dismissal only follows
  // the original offer, and restoring its actions must never trigger one.
  const team = page.locator(".hud-sidebar-toggle");
  const restore = page.locator(".hud-meeting-reopen");
  const dismiss = page.locator(".hud-meeting-dismiss-btn");
  const open = await team.getAttribute("aria-expanded") === "true";
  await page.evaluate(() => window.reviewMeeting("", "calendar"));
  await expect(link).toBeVisible();
  await link.focus();
  await page.keyboard.press("Tab");
  await expect(dismiss).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(link).toBeHidden();
  await expect(open ? restore : team).toBeFocused();
  await expect(team).toHaveAttribute("aria-expanded", String(open));
  if (!open) await page.keyboard.press("Enter");
  await expect(restore).toBeVisible();
  await restore.focus();
  await page.keyboard.press("Space");
  await expect(link).toBeFocused();
  await expect(team).toHaveAttribute("aria-expanded", String(open));

  await dismiss.focus();
  await page.keyboard.press("Space");
  await expect(link).toBeHidden();
  await page.evaluate(() => window.reviewMeeting("Studio", "assigned"));
  await expect(join).toBeVisible();
  await expect(link).toBeVisible();
  await expect(restore).toBeHidden();
  assert.deepEqual(await page.evaluate(() => [window.result().actions, window.openedLinks]), [0, 0]);
  return "current card, stable Join, held link retired, stale edit ignored, dismissal retained, " +
    "calendar recovery, fresh offer with reused ID, no actions";
}
