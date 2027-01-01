import assert from "node:assert/strict";
import { expect } from "playwright/test";

// Native disabled buttons lose focus in a browser, even when a DOM shim keeps it.
export async function checkDirectory(page) {
  await page.locator(".admin-trigger").click();
  const button = page.getByRole("button", { name: "Refresh", exact: true });
  const region = page.locator(".admin-users-table, .admin-participants-list");
  const reply = status => page.evaluate(value => window.replyDirectory(value), status);
  let completed = 0;

  for (const tab of ["Users", "Meetings"]) {
    await page.getByRole("button", { name: tab, exact: true }).click();
    await expect(region).toHaveAttribute("aria-busy", "true");
    await reply(200);
    completed++;
    await expect(region).toContainText("Taylor");
    const selected = region.getByRole("checkbox");
    if (tab === "Meetings") await selected.check();

    await button.focus();
    await page.keyboard.press("Enter");
    await expect(button).toBeFocused();
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await expect(region).toHaveAttribute("aria-busy", "true");
    await page.keyboard.press("Enter");
    await button.evaluate(el => el.click());
    await page.keyboard.down("Space");
    await reply(503);
    completed++;
    await expect(button).toHaveAttribute("aria-disabled", "false");
    await page.keyboard.up("Space");
    await expect(button).toBeFocused();
    await expect(page.getByRole("status").filter({ hasText: "Could not load" })).toBeVisible();
    assert.deepEqual(await page.evaluate(() => window.result()), { pending: 0, completed, unexpected: 0 });

    await page.keyboard.press("Space");
    await expect(region).toHaveAttribute("aria-busy", "true");
    await reply(200);
    completed++;
    await expect(region).toHaveAttribute("aria-busy", "false");
    await expect(button).toBeFocused();
    await expect(region).toContainText("Taylor");
    if (tab === "Meetings") await expect(selected).toBeChecked();

    await page.keyboard.press("Enter");
    await page.keyboard.press("Shift+Tab");
    const previous = await page.evaluateHandle(() => document.activeElement);
    await reply(200);
    completed++;
    await expect(region).toHaveAttribute("aria-busy", "false");
    assert.equal(await previous.evaluate(el => el === document.activeElement && el !== document.body), true);
    await expect(button).not.toBeFocused();
    await previous.dispose();
    assert.deepEqual(await page.evaluate(() => window.result()), { pending: 0, completed, unexpected: 0 });
  }
  // Two people with the same visible label, one with two live sessions.
  await region.getByRole("checkbox").uncheck();
  await button.click();
  await page.evaluate(() => window.replyDirectory(200, "distinct"));
  completed++;
  const choices = region.getByRole("checkbox");
  await expect(choices).toHaveCount(3);
  await expect(choices.nth(0)).toHaveAccessibleName("Alex Chen · Engineering Area · Studio");
  await expect(choices.nth(1)).toHaveAccessibleName("Alex Chen · Engineering Area · Library");
  await expect(choices.nth(2)).toHaveAccessibleName("Alex Chen · Product");
  assert(!await region.evaluate(el => el.outerHTML.includes("private-")));
  await choices.nth(1).focus();
  await page.keyboard.press("Space");
  await expect(choices.nth(1)).toBeChecked();
  await page.getByRole("button", { name: "Schedule meeting", exact: true }).click();
  await expect(region).toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => window.replyDirectory(200, "tied"));
  completed++;
  await expect(page.getByRole("status").filter({ hasText: "Participant details changed" })).toBeFocused();
  await expect(choices.nth(0)).toBeDisabled();
  await expect(choices.nth(1)).toBeChecked();
  await expect(choices.nth(1)).toBeEnabled();
  await expect(choices.nth(0)).toHaveAccessibleName(/Can’t tell these colleagues apart/);
  await choices.nth(1).focus();
  await page.keyboard.press("Space");
  await expect(choices.nth(1)).toBeDisabled();
  await expect(page.getByRole("combobox", { name: "Invite", exact: true })).toBeFocused();
  assert.deepEqual(await page.evaluate(() => window.result()), { pending: 0, completed, unexpected: 0 });
  return "Users and Meetings retain focus on retry and honor Tab. Changed recipients block scheduling before any write.";
}

