import assert from "node:assert/strict";
import { expect } from "playwright/test";

export async function checkRoomCall(page) {
  const warning = page.getByRole("button", { name: "Dismiss warning" });
  if (await warning.isVisible()) await warning.click();
  const link = page.locator(".hud-room-meet-link");
  const inbox = page.locator(".call-invitations");
  const ring = page.locator(".call-ring");
  const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const offer = async name => {
    await page.evaluate(value => window.roomOffer(value), name);
    await expect(ring).toHaveCount(name === "Morgan" ? 1 : 2);
    await settle();
  };
  const visible = async control => {
    await expect(control).toBeFocused();
    await settle();
    const state = await control.evaluate(el => {
      const b = el.getBoundingClientRect();
      const pane = el.closest(".call-invitations")?.getBoundingClientRect();
      const hits = [0.2, 0.5, 0.8].flatMap(x => [0.2, 0.5, 0.8].map(y => {
        const target = document.elementFromPoint(b.x + b.width * x, b.y + b.height * y);
        return el.contains(target) ? "self" : target?.className ?? "outside";
      }));
      return {
        control: el.className, bounds: [b.top, b.bottom], pane: pane && [pane.top, pane.bottom],
        outlined: el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none",
        inside: !pane || (b.top - 4 >= pane.top && b.bottom + 4 <= pane.bottom), hits,
      };
    });
    assert(state.outlined && state.inside && state.hits.every(hit => hit === "self"), JSON.stringify(state));
  };
  await page.locator(".hud-meeting-dismiss-btn").click();
  await link.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await visible(link);
  const original = await link.elementHandle();
  const position = await link.boundingBox();
  await offer("Morgan");
  await visible(link);
  await offer("Bailey");
  await visible(link);
  assert.deepEqual(await link.boundingBox(), position);
  assert(await original.evaluate(el => el === document.activeElement));

  // The meeting can also arrive after both callers. Its own controls
  // replace the in-room link and must remain usable above the same inbox.
  const banner = page.locator(".hud-invitation");
  const dismiss = banner.locator(".hud-meeting-dismiss-btn");
  for (const kind of ["both", "short"]) {
    await page.evaluate(value => window.showInvitation(value), kind);
    await expect(link).toBeHidden();
    await expect(banner.locator(".hud-meet-link")).toBeVisible({ visible: kind === "both" });
    await dismiss.focus();
    await visible(dismiss);
    if (kind === "both") {
      await page.keyboard.press("Shift+Tab");
      await visible(banner.locator(".hud-meet-link"));
    }
    await page.keyboard.press("Shift+Tab");
    await visible(banner.locator(".hud-meeting-btn"));
  }
  await page.evaluate(() => window.reviewMeeting("Meeting Room A", "restored"));
  await dismiss.focus();
  await visible(dismiss);
  // Dismiss reveals the room prompt before the compact HUD has moved it
  // back up. Wait for the HUD's fit, which schedules the call layout.
  const fits = await page.evaluate(() => window.toolbarFits());
  await page.keyboard.press("Enter");
  await expect(banner).toBeHidden();
  await expect(link).toBeVisible();
  await page.waitForFunction(previous => window.toolbarFits() > previous, fits);
  await link.focus();
  await visible(link);
  assert.deepEqual(await link.boundingBox(), position);

  const actions = inbox.locator("button");
  await expect(actions).toHaveCount(4);
  await actions.first().focus();
  for (let i = 0; i < 4; i++) {
    if (i) await page.keyboard.press("Tab");
    await visible(actions.nth(i));
  }
  await page.keyboard.press("Shift+Tab");
  await visible(actions.nth(2));
  await link.focus();
  await visible(link);
  await page.evaluate(() => { window.endRoomOffer("Bailey"); window.endRoomOffer("Morgan"); });
  await expect(inbox).toBeHidden();
  await visible(link);
  assert.deepEqual(await link.boundingBox(), position);
  assert.equal(await page.evaluate(() => window.result().actions), 0);
  return "Kept the room link and meeting banner clear, with all four choices reachable by keyboard";
}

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
