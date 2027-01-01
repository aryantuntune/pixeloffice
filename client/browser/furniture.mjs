import assert from "node:assert/strict";

// Inspect the native controls and actual text ranges, including cards
// outside the current scrollport. No placement, paste or selection.
function measure() {
  const grid = document.querySelector(".ms-shelf");
  const cards = Array.from(grid.querySelectorAll("button"));
  const range = document.createRange();
  const text = el => {
    range.selectNodeContents(el);
    return range.getBoundingClientRect();
  };
  const issues = [];
  for (const card of cards) {
    const box = card.getBoundingClientRect();
    const art = card.querySelector("canvas").getBoundingClientRect();
    const title = text(card.querySelector("strong"));
    const size = text(card.querySelector("small"));
    if (art.height !== 48 || art.top <= box.top || art.bottom > title.top ||
        title.bottom > size.top || size.bottom >= box.bottom - 1 ||
        [art, title, size].some(r => r.left <= box.left || r.right >= box.right)) {
      issues.push(card.getAttribute("aria-label"));
    }
  }
  const bounds = grid.getBoundingClientRect();
  const last = cards.at(-1).getBoundingClientRect();
  const focus = grid.querySelector('button[aria-pressed="true"]:focus-visible');
  const rect = focus?.getBoundingClientRect();
  return {
    count: cards.length, issues, widthFits: grid.clientWidth >= grid.scrollWidth,
    focusFits: !!rect && rect.top >= bounds.top + 4 && rect.left >= bounds.left + 4 &&
      rect.right <= bounds.right - 4 && getComputedStyle(focus).outlineStyle !== "none",
    endFits: last.bottom <= bounds.bottom - 4 && last.bottom > bounds.top,
  };
}

export async function checkFurniture(page) {
  const shelf = page.locator(".ms-shelf");
  for (const spaced of [false, true]) {
    if (spaced) {
      await page.addStyleTag({ content: ".ms-shell * { line-height: 1.5 !important; letter-spacing: .12em !important; " +
        "word-spacing: .16em !important; } .ms-shell p { margin-bottom: 2em !important; }" });
      // WebKit can report the old rows for a frame after the stylesheet is added.
      await page.waitForFunction(() => {
        const style = getComputedStyle(document.querySelector(".ms-shelf strong"));
        return parseFloat(style.lineHeight) === 1.5 * parseFloat(style.fontSize);
      });
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    }
    await shelf.evaluate(el => { el.scrollTop = 0; });
    const before = await page.evaluate(measure);
    assert.equal(before.count, 24);
    assert.deepEqual(before.issues, []);
    assert.ok(before.widthFits && before.focusFits, JSON.stringify(before));
    await shelf.evaluate(el => { el.scrollTop = el.scrollHeight; });
    assert.ok((await page.evaluate(measure)).endFits);
  }
  await page.getByRole("searchbox").fill("no-such-furniture");
  assert.equal(await shelf.locator("button").count(), 0);
  assert.match(await shelf.innerText(), /No matches/);
  assert.equal(await page.evaluate(() => window.result()), 0);
  return "24 thumbnails, names, dimensions, focus and final card at both spacings";
}

// The wide catalog shows both panes. A resize must retain the actual
// keyboard target, even when the last click chose a different pane.
export async function checkFurnitureReflow(page) {
  const dialog = page.locator(".ms-catalog");
  const button = name => dialog.getByRole("button", { name, exact: true });
  const quantity = dialog.getByLabel("Quantity");
  const search = dialog.getByRole("searchbox", { name: "Search furniture" });
  const change = button("Change item");
  const key = name => page.keyboard.press(name);
  const focused = async target => assert.ok(await target.evaluate(el => el === document.activeElement));
  async function retain(target, step, views) {
    await focused(target);
    const owner = await target.elementHandle();
    for (const [width, height] of views) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.ok(await owner.evaluate(el => el === document.activeElement &&
        el.matches(":focus-visible") && el.getClientRects().length > 0), step + " at " + width);
      assert.equal(await dialog.getAttribute("data-step"), step);
      assert.equal(await page.evaluate(() => window.result()), 0);
    }
    await owner.dispose();
  }

  await focused(button("Chair"));
  await key("Tab");
  await key("ArrowUp");
  await retain(quantity, "options", [[840, 720], [841, 720], [390, 844], [740, 360], [1280, 720]]);
  assert.equal(await quantity.inputValue(), "2");
  await key("Shift+Tab");
  await key("Enter");
  await focused(quantity);
  for (let i = 0; i < 3; i++) await key("Shift+Tab");
  await focused(search);
  await page.keyboard.type("desk");
  await retain(search, "browse", [[390, 844], [841, 720], [740, 360], [1280, 720]]);
  assert.equal(await search.inputValue(), "desk");
  assert.deepEqual(await dialog.locator(".ms-shelf strong").allTextContents(), ["Reception desk", "Desk lamp"]);
  assert.equal(await dialog.locator(".ms-sample strong").textContent(), "Chair");
  assert.equal(await quantity.inputValue(), "2");

  await page.keyboard.type(" lamp");
  await page.setViewportSize({ width: 740, height: 360 });
  await key("Tab");
  await key("Tab");
  await focused(button("Desk lamp"));
  // A retained selection can occupy the height needed by this last card.
  // Keep the whole card and its focus ring visible with a wrapping message.
  const checks = await button("Desk lamp").evaluate(catalogFocus);
  assert.ok(Object.values(checks).every(Boolean), JSON.stringify(checks));
  await key("Shift+Tab");
  await key("Shift+Tab");
  await focused(search);
  await page.setViewportSize({ width: 390, height: 844 });
  await key("Enter");
  await retain(change, "options", [[841, 720], [1280, 720]]);
  await key("Tab");
  await focused(quantity);
  assert.ok(!await change.isVisible());
  await page.setViewportSize({ width: 390, height: 844 });
  await key("Shift+Tab");
  await retain(change, "options", [[1280, 720]]);
  await key("Shift+Tab");
  await focused(button("Desk lamp"));
  assert.ok(!await change.isVisible());
  assert.equal(await page.evaluate(() => window.result()), 0);
  return "Same Quantity, search and Change item controls through reflow; native Tab both ways, no placement";
}

