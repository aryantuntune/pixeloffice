import assert from "node:assert/strict";

export async function checkFloorRecovery(page) {
  const panel = page.getByRole("dialog", { name: "Settings" });
  const toggle = panel.getByRole("checkbox", { name: "Sync my floor" });
  const retry = panel.getByRole("button", { name: "Retry moving to detected floor" });
  const status = panel.locator(".settings-sync-state");
  const check = panel.getByRole("button", { name: "Check network again" });
  const read = () => page.evaluate(() => window.result());
  const show = (paired, retryLanding) => page.evaluate(({ paired, retryLanding }) => window.result({
    status: "detected", code: "", consentId: 1, canCheck: true, canPair: true, paired, retryLanding,
  }), { paired, retryLanding });
  const focused = async target => {
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const visible = await target.evaluate(el => {
      const panel = el.closest(".settings-pop");
      const bounds = panel.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const message = panel.querySelector(".settings-sync-state").getBoundingClientRect();
      return document.activeElement === el && el.matches(":focus-visible") &&
        box.top - 4 >= bounds.top && box.bottom + 4 <= bounds.bottom &&
        message.top >= bounds.top && message.bottom <= bounds.bottom && panel.scrollWidth <= panel.clientWidth &&
        el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
    assert.ok(visible, "The focused control and its explanation must fit in Settings");
  };

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await toggle.focus();
  await page.keyboard.press("Space");
  await show(false, 1);
  assert.match(await status.textContent(), /Network check complete.*full/);
  assert.ok(await check.isVisible());
  await page.keyboard.press("Tab");
  await focused(retry);
  await page.keyboard.press("Enter");
  assert.equal(await retry.getAttribute("aria-disabled"), "true");
  await show(false);
  assert.ok(await retry.isHidden());
  await focused(status);

  const helper = panel.locator(".settings-wifi summary");
  await helper.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await show(true, 2);
  assert.match(await status.textContent(), /Wi-Fi helper connected.*full/);
  assert.ok(await check.isHidden());
  await toggle.focus();
  await page.keyboard.press("Tab");
  await focused(retry);
  await page.keyboard.down("Enter");
  await show(true, 3);
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await focused(retry);
  await page.keyboard.press("Space");
  await show(true);
  await focused(status);
  assert.ok(await retry.isHidden());
  assert.deepEqual(await read(), {
    checks: 0, actions: 0, sent: [
      { enabled: true, consentId: 1 },
      { enabled: true, consentId: 1, retryLanding: 1 },
      { enabled: true, consentId: 1, request: "pair" },
      { enabled: true, consentId: 1, retryLanding: 2 },
      { enabled: true, consentId: 1, retryLanding: 3 },
    ],
  });
  return "Paired and network retry, one action per press, visible explanation and focus handoff";
}