// A center hit alone misses the bottom or top of a clipped focus ring.
function completeFocus(el) {
  const box = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
  const ports = [el.closest(".admin-panel")];
  const list = el.closest(".admin-participants-list");
  let name = box;
  if (list) {
    ports.push(list);
    const row = el.closest("label");
    const range = document.createRange();
    range.selectNodeContents(row.querySelector("span"));
    name = range.getBoundingClientRect();
    // A flex row can shrink until its text overlaps the next choice,
    // even when the outline and the text both fit in the scrollports.
    const bounds = row.getBoundingClientRect();
    if (name.top < bounds.top - 0.25 || name.bottom > bounds.bottom + 0.25) return false;
    if (row.nextElementSibling && bounds.bottom > row.nextElementSibling.getBoundingClientRect().top + 0.25) return false;
    for (const x of [0.2, 0.5, 0.8]) {
      for (const y of [0.2, 0.5, 0.8]) {
        if (!el.contains(document.elementFromPoint(box.x + x * box.width, box.y + y * box.height))) return false;
      }
    }
  }
  const fits = ports.every(port => {
    const top = port.getBoundingClientRect().top + port.clientTop;
    return Math.min(box.top - ring, name.top) >= top - 0.25 &&
      Math.max(box.bottom + ring, name.bottom) <= top + port.clientHeight + 0.25;
  });
  return document.activeElement === el && el.matches(":focus-visible") &&
    style.outlineStyle !== "none" && ring > 0 && fits &&
    el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
}

export async function checkAdminFields(page) {
  const panel = page.locator(".admin-panel");
  const close = page.locator(".admin-close");
  const trigger = page.locator(".admin-trigger");
  const tab = name => page.getByRole("button", { name, exact: true }).click();
  const key = value => page.keyboard.press(value);
  const focused = async (target, direction = "Tab") => {
    await key(direction);
    await expect(target).toBeFocused();
    // Hold the participant through native scrolling. A brief hit on the
    // first frame can hide a clipped row after the outer panel moves.
    await target.evaluate(async el => {
      if (!el.closest(".admin-participants-list")) return;
      for (let frame = 0; frame < 6; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
    });
    const visible = () => target.evaluate(completeFocus);
    const name = await target.evaluate(el => el.placeholder || el.textContent || el.closest(".admin-check")?.textContent || el.type);
    await expect.poll(visible, { message: direction + " clipped " + name, timeout: 2000 }).toBe(true);
  };

  await trigger.click();
  const title = panel.getByPlaceholder("Event title");
  const duration = panel.getByRole("spinbutton");
  const submit = panel.locator(".admin-submit");
  await panel.getByRole("combobox").focus();
  await focused(title);
  await page.keyboard.type("Team check-in");
  await focused(duration);
  await focused(submit);
  await focused(duration, "Shift+Tab");
  await focused(title, "Shift+Tab");

  await tab("Broadcast");
  const message = panel.getByRole("textbox");
  await message.focus();
  await focused(submit);
  await focused(message, "Shift+Tab");
  const draft = "One\nTwo\nThree\nFour\nFive\nSix";
  await page.keyboard.insertText(draft);
  await key("Control+End");
  await focused(submit);
  await focused(message, "Shift+Tab");
  await expect(message).toHaveValue(draft);

  // A pointer can focus a textarea with a visible ring. Clicking the
  // portion left in view after a manual scroll must keep that position.
  const offset = await panel.evaluate(port => {
    port.scrollTop = port.scrollHeight;
    return port.scrollTop;
  });
  await key("Tab");
  await expect(submit).toBeFocused();
  const point = await message.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const top = el.closest(".admin-panel").getBoundingClientRect().top;
    return { x: rect.left + 19, y: Math.max(rect.top, top) + 5 };
  });
  await page.mouse.click(point.x, point.y);
  await expect(message).toBeFocused();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await panel.evaluate(port => port.scrollTop), offset);
  await expect(message).toHaveValue(draft);

  await tab("Events");
  await expect(title).toHaveValue("Team check-in");
  await tab("Broadcast");
  await expect(message).toHaveValue(draft);
  await tab("Meetings");
  await page.evaluate(() => window.replyDirectory(200, "long"));
  const today = panel.getByRole("button", { name: "Today", exact: true });
  const tomorrow = panel.getByRole("button", { name: "Tomorrow", exact: true });
  const compare = panel.locator("summary").filter({ hasText: "Compare another time zone" });
  const invite = panel.getByRole("combobox", { name: "Invite" });
  const refresh = panel.getByRole("button", { name: "Refresh", exact: true });
  const people = panel.getByRole("checkbox");
  await expect(people).toHaveCount(12);
  await expect(people.nth(4)).toHaveAccessibleName(/Alexandria Montgomery.*Area.*Main Collaboration Zone/);
  await expect(people.nth(5)).toHaveAccessibleName(/Alexandria Montgomery.*Area.*Workshop East/);
  await invite.focus();
  await focused(duration, "Shift+Tab");
  await focused(compare, "Shift+Tab");
  await focused(tomorrow, "Shift+Tab");
  await focused(today, "Shift+Tab");
  await focused(tomorrow);
  await focused(compare);
  await focused(duration);
  await focused(invite);
  await focused(refresh);
  for (let index = 0; index < 12; index++) {
    await focused(people.nth(index));
    if (index === 6) await key("Space");
  }
  await focused(submit);
  for (let index = 11; index >= 0; index--) await focused(people.nth(index), "Shift+Tab");
  await focused(refresh, "Shift+Tab");
  await expect(people.nth(6)).toBeChecked();
  await expect(panel.locator("input:checked")).toHaveCount(1);
  await expect(people.nth(6)).toHaveAccessibleName(/Neelam Ghosh/);
  await close.click();
  await expect(trigger).toBeFocused();
  assert.deepEqual(await page.evaluate(() => window.result()), { pending: 0, completed: 1, unexpected: 0 });
  return "Complete focus rings, nested audience in both directions, retained drafts, one read and no submissions";
}

