import assert from "node:assert/strict";
import { buffer } from "node:stream/consumers";

export async function checkFloorPicture(page) {
  const files = page.locator('[data-id="files"] summary');
  const tool = name => page.locator('[data-tool="' + name + '"]');
  const picture = tool("picture");
  const hint = page.locator("#ms-hint");
  const select = page.getByRole("combobox", { name: "Find an object" });
  const inspector = async () => {
    if (!await select.isVisible()) await page.locator('[data-id="drawer"]').click();
    await select.waitFor();
  };
  const received = [];
  page.on("download", file => received.push(file.suggestedFilename()));

  async function download(png) {
    await files.click();
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      png ? picture.press("Enter") : tool("export").click(),
    ]);
    assert.equal(file.suggestedFilename(), png ? "floor-plan.png" : "office-layout.json");
    assert.equal(await file.failure(), null);
    const data = await buffer(await file.createReadStream());
    assert.equal(await hint.textContent(), (png ? "PNG" : "JSON") + " download requested.");
    if (!png) return JSON.parse(data.toString());
    assert.ok(await files.evaluate(el => document.activeElement === el && !el.parentElement.open));
    assert.equal(data.subarray(0, 16).toString("hex"), "89504e470d0a1a0a0000000d49484452");
    // Full 20 × 12 floor at 32 px per tile plus the 80 px title.
    assert.deepEqual([data.readUInt32BE(16), data.readUInt32BE(20)], [640, 464]);
    return data;
  }

  await page.getByText("Live v1", { exact: true }).waitFor();
  const original = await download(true);
  assert.deepEqual(await page.evaluate(() => window.result()), { reads: 1, unexpected: 0, dirty: false });
  await inspector();
  await select.selectOption({ label: "Rug · 2, 2" });
  const selected = await select.inputValue();
  assert.ok(selected);
  await page.locator('[data-id="inspector"] input[name="X"]').fill("5");
  await page.locator('[data-id="inspector"] button[name="apply"]').click();
  const before = await download(false);
  assert.equal(before.floors[0].furniture[0].x, 5);
  const edited = await download(true);
  assert.ok(!original.equals(edited), "Moving the rug should change the picture");
  assert.deepEqual(await download(false), before);
  await inspector();
  assert.equal(await select.inputValue(), selected);
  assert.equal(await select.locator("option:checked").textContent(), "Rug · 5, 2");

  // Delay just one native encoder result. Undo and redo can restore the same
  // plan reference, but the intervening edit still retires this request.
  await page.evaluate(() => {
    const canvas = HTMLCanvasElement.prototype;
    const encode = canvas.toBlob;
    canvas.toBlob = function (callback, ...args) {
      canvas.toBlob = encode;
      encode.call(this, blob => { window.finishPicture = () => callback(blob); }, ...args);
    };
  });
  await files.click();
  await picture.click();
  await page.waitForFunction(() => !!window.finishPicture);
  assert.ok(await picture.isDisabled());
  assert.equal(await picture.getAttribute("aria-busy"), "true");
  await tool("undo").click();
  await tool("redo").click();
  await page.evaluate(() => window.finishPicture());
  await page.waitForFunction(() => document.querySelector('[data-tool="picture"]').getAttribute("aria-busy") === "false");
  assert.doesNotMatch(await hint.textContent(), /PNG download requested/);
  assert.ok(edited.equals(await download(true)), "Redo should restore the edited picture");
  const pair = ["floor-plan.png", "office-layout.json"];
  assert.deepEqual(received, [...pair, ...pair, "floor-plan.png"]);
  assert.deepEqual(await page.evaluate(() => window.result()), { reads: 1, unexpected: 0, dirty: true });
  return "3 native 640×464 PNGs, 2 matching JSONs, File focus, selection, undo/redo discarded late PNG, no save";
}
