import assert from "node:assert/strict";

export async function checkOfficeUpdates(page) {
  const list = page.getByRole("region", { name: "Office updates" });
  const latest = page.getByRole("button", { name: "Show latest office update" });
  const settle = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  const announce = message => page.evaluate(text => window.result(text), message);
  const position = () => list.evaluate(el => ({
    top: el.scrollTop,
    expected: el.scrollHeight - Math.max(el.clientHeight, el.lastElementChild.offsetHeight),
  }));

  await announce(("First bulletin. " + "The weekly review will resume at noon. ".repeat(22)).slice(0, 500));
  await announce(("Later bulletin. " + "This is the reserved planning room. ".repeat(24)).slice(0, 500));
  await settle();
  assert.equal(await list.locator(".toast").count(), 2);
  // Native anchor selection varies with paint timing. Check the effective
  // rule too, even if this resize happens to restore the right position.
  assert(await list.evaluate(el => !CSS.supports("overflow-anchor", "none") ||
    getComputedStyle(el).overflowAnchor === "none"), "the notice list owns its scroll position");
  // Shrink, let the browser clamp the offset as the list grows, then shrink
  // further. An old native scroll anchor must not look like reading back.
  for (const height of [804, 900, 768, 872]) {
    await page.setViewportSize({ width: 1440, height });
    await settle();
    const { top, expected } = await position();
    assert(expected > 1, "the two notices must overflow");
    assert(Math.abs(top - expected) <= 1, `at ${height}px, expected ${expected}, got ${top}`);
    assert(!(await latest.isVisible()));
  }

  await list.focus();
  await page.keyboard.press("Home");
  await latest.waitFor({ state: "visible" });
  // Home may animate past several intermediate positions before reaching zero.
  await page.waitForFunction(() => document.querySelector(".toast-list").scrollTop <= 1);
  await announce("Planning starts at noon.");
  await settle();
  assert((await position()).top <= 1, "preserve a deliberate reading position");
  await latest.press("Enter");
  await settle();
  const { top, expected } = await position();
  assert(Math.abs(top - expected) <= 1);
  assert(await list.evaluate(el => document.activeElement === el));
  assert(!(await latest.isVisible()));
  return "latest follows a resize, Home keeps earlier text, Latest returns focus";
}
