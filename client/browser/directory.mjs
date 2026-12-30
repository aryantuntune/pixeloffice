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
