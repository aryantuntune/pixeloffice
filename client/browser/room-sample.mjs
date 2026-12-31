import assert from "node:assert/strict";

export async function checkRoomSample(page) {
  await page.getByText("Live v1", { exact: true }).waitFor();
  await page.locator('[data-tool="add"]').click();
  await page.getByRole("button", { name: /Room or area/ }).click();
  const dialog = page.getByRole("dialog", { name: "Add room", exact: true });
  const canvas = dialog.locator(".ms-sample canvas");
  const type = dialog.getByLabel("Room type");
  const sample = async () => {
    await canvas.waitFor();
    const pixels = await canvas.evaluate(el => {
      const { width, height } = el;
      const ctx = el.getContext("2d");
      // A fractional tile scale can leave a partial outer pixel.
      const interior = ctx.getImageData(1, 1, width - 2, height - 2).data;
      const gap = interior.some((byte, i) => i % 4 === 3 && byte !== 255);
      return { gap, ground: Array.from(ctx.getImageData(5, 5, 1, 1).data) };
    });
    assert.ok(!pixels.gap, "The room interior must stay opaque");
    return pixels.ground;
  };

  await sample();
  await type.selectOption("coffee");
  const coffee = await sample();
  // In the 7 × 5 preset, the machine occupies tile (3, 1). Its clear
  // left edge must show the same cabinet as the adjacent counter tile.
  const [counter, edge, machine] = await canvas.evaluate(el => {
    const ctx = el.getContext("2d");
    const unit = el.width / 7;
    return [2.95, 3.04, 3.5].map(x => Array.from(ctx.getImageData(x * unit, 1.48 * unit, 1, 1).data));
  });
  assert.deepEqual(edge, counter);
  assert.notDeepEqual(machine, counter);

  await type.selectOption("team");
  const team = dialog.locator("label").filter({ hasText: /^Team/ }).locator("select");
  await team.selectOption("Engineering");
  const first = await sample();
  await team.selectOption("Design");
  assert.notDeepEqual(await sample(), first);
  assert.notDeepEqual(first, coffee);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.result()), { reads: 1, unexpected: 0, dirty: false });
  return "Opaque room samples, counter under machine, team materials, no draft changes";
}
