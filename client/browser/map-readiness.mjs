import assert from "node:assert/strict";

export async function checkMapReadiness(page) {
  const read = () => page.evaluate(() => window.result.read());
  const change = action => page.evaluate(name => window.result[name](), action);
  const plaque = page.locator(".map-plaque");
  const message = plaque.getByRole("status");
  const retry = plaque.getByRole("button", { name: "Retry loading" });
  const tour = page.locator(".onboard-callout");
  const canvas = page.locator("#game-root canvas");
  await message.getByText("Floor 2").waitFor();
  assert.equal(await message.innerText(), "Opening map…\nFloor 2");
  assert.equal(await message.getAttribute("aria-atomic"), "true");
  assert.equal(await canvas.isHidden(), true);
  assert.equal((await read()).loads, 1);
  await change("startTour");
  assert.equal(await tour.isHidden(), true);
  await change("fail");
  await retry.waitFor();
  assert.equal(await message.innerText(), "Map unavailable");
  assert.equal(await tour.isHidden(), true);
  assert.equal(await retry.evaluate(button => {
    const r = button.getBoundingClientRect();
    const game = document.getElementById("game-root").getBoundingClientRect();
    if (r.height < 44 || r.left < game.left || r.top < game.top ||
        r.right > game.right || r.bottom > game.bottom) return false;
    for (const x of [0.1, 0.5, 0.9]) for (const y of [0.1, 0.5, 0.9]) {
      if (document.elementFromPoint(r.left + x * r.width, r.top + y * r.height) !== button) return false;
    }
    return true;
  }), true);

  await retry.focus();
  await page.keyboard.press("Enter");
  await message.getByText("Floor 2").waitFor();
  const reloading = await read();
  assert.equal(reloading.loads, 2);
  assert.match(reloading.focus, /hud-toggle-btn/);
  assert.equal(await retry.count(), 0);
  await change("succeed");
  await page.waitForFunction(() => window.result.read().canFinish);
  assert.equal(await canvas.isHidden(), true);
  assert.equal((await read()).floor, undefined);
  assert.equal(await message.innerText(), "Opening map…\nFloor 2");
  const first = await page.evaluate(() => {
    window.result.finish();
    return getComputedStyle(document.querySelector("#game-root canvas")).visibility;
  });
  assert.equal(first, "visible");
  assert.equal(await message.innerText(), "");
  assert.equal(await canvas.isVisible(), true);
  assert.equal((await read()).floor, "floor-2");
  await tour.waitFor();
  assert.match((await read()).focus, /hud-toggle-btn/);
  return "Pending through response, reachable retry, focus restored, then the accepted map and tour";
}
