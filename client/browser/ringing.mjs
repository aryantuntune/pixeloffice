import assert from "node:assert/strict";
import { expect } from "playwright/test";

// A caption needs two pixels on each side for its backing, two more
// to both neighbours and four for the outline of the first tool.
async function checkCaption(page, count) {
  const label = page.locator(".call-panel-header > .call-tile-name, .call-tile-self .call-tile-name");
  await expect(label).toHaveCount(1);
  await expect(label).toHaveText("You");
  await expect(label).toBeVisible();
  const space = await count.evaluate(el => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const text = node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect();
    };
    const line = text(el);
    const tools = rect(".call-panel-header-actions");
    const grid = rect(".call-tiles");
    const tile = rect(".call-tile-self");
    const name = document.querySelector(".call-panel-header > .call-tile-name, .call-tile-self .call-tile-name");
    const ink = text(name);
    const plate = name.getBoundingClientRect();
    const gap = tools.left - line.right;
    const needed = ink.width + 12;
    return {
      gap, needed, grid: grid.height, line: ink.height, anchor: line.height,
      header: name.parentElement.matches(".call-panel-header"),
      clear: line.right + 2 <= plate.left && plate.right + 2 <= tools.left - 4 &&
        ink.left >= plate.left + 2 && ink.right <= plate.right - 2 &&
        plate.top >= line.top && plate.bottom <= line.bottom,
      cropped: plate.top < grid.top && plate.bottom > grid.bottom &&
        plate.left >= tile.left && plate.right <= tile.right &&
        rect(".call-tile:not(.call-tile-self) .call-tile-name").right < tile.left,
    };
  });
  const details = JSON.stringify(space);
  assert(space.grid < space.line && space.line > 0 && space.anchor >= space.line, details);
  const fits = space.gap >= space.needed;
  assert.equal(space.header, fits, "unexpected caption placement " + details);
  assert(fits ? space.clear : space.grid > 0 && space.cropped, "caption clearance " + details);
  return space;
}

