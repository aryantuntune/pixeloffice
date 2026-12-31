import assert from "node:assert/strict";

// The fixture starts on the central Product aisle with the camera following
// Riley. Derive the two head positions from the actual canvas, including the
// compact HUD offset, at the office's normal 1.5 zoom.
async function head(page, tileX, tileY) {
  return page.locator("#game-root canvas").evaluate((canvas, [x, y]) => {
    const rect = canvas.getBoundingClientRect();
    const zoom = 1.5;
    return {
      x: Math.round(rect.left + rect.width / 2 + (x - 23) * 32 * zoom),
      y: Math.round(rect.top + rect.height / 2 + ((y - 17) * 32 - 13) * zoom),
    };
  }, [tileX, tileY]);
}

export async function checkAvatarProfile(page) {
  const mobile = page.viewportSize().width < 800;
  const read = () => page.evaluate(() => window.result.read());
  const change = action => page.evaluate(action => window.result.change(action), action);
  const checkName = async () => {
    const [name, text] = await page.locator(".profile-name").evaluate(el => [
      getComputedStyle(el).color, getComputedStyle(document.getElementById("hud-root")).color,
    ]);
    assert.equal(name, text, "The closed foreground must leave the profile name legible");
  };
  const settled = () => page.evaluate(() => new Promise(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const tap = async ({ x, y }) => {
    if (mobile) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
    await settled();
  };
  const close = async () => {
    await page.keyboard.press("Escape");
    await settled();
    const state = await read();
    assert.equal(state.open, false);
    assert.equal(state.locked, false);
    assert.equal(state.focus, mobile ? "hud-sidebar-toggle" : "roster-info-btn");
  };

  const canvas = page.locator("#game-root canvas");
  await canvas.waitFor();
  await settled();
  const a = await head(page, 21, 16);
  const b = await head(page, 25, 16);
  for (const [point, name] of [[a, "Ari"], [b, "Bea"]]) {
    await tap(point);
    const state = await read();
    assert.equal(state.name, name);
    await checkName();
    assert.equal(state.open, true);
    assert.equal(state.locked, true);
    assert.equal(state.focus, "profile-close");
    assert.equal(state.actions, 0);
    assert.equal(await page.getByRole("button", { name: "Wave to this floor" }).count(), 1);
    assert.equal(await page.locator(".profile-call-btn").count(), 2);
    await close();
  }

  // Use the actual Team Info control and check the same card and return path.
  await change("game");
  await page.locator(".game-foreground[open]").waitFor();
  await change("endGame");
  await page.locator(".game-foreground[open]").waitFor({ state: "detached" });
  if (mobile) await page.locator(".hud-sidebar-toggle").click();
  const info = page.getByRole("button", { name: "Open profile for Ari, Design" });
  await info.press("Enter");
  assert.equal((await read()).name, "Ari");
  await checkName();
  await page.keyboard.press("Escape");
  // The compact drawer folds when focus moves to the modal. Its visible
  // Team toggle owns the return, while desktop keeps the exact row.
  if (mobile) {
    assert.equal((await read()).focus, "hud-sidebar-toggle");
    assert.equal(await page.locator(".hud-sidebar").isHidden(), true);
  } else assert.equal(await info.evaluate(el => document.activeElement === el), true);
  await settled();

  // The self editor remains a separate two-press gesture.
  const self = await head(page, 23, 17);
  if (mobile) {
    await page.touchscreen.tap(self.x, self.y);
    await page.touchscreen.tap(self.x, self.y);
  } else await page.mouse.dblclick(self.x, self.y);
  await page.locator("dialog.profile-overlay[open]").waitFor();
  assert.equal((await read()).edits, 1);
  assert.equal((await read()).editing, true);
  await page.keyboard.press("Escape");
  await settled();
  assert.equal((await read()).editing, false);

  // Retire the pressed sprite and reuse its ID at the same position.
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await change("replace");
  await page.mouse.up();
  await settled();
  assert.equal((await read()).open, false);
  await change("stackBot");
  await settled();
  await tap(a);
  assert.equal((await read()).open, false);
  await change("hideBot");
  await settled();
  await tap(a);
  assert.equal((await read()).name, "New Ari");
  await close();
  await change("stack");
  await settled();
  await tap(a);
  assert.equal((await read()).open, false);
  assert.equal((await read()).actions, 0);
  return "direct profile, readable names after a game, Team return, self edit, replacement, hidden NPC and ambiguous stack";
}
