import assert from "node:assert/strict";

export async function checkKeyboardReference(page) {
  const gear = page.getByRole("button", { name: "Settings", exact: true });
  const settings = page.getByRole("dialog", { name: "Settings" });
  // The disclosure must also be closed when the dialog leaves the accessibility tree.
  const guide = page.locator(".settings-pop .settings-keyboard");
  const summary = guide.locator("summary");
  const tour = settings.getByRole("button", { name: "Show tour again" });
  const read = () => page.evaluate(() => ({ actions: window.result().actions, reading: window.result().reading }));
  const settled = () => page.evaluate(() => new Promise(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const visible = async target => {
    await settled();
    const fits = await target.evaluate(el => {
      const menu = el.closest(".settings-pop");
      const bounds = menu.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const css = getComputedStyle(el);
      const ring = parseFloat(css.outlineWidth) + parseFloat(css.outlineOffset);
      return document.activeElement === el && el.matches(":focus-visible") &&
        css.outlineStyle === "solid" && box.top - ring >= bounds.top &&
        box.bottom + ring <= bounds.bottom && menu.scrollWidth <= menu.clientWidth &&
        el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
    assert.equal(fits, true);
  };

  await gear.click();
  assert.equal(await guide.evaluate(el => el.open), false);
  await tour.focus();
  await page.keyboard.press("Shift+Tab");
  await visible(summary);
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await visible(summary);
  assert.equal(await guide.evaluate(el => el.open), true);
  assert.deepEqual(await read(), { actions: 0, reading: true });
  assert.deepEqual(await guide.locator(".settings-reactions span").allTextContents(),
    ["1 Wave", "2 Thumbs up", "3 Coffee", "4 Heart"]);
  assert.equal(await guide.locator("dd").first().evaluate(el => {
    const r = el.getBoundingClientRect(), panel = el.closest(".settings-pop").getBoundingClientRect();
    return r.top >= panel.top && r.bottom <= panel.bottom;
  }), true);
  for (const key of ["1", "2", "3", "4", "e", "w"]) await page.keyboard.press(key);
  assert.deepEqual(await read(), { actions: 0, reading: true });
  const original = page.viewportSize();
  if (original.width === 1440) {
    await page.setViewportSize({ width: 740, height: 360 });
    await visible(summary);
    assert.deepEqual(await read(), { actions: 0, reading: true });
    await page.setViewportSize(original);
    await visible(summary);
  }
  await page.keyboard.press("Tab");
  await visible(tour);
  await page.keyboard.press("Shift+Tab");
  await visible(summary);
  await page.keyboard.press("Space");
  assert.equal(await guide.evaluate(el => el.open), false);
  await page.keyboard.press("Escape");
  assert.equal(await settings.isHidden(), true);
  assert.equal(await gear.evaluate(el => document.activeElement === el), true);
  assert.deepEqual(await read(), { actions: 0, reading: false });

  await gear.click();
  await summary.click();
  await page.waitForFunction(() => window.result().reading);
  await page.evaluate(() => window.result().endSession());
  assert.equal(await settings.isHidden(), true);
  assert.equal(await guide.evaluate(el => el.open), false);
  assert.deepEqual(await read(), { actions: 0, reading: false });
  return "Native disclosure, held activation, no sends, reachable tour and retired session";
}
