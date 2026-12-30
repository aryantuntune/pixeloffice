import assert from "node:assert/strict";
import { expect } from "playwright/test";

export async function checkMinimap(page) {
  const button = name => page.getByRole("button", { name, exact: true });
  const canvas = page.locator(".minimap-canvas");
  const compact = page.viewportSize().width === 390;
  if (compact) await button("Expand minimap").click();
  await expect(canvas).toBeVisible();

  // Measure just the displayed canvas. Leave the real animation frame,
  // ResizeObserver, Team/HUD controls and browser pointer targeting intact.
  const settle = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  await settle();
  await canvas.evaluate(canvas => {
    const ctx = canvas.getContext("2d");
    const copy = ctx.drawImage.bind(ctx);
    window.paintCount = 0;
    ctx.drawImage = (...args) => { window.paintCount++; copy(...args); };
  });
  const count = () => page.evaluate(() => window.paintCount);
  const burst = side => page.evaluate(side => window.result().move(side), side);

  await burst("left");
  await settle();
  assert.equal(await count(), 1, "one copy for a visible burst");

  await button(compact ? "Open team & events panel" : "Hide HUD").click();
  await expect(canvas).toBeHidden();
  await settle();
  const hidden = await count();
  await burst("right");
  await settle();
  assert.equal(await count(), hidden, "no copies while covered");

  await button(compact ? "Close team & events panel" : "Show HUD").click();
  await expect(canvas).toBeVisible();
  await settle();
  assert(await count() > hidden, "reopening wakes Map without another burst");
  // Read the center color from the actual bitmap, independently of the
  // coordinate transform used by the component to place and pick players.
  const focusDot = () => canvas.evaluate(canvas => {
    const { width, height } = canvas;
    const pixels = canvas.getContext("2d").getImageData(0, 0, width, height).data;
    const [red, green, blue] = window.result().color.match(/[a-f0-9]{2}/gi).map(pair => parseInt(pair, 16));
    const i = pixels.findIndex((v, i) =>
      i % 4 === 0 && v === red && pixels[i + 1] === green && pixels[i + 2] === blue);
    if (i < 0) throw Error("missing Focus marker");
    const x = (i / 4) % width;
    return {
      side: x < width / 2 ? "left" : "right",
      position: { x: (x + 0.5) * canvas.clientWidth / width,
        y: (Math.floor(i / 4 / width) + 0.5) * canvas.clientHeight / height },
    };
  });
  const { side, position: dot } = await focusDot();
  assert.equal(side, "right", "stale marker after reopening");
  // Queue the next move just before the real click reaches the minimap.
  await canvas.evaluate(canvas => {
    canvas.addEventListener("click", () => window.result().move("left"), { capture: true, once: true });
  });
  await canvas.click({ position: dot });
  assert.deepEqual(await page.evaluate(() => window.result().located), ["peer"]);
  await settle();
  assert.equal((await focusDot()).side, "left");
  await canvas.click({ position: dot });
  assert.deepEqual(await page.evaluate(() => window.result().located), ["peer"],
    "only the click before repaint selects the originally painted peer");
  return "visible burst batched, covered Map idle, fresh Focus dot picked only until repaint";
}
