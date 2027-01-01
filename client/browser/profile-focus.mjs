import assert from "node:assert/strict";

// Native top-layer inertness, Tab navigation and disclosure layout need a real browser.
export async function checkProfileFocus(page) {
  const key = value => page.keyboard.press(value);
  const focused = selector => page.locator(selector).evaluate(el => el === document.activeElement);
  const state = () => page.evaluate(() => window.result());
  const dialog = page.getByRole("dialog", { name: "Edit profile" });
  await page.locator("#hud-root > button").first().focus();
  await key("Enter");
  assert(await dialog.evaluate(el => el.matches(":modal")));
  await page.locator("#hud-root > button").last().focus();
  assert(await focused(".login-input"), "the background cannot take focus");
  await key("Shift+Tab");
  assert(await focused(".profile-logout"));
  await key("Enter"); // The fixture declines logout.
  assert(await focused(".profile-logout"));
  await key("Tab");
  assert(await focused(".login-input"));
  await key("Tab");
  assert(await focused(".login-select"));
  for (const swatch of await dialog.locator(".login-swatch").all()) {
    await key("Tab");
    assert(await swatch.evaluate(el => el === document.activeElement));
  }
  await key("Tab");
  assert(await focused("summary"));
  await key("Enter");
  await page.setViewportSize({ width: 740, height: 360 });
  await page.waitForFunction(() => {
    const summary = document.querySelector("summary");
    const card = summary.closest(".login-card");
    const rect = summary.getBoundingClientRect();
    const top = card.getBoundingClientRect().top + card.clientTop;
    const style = getComputedStyle(summary);
    const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    return document.activeElement === summary && ring > 0 && rect.top - ring >= top &&
      rect.bottom + ring <= top + card.clientHeight;
  });
  await key("Tab");
  assert(await focused("details input"));
  await key("Enter");
  await key("Tab");
  assert(await focused("details button"));
  assert.deepEqual(await state(), { locked: true, actions: 0 });
  await key("Escape");
  await dialog.waitFor({ state: "detached" });
  assert(await focused("#hud-root > button:first-child"));
  assert.deepEqual(await state(), { locked: false, actions: 0 });
  return "inert background, tab loop, declined logout, visible disclosure after rotation, return to opener";
}
