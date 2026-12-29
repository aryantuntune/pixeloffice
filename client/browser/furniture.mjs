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
    assert.equal(before.count, 23);
    assert.deepEqual(before.issues, []);
    assert.ok(before.widthFits && before.focusFits, JSON.stringify(before));
    await shelf.evaluate(el => { el.scrollTop = el.scrollHeight; });
    assert.ok((await page.evaluate(measure)).endFits);
  }
  await page.getByRole("searchbox").fill("no-such-furniture");
  assert.equal(await shelf.locator("button").count(), 0);
  assert.match(await shelf.innerText(), /No matches/);
  assert.equal(await page.evaluate(() => window.result()), 0);
  return "23 thumbnails, names, dimensions, focus and final card at both spacings";
}
