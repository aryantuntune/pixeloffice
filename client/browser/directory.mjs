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
export async function checkAdminFields(page) {
  const panel = page.locator(".admin-panel");
  const close = page.locator(".admin-close");
  const trigger = page.locator(".admin-trigger");
  const tab = name => page.getByRole("button", { name, exact: true }).click();
  const key = value => page.keyboard.press(value);
  const focused = async (target, direction = "Tab") => {
    await key(direction);
    await expect(target).toBeFocused();
    // WebKit can move the panel several frames after native Tab. Check
    // the entire focused control once its scroll has reached the target.
    const visible = () => target.evaluate(el => {
      const port = el.closest(".admin-panel");
      const top = port.getBoundingClientRect().top + port.clientTop;
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      return document.activeElement === el && el.matches(":focus-visible") &&
        style.outlineStyle !== "none" && ring > 0 && box.top - ring >= top - 0.25 &&
        box.bottom + ring <= top + port.clientHeight + 0.25 &&
        el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
    const name = await target.evaluate(el => el.placeholder || el.textContent || el.type);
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
  await page.evaluate(() => window.replyDirectory(200));
  const today = panel.getByRole("button", { name: "Today", exact: true });
  const tomorrow = panel.getByRole("button", { name: "Tomorrow", exact: true });
  await panel.getByRole("combobox", { name: "Invite" }).focus();
  await focused(duration, "Shift+Tab");
  await focused(tomorrow, "Shift+Tab");
  await focused(today, "Shift+Tab");
  await focused(tomorrow);
  await focused(duration);
  await close.click();
  await expect(trigger).toBeFocused();
  assert.deepEqual(await page.evaluate(() => window.result()), { pending: 0, completed: 1, unexpected: 0 });
  return "Complete focus rings, retained event and multiline drafts, one directory read and no submissions";
}