// The inert surface has no HUD obstacles. 152px leaves 136px for the dock.
export async function checkRinging(page) {
  const header = page.locator(".call-panel-header");
  const list = header.locator(".call-panel-header-left");
  const expand = header.getByRole("button", { name: "Expand theater mode" });
  const mode = value => page.waitForFunction(expected => {
    const header = document.querySelector(".call-panel-header");
    return (header.dataset.ringing ?? "full") === expected;
  }, value);
  const fits = async selector => {
    const gap = await page.locator(selector).evaluate(el => {
      const buttons = document.querySelector(".call-controls").getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      return buttons.top - range.getBoundingClientRect().bottom;
    });
    assert.ok(gap >= 4, selector + " should clear the painted outline, got " + gap);
  };
  await mode("summary");
  const visible = header.locator(".call-ringing-count:visible");
  await expect(visible).toHaveText("Ringing 2 people…");
  await expect(header.locator(".call-pending")).toBeHidden();
  assert.equal(await expand.getAttribute("aria-describedby"), "call-ringing-title call-ringing-names");
  const description = "Video call · 2 people Ringing Alexandra Montgomery, Priyanka Venkataraman…";
  await expect(expand).toHaveAccessibleDescription(description);
  assert.ok(await page.locator(".call-tiles").evaluate(e => e.getBoundingClientRect().height > 0));
  await fits(".call-ringing-count:visible");
  await page.locator(".call-btn-mic").focus();
  await page.keyboard.press("Shift+Tab");
  assert.ok(await expand.evaluate(el => el.matches(":focus-visible")));
  // A title can change without changing the count, the dock or the viewport.
  const titleOnly = await page.addStyleTag({ content: ".call-panel-title { font-size: 20px !important }" });
  await mode("count");
  await expect(expand).toHaveAccessibleDescription(description);
  await titleOnly.evaluate(el => el.remove());
  await mode("summary");
  const large = await page.addStyleTag({ content: `
    .call-panel-title { font-size: 17px !important; line-height: 1.25 }
    /* The shorter text-only controls leave room for a normal caption.
       Enlarge the caption as well to exercise both constrained placements. */
    .call-tile-self .call-tile-name, .call-panel-header > .call-tile-name {
      font-size: 14px !important; line-height: 1.2 !important;
    }
    .call-pending, .call-ringing-count { font-size: 16px !important; line-height: 1.25 }` });
  await mode("count");
  await expect(header.locator(".call-panel-title")).toBeHidden();
  await fits(".call-ringing-count:visible");
  // Platform font metrics can put the unmodified count on either side
  // of the threshold. Exercise the other side without changing the name,
  // type size, viewport or controls. Measure again after layout settles.
  await expect(visible).toHaveText("Ringing 2 people…");
  const natural = await checkCaption(page, visible);
  const change = natural.gap >= natural.needed ? -6 : 6;
  const spacing = (natural.gap - natural.needed - change) / (await visible.innerText()).length;
  assert(Math.abs(spacing) <= 2, "keep the synthetic count readable");
  const spaced = await page.addStyleTag({ content:
    ".call-ringing-count { letter-spacing: " + spacing + "px }" });
  const refit = () => page.evaluate(() => {
    visualViewport.dispatchEvent(new Event("scroll"));
    return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  await refit();
  await mode("count");
  await expect(visible).toHaveText("Ringing 2 people…");
  await expect(expand).toHaveAccessibleDescription(description);
  await fits(".call-ringing-count:visible");
  const alternate = await checkCaption(page, visible);
  assert.notEqual(alternate.header, natural.header, "require both a fitting and a constrained caption");
  await spaced.evaluate(el => el.remove());
  await refit();
  await mode("count");
  assert.deepEqual(await checkCaption(page, visible), natural, "restore the original count metrics");
  // Force the ordinary count, then even its shortest wording, past the
  // available width. A partial word under a control is not a fallback.
  const type = size => page.addStyleTag({ content:
    ".call-pending, .call-ringing-count { font-size: " + size + "px !important; line-height: 1.25 }" });
  const bigger = await type(24);
  await mode("short");
  await expect(visible).toHaveText("2 ringing");
  await fits(".call-ringing-count:visible");
  await expect(expand).toHaveAccessibleDescription(description);
  const short = await checkCaption(page, visible);
  const largest = await type(52);
  await mode("cue");
  await expect(visible).toHaveCount(0);
  await expect(expand).toHaveAccessibleDescription(description);
  assert.ok(await expand.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.matches(":focus-visible") && /Names|List/.test(getComputedStyle(el, "::after").content) &&
      el.contains(document.elementFromPoint(r.x + r.width / 2, r.bottom - 5));
  }));
  await page.keyboard.press("Enter");
  await mode("list");
  await expect(list).toHaveAttribute("tabindex", "0");
  await page.keyboard.press("Space");
  await mode("cue");
  await largest.evaluate(el => el.remove());
  await mode("short");
  await bigger.evaluate(el => el.remove());
  await mode("count");
  await page.keyboard.press("Enter");
  await mode("list");
  assert.ok(await header.locator(".call-ringing-cue").isVisible());
  assert.equal(await list.getAttribute("tabindex"), "0");
  await list.focus();
  await page.keyboard.press("Home");
  assert.ok(await list.evaluate(e => e.scrollTop === 0 && e.scrollHeight > e.clientHeight &&
    e.clientWidth >= e.scrollWidth && e.querySelector(".call-panel-title").getBoundingClientRect().top >=
    e.getBoundingClientRect().top));
  // A refit on the very next frame must not cancel a native keyboard scroll.
  // Also check the settled position when resizing without any user input.
  const readTo = async key => {
    await page.keyboard.press(key);
    await page.evaluate(() => visualViewport.dispatchEvent(new Event("scroll")));
    await page.waitForFunction(key => {
      const e = document.querySelector(".call-panel-header-left");
      return document.activeElement === e && e.scrollHeight > e.clientHeight &&
        (key === "Home" ? e.scrollTop === 0 : e.scrollTop + e.clientHeight >= e.scrollHeight);
    }, key);
  };
  await readTo("End");
  await fits(".call-pending");
  const bottom = await list.evaluate(e => e.scrollTop);
  await refit();
  assert.equal(await list.evaluate(e => e.scrollTop), bottom);
  await readTo("Home");

  // Keep the reader in the same region during a steady refit, even
  // near the bottom where hiding the cue would unwrap a line.
  const region = page.getByRole("region", { name: "Call and pending invitations" });
  const offset = await region.evaluate(el => {
    el.scrollTop = el.scrollHeight - el.clientHeight - 2;
    return el.scrollTop;
  });
  assert(offset > 0 && offset < bottom);
  await refit();
  assert(await region.evaluate((el, y) => el === document.activeElement && el.scrollTop === y, offset));
  await expect(header).toHaveCount(1);
  await expect(page.locator("#call-ringing-names")).toHaveCount(1);

  // Real text changes must still retire and restore the scroll region.
  const replace = async values => {
    const previous = await list.evaluate((el, values) =>
      [".call-panel-title > span", ".call-pending"].map((selector, i) => {
        const node = el.querySelector(selector);
        const old = node.textContent;
        node.textContent = values[i];
        return old;
      }), values);
    await refit();
    return previous;
  };
  const original = await replace(["Video", "Ringing Ada…"]);
  await mode("full");
  await expect(region).toHaveCount(0);
  assert.equal(await list.getAttribute("tabindex"), null);
  await replace(original);
  await mode("list");
  await expect(region).toHaveCount(1);
  await expect(header).toHaveCount(1);
  await expect(list.locator(".call-pending")).toHaveText(original[1]);
  await header.getByRole("button", { name: "Restore compact dock", exact: true }).focus();
  await page.keyboard.press("Space");
  await mode("count");
  assert.equal(await list.getAttribute("tabindex"), null);
  await large.evaluate(el => el.remove());
  await mode("summary");
  await page.setViewportSize({ width: 304, height: 173 });
  await mode("full");
  const namesOnly = await page.addStyleTag({ content: ".call-pending { font-size: 16px !important }" });
  await mode("summary");
  await namesOnly.evaluate(el => el.remove());
  await mode("full");
  await page.setViewportSize({ width: 304, height: 151 });
  await page.locator(".controls-only").waitFor({ state: "attached" });
  assert.ok(await page.locator(".call-root").evaluate(el => el === document.activeElement));
  await page.setViewportSize({ width: 390, height: 844 });
  await header.locator(".call-pending").waitFor({ state: "visible" });
  await mode("full");
  await fits(".call-pending");
  assert.equal(await list.getAttribute("tabindex"), null);
  assert.equal(await expand.getAttribute("aria-describedby"), null);
  assert.deepEqual(await page.evaluate(() => window.result()), []);
  const report = s => (s.header ? "header " : "tile ") + s.gap.toFixed(1) + "/" + s.needed.toFixed(1);
  return "count gap/needed " + report(natural) + ", alternate " + report(alternate) +
    ", short " + report(short) + ", End/refit/Home, partial scroll retained, text refit, controls-only focus and full names restored";
}
