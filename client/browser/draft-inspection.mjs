import assert from "node:assert/strict";

export async function checkDraftInspection(page) {
  const tool = id => page.locator('[data-tool="' + id + '"]');
  const workspace = page.locator(".ms-stage canvas");
  const inventory = page.getByRole("combobox", { name: "Find an object" });
  const panel = page.locator(".ms-drafts");
  const button = name => panel.getByRole("button", { name, exact: true });
  const inspect = button("Inspect draft");
  const back = button("Back to drafts");
  const picker = panel.getByRole("combobox", { name: "Floor", exact: true });
  const picture = panel.locator(".ms-draft-picture");
  const state = action => page.evaluate(action => window.result(action), action);
  const workingPlan = () => page.evaluate(async () => {
    // The surface reports the zoom and paints on the next animation frame.
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    const value = id => document.querySelector('[data-id="' + id + '"]');
    const canvas = document.querySelector(".ms-stage canvas");
    return {
      floor: value("floor").value, object: value("items").value, state: value("state").textContent,
      zoom: value("zoom").textContent, undo: !document.querySelector('[data-tool="undo"]').disabled,
      redo: !document.querySelector('[data-tool="redo"]').disabled, pixels: canvas.toDataURL(),
    };
  });
  const focused = async control => {
    assert(await control.evaluate(el => {
      const panel = el.closest("dialog");
      const r = el.getBoundingClientRect(), p = panel.getBoundingClientRect();
      return document.activeElement === el && el.matches(":focus-visible") &&
        r.top - 4 >= p.top && r.bottom + 4 <= p.bottom && panel.clientWidth === panel.scrollWidth &&
        el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
  };

  await page.getByText("Live v1", { exact: true }).waitFor();
  if (!await inventory.isVisible()) await page.locator('[data-id="drawer"]').click();
  await inventory.selectOption({ label: "Rug · 2, 2" });
  const position = page.locator('[data-id="inspector"] input[name="X"]');
  for (const value of ["5", "7"]) {
    await position.fill(value);
    await page.locator('[data-id="inspector"] button[name="apply"]').click();
  }
  await tool("undo").click();
  await inventory.selectOption({ label: "Rug · 5, 2" });
  await tool("plus").click();
  await workspace.focus();
  const before = await workingPlan();
  assert(before.object && before.undo && before.redo && before.state === "Unsaved edits");
  await page.keyboard.press("Control+s");
  const saved = panel.getByRole("combobox", { name: "Saved plans" });
  await saved.selectOption("riverside");
  await saved.focus();
  await page.keyboard.press("Tab");
  await focused(inspect);
  await state("hold");
  await page.keyboard.press("Enter");
  await panel.getByText("Reading saved draft…").waitFor();
  assert.equal(await picture.count(), 0);
  assert.equal(await button("Open draft").count(), 0);
  assert.equal((await state()).drafts, 1);
  await state("continue");
  await picture.waitFor();
  assert(await panel.getByText("Draft 7 · ID riverside · Read only").isVisible());
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await focused(back);
  await page.keyboard.press("Tab");
  await focused(picker);
  const ids = await picker.locator("option").evaluateAll(options => options.map(o => o.value));
  assert.equal(ids.length, 3);
  const pictures = new Set();
  for (const id of ids) {
    await picker.selectOption(id);
    const drawn = await picture.evaluate(canvas => {
      const context = canvas.getContext("2d");
      const { width, height } = canvas;
      const pixels = context.getImageData(0, 0, width, height).data;
      return width && height && width <= 2048 && height <= 2048 &&
        pixels[3] === 255 && pixels[pixels.length - 1] === 255 && canvas.toDataURL();
    });
    assert(drawn);
    pictures.add(drawn);
  }
  assert.equal(pictures.size, ids.length);
  assert.deepEqual(await state(), { reads: 1, unexpected: 0, dirty: true, drafts: 1, lists: 1 });
  await page.keyboard.press("Shift+Tab");
  await focused(back);
  await page.keyboard.press("Enter");
  await focused(inspect);
  assert.equal(await picture.count(), 0);
  assert.equal(await saved.inputValue(), "riverside");
  await state("advance");
  await inspect.click();
  await panel.getByText("This draft has changed. Refresh the list before inspecting it.").waitFor();
  assert.equal(await picture.count(), 0);
  await button("Refresh list").click();
  await panel.getByText("Riverside · Draft 8", { exact: true }).first().waitFor({ state: "attached" });
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  const after = await workingPlan();
  assert.equal(after.pixels === before.pixels, true, "Inspection moved or changed the working canvas");
  assert.deepEqual({ ...after, pixels: null }, { ...before, pixels: null });
  assert.deepEqual(await state(), { reads: 1, unexpected: 0, dirty: true, drafts: 2, lists: 2 });
  return "Dirty plan, selection and history retained, three floor pictures, stale revision and refresh";
}