function catalogFocus(el) {
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
  const fits = port => {
    const bounds = port.getBoundingClientRect();
    const top = bounds.top + port.clientTop, left = bounds.left + port.clientLeft;
    return rect.top - ring >= top - 0.5 && rect.bottom + ring <= top + port.clientHeight + 0.5 &&
      rect.left - ring >= left - 0.5 && rect.right + ring <= left + port.clientWidth + 0.5;
  };
  const inner = el.closest(".ms-shelf, .ms-placement-fields");
  return {
    focused: document.activeElement === el && el.matches(":focus-visible"),
    outline: style.outlineStyle !== "none" && ring > 0,
    dialog: fits(el.closest("dialog")),
    pane: !inner || getComputedStyle(inner).overflowY === "visible" || fits(inner),
    hit: el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
    pageStill: document.scrollingElement.scrollTop === 0,
  };
}

// The last tile can stay focused a full screen away after a grid reflow.
export async function checkCatalogScroll(page) {
  const dialog = page.locator(".ms-catalog");
  const shelf = dialog.locator(".ms-shelf");
  const last = shelf.getByRole("button", { name: "Window Weave", exact: true });
  const quantity = dialog.getByLabel("Quantity");
  const key = name => page.keyboard.press(name);
  const settle = () => page.evaluate(() => new Promise(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  async function resize(target, width, height) {
    const previousHeight = await dialog.evaluate(el => el.clientHeight);
    await page.setViewportSize({ width, height });
    // WebKit can report the new viewport while the dialog still has its
    // old height. Start the frame check after layout, independent of focus.
    await page.waitForFunction(({ width, height, previousHeight }) =>
      innerWidth === width && innerHeight === height &&
      document.querySelector(".ms-catalog").clientHeight !== previousHeight,
      { width, height, previousHeight });
    await settle();
    const checks = await target.evaluate(catalogFocus);
    assert.ok(Object.values(checks).every(Boolean),
      "Catalog at " + width + " × " + height + " " + JSON.stringify(checks));
  }

  await key("End");
  await resize(last, 390, 844);
  await shelf.evaluate(el => { el.scrollTop = 0; });
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await settle();
  assert.equal(await shelf.evaluate(el => el.scrollTop), 0);
  await resize(last, 740, 360);
  await resize(last, 1280, 720);
  await key("Home");
  await key("Tab");
  await key("ArrowUp");
  await resize(quantity, 740, 360);
  await resize(quantity, 320, 240);
  await resize(quantity, 1280, 720);
  assert.equal(await quantity.inputValue(), "2");
  assert.equal(await dialog.locator(".ms-sample strong").textContent(), "Chair");
  assert.equal(await page.evaluate(() => window.result()), 0);
  return "End and Quantity retain their full rings, manual scrolling stays put and no placement runs";
}

export async function checkFurnitureLayers(page) {
  const select = page.getByRole("combobox", { name: "Find an object" });
  const layer = page.locator(".ms-layers button");
  const group = x => [1, 2].map(n => `1×1 (${n}/2) · Rug · ${x}, 2`);
  const labels = async () => (await select.locator("option").allTextContents()).filter(t => t.includes("Rug")).sort();
  const inspector = async () => {
    if (!await select.isVisible()) await page.locator('[data-id="drawer"]').click();
    await select.waitFor();
  };
  await page.getByText("Live v1", { exact: true }).waitFor();
  await inspector();
  const before = [...group(2), "Rug · 7, 2"];
  assert.deepEqual(await labels(), before);
  await select.selectOption({ label: group(2)[1] });
  const back = await select.inputValue();
  assert.deepEqual(await layer.allTextContents(), group(2));
  assert.equal(await layer.nth(1).getAttribute("aria-pressed"), "true");
  await layer.first().click();
  const front = await select.inputValue();
  assert.ok(front && back);
  assert.notEqual(front, back);
  assert.equal(await select.locator("option:checked").textContent(), group(2)[0]);

  // The imported group can be disambiguated, but the placement rules
  // still reject moving a rug onto another covering. Keep selection intact.
  const x = page.locator('[data-id="inspector"] input[name="X"]');
  const apply = page.locator('[data-id="inspector"] button[name="apply"]');
  await x.fill("7");
  await apply.click();
  assert.equal(await page.locator("#ms-hint").textContent(), "Keep Rug clear at 7, 2.");
  assert.deepEqual(await labels(), before);
  assert.equal(await select.inputValue(), front);
  assert.deepEqual(await page.evaluate(() => window.result()), { reads: 1, unexpected: 0, dirty: false });

  // A valid move separates the pair. Both lose their ordinals.
  await x.fill("4");
  await apply.click();
  await inspector();
  assert.deepEqual(await labels(), ["Rug · 2, 2", "Rug · 4, 2", "Rug · 7, 2"]);
  assert.equal(await select.inputValue(), front);
  assert.equal(await select.locator("option:checked").textContent(), "Rug · 4, 2");
  assert.equal(await layer.count(), 0);

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await inspector();
  assert.deepEqual(await labels(), before);
  assert.equal(await select.inputValue(), "");
  await select.selectOption({ label: group(2)[1] });
  assert.equal(await select.inputValue(), back);
  assert.equal(await layer.nth(1).getAttribute("aria-pressed"), "true");
  await page.locator(".ms-remove").click();
  await inspector();
  assert.deepEqual(await labels(), ["Rug · 2, 2", "Rug · 7, 2"]);
  assert.equal(await select.inputValue(), "");
  assert.equal(await layer.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.result()), { reads: 1, unexpected: 0, dirty: true });
  return "picker and Layers agree, blocked overlap, moved selected rug, undo, delete, updated sibling, no save";
}

// Exercise the real draft owner and ordinary keyboard placement. Inspect the
// inventory as well as the ghost feedback, including after undo and redo.
export async function checkArrangements(page) {
  const tool = id => page.locator('[data-tool="' + id + '"]');
  const button = name => page.getByRole("button", { name, exact: true });
  const panel = page.locator(".ms-catalog");
  const canvas = page.locator(".ms-stage canvas");
  const hint = page.locator("#ms-hint");
  const inventory = async () => (await page.locator("#ms-items option").allTextContents()).sort();
  const status = () => page.evaluate(() => window.result());
  const clean = { reads: 1, unexpected: 0, dirty: false };
  await page.getByText("Live v1", { exact: true }).waitFor();
  const before = await inventory();
  async function choose(name) {
    await tool("add").click();
    await page.locator(".ms-add-menu > button").last().click();
    await button("Decor arrangements").click();
    assert.equal(await panel.locator(".ms-shelf button").count(), 2);
    assert.equal(await panel.locator(".ms-sample strong").textContent(), "Bookend display");
    if (name === "Soft-lit alcove") await button("Bookend display").press("ArrowRight");
    await button(name).press("Enter");
    assert.equal(await panel.locator(".ms-sample strong").textContent(), name);
    assert.equal(await panel.locator("form input:enabled").count(), 0);
    await button("Choose on plan").press("Enter");
    assert.ok(await canvas.evaluate(el => el === document.activeElement));
    assert.ok((await page.locator('[data-id="trip-step"]').textContent()).startsWith(name));
  }
  async function step(key, times) {
    for (let i = 0; i < times; i++) await page.keyboard.press("Arrow" + key);
  }
  await choose("Bookend display");
  await step("Left", 1);
  await step("Down", 1);
  await page.keyboard.press("Enter");
  assert.equal(await hint.textContent(), "Keep Arrival point clear at 10, 6.");
  assert.deepEqual(await status(), clean);
  assert.deepEqual(await inventory(), before);
  await page.keyboard.press("Escape");
  assert.deepEqual(await status(), clean);
  await choose("Bookend display");
  await step("Left", 5);
  await step("Up", 2);
  await page.keyboard.press("Enter");
  const book = [...before, "Plant · 3, 2", "Bookshelf · 4, 2", "Bookshelf · 5, 2", "Desk lamp · 6, 3"].sort();
  assert.deepEqual(await inventory(), book);
  assert.equal((await status()).dirty, true);
  await page.keyboard.press("Control+z");
  assert.deepEqual(await inventory(), before);
  assert.deepEqual(await status(), clean);
  await page.keyboard.press("Control+y");
  assert.deepEqual(await inventory(), book);
  await choose("Soft-lit alcove");
  await step("Right", 5);
  await step("Up", 2);
  await page.keyboard.press("Enter");
  const both = [...book, "Sofa · 13, 2", "Desk lamp · 12, 3", "Plant · 16, 3"].sort();
  assert.deepEqual(await inventory(), both);
  assert.deepEqual(await status(), { ...clean, dirty: true });
  await page.keyboard.press("Control+z");
  assert.deepEqual(await inventory(), book);
  await page.keyboard.press("Control+y");
  assert.deepEqual(await inventory(), both);
  return "Two whole placements, blocked arrival, cancel, single-step undo and redo, no writes";
}