export async function checkAdminResize(page) {
  const compact = page.viewportSize();
  const wide = { width: 1440, height: 900 };
  const panel = page.locator(".admin-panel");
  const button = name => page.getByRole("button", { name, exact: true });
  const shrink = async (target, direction = "Tab") => {
    await page.keyboard.press(direction);
    await expect(target).toBeFocused();
    const original = await target.elementHandle();
    for (const size of [compact, wide]) {
      await page.setViewportSize(size);
      await expect.poll(() => original.evaluate(completeFocus), { timeout: 2000 }).toBe(true);
      // WebKit can update the visible viewport before the dialog reflows.
      await page.evaluate(async () => {
        for (let i = 0; i < 6; i++) await new Promise(resolve => requestAnimationFrame(resolve));
      });
      assert(await original.evaluate(completeFocus), "Focus clipped after layout at " + size.width);
      assert.equal(await page.evaluate(() => document.scrollingElement.scrollTop), 0);
    }
    await original.dispose();
  };
  await page.setViewportSize(wide);
  await page.locator(".admin-trigger").click();
  const submit = panel.locator(".admin-submit");
  const duration = panel.getByRole("spinbutton");
  await panel.getByPlaceholder("Event title").fill("Team coffee");
  await duration.focus();
  await shrink(submit);
  await shrink(duration, "Shift+Tab");
  await button("Broadcast").click();
  const message = panel.getByRole("textbox");
  await message.fill("One\nTwo\nThree\nFour");
  await shrink(submit);
  await shrink(message, "Shift+Tab");
  await expect(message).toHaveValue("One\nTwo\nThree\nFour");
  await button("Meetings").click();
  await page.evaluate(() => window.replyDirectory(200, "long"));
  const room = panel.locator(".admin-room-control select");
  await expect(room).toBeEnabled();
  await room.selectOption("1");
  await duration.focus();
  await shrink(room);
  await shrink(panel.getByRole("combobox", { name: "Invite" }));
  await shrink(button("Refresh"));
  const people = panel.getByRole("checkbox");
  await expect(people).toHaveCount(12);
  await shrink(people.first());
  await people.nth(3).focus();
  await shrink(people.nth(4));
  await page.keyboard.press("Space");
  await people.nth(10).focus();
  await shrink(people.last());
  await shrink(submit);
  await shrink(people.last(), "Shift+Tab");
  await expect(people.nth(4)).toBeChecked();
  await expect(panel.locator("input:checked")).toHaveCount(1);
  await expect(room).toHaveValue("1");
  await button("Events").click();
  await expect(panel.getByPlaceholder("Event title")).toHaveValue("Team coffee");
  await button("Close").click();
  assert.deepEqual(await page.evaluate(() => window.result()), { pending: 0, completed: 1, unexpected: 0 });
  return "Same focus through shrink and restore, selected room and audience, retained drafts, no submission";
}
